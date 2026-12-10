// Stock reservations (core, industry-agnostic): set stock aside in one warehouse for one
// sales-order line or one production job, so it isn't promised twice.
//
// A reservation never moves stock and nothing maintains it as fulfilment happens. What it
// still HOLDS is derived on read:
//   sales-order line: reserved - dispatched for that line FROM THAT WAREHOUSE (>= 0);
//   production job:   reserved - net issued to that job (issues - returns) of that item FROM
//                     THAT WAREHOUSE (>= 0);
//   0 once the order is delivered/closed/cancelled or the job completed/closed/cancelled,
//   and 0 when released.
// Available = on hand - held by all active reservations (never below zero in the view; an
// over-commitment is reported as shortfall instead of hidden). New reservations are checked
// against availability under a per-(item, warehouse) advisory lock, so two people can't
// reserve the same units at once.
//
// HARD reservations: dispatching or issuing to a job may use the document's OWN reservation, but
// never stock reserved for another order line or job (assertNotTakingReservedStock, called inside
// the moving transaction by dispatch-service and material-issue-service under the same lock as
// createReservation). Other outgoing movements (transfers, manual adjustments, stocktake posting)
// are not blocked -- they are deliberate corrections; the over-commitment then shows in
// availability. Needs reservation:manage to create/release; stock:read to see.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { findWarehouseInScope } from "./warehouse-service";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const ORDER_FINISHED = new Set(["delivered", "closed", "cancelled"]);
const ORDER_OPEN = new Set(["confirmed", "in_production", "partially_delivered"]);
const JOB_FINISHED = new Set(["completed", "closed", "cancelled"]);

const createSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    warehouseId: z.string().uuid(),
    quantity: z.number().finite().positive("Quantity must be greater than zero").max(1_000_000_000).refine(hasAtMost4dp, "At most 4 decimal places"),
    salesOrderLineId: z.string().uuid().optional(),
    jobId: z.string().uuid().optional(),
    itemId: z.string().uuid().optional(), // required for a job (which material); implied by an order line
    notes: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .refine((d) => (d.salesOrderLineId === undefined) !== (d.jobId === undefined), "Reserve against exactly one sales-order line or one job")
  .refine((d) => d.jobId === undefined || d.itemId !== undefined, "Choose the item to reserve for the job");

const releaseSchema = z.object({ reason: z.string().trim().min(3, "Say why in at least 3 characters").max(500) }).strict();

const INCLUDE = {
  item: { select: { id: true, sku: true, name: true, uom: true } },
  warehouse: { select: { id: true, name: true } },
  salesOrderLine: { select: { id: true, salesOrder: { select: { id: true, orderNumber: true, status: true } } } },
  job: { select: { id: true, jobNumber: true, status: true } },
} satisfies Prisma.StockReservationInclude;
type Row = Prisma.StockReservationGetPayload<{ include: typeof INCLUDE }>;

function scope(session: AuthenticatedSession) {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

/** Consumed (dispatched / net issued) per reservation source from its warehouse. */
async function consumedFor(db: Db, rows: Pick<Row, "id" | "warehouseId" | "itemId" | "salesOrderLineId" | "jobId">[]) {
  const out = new Map<string, Prisma.Decimal>();
  const lineIds = [...new Set(rows.flatMap((r) => (r.salesOrderLineId ? [r.salesOrderLineId] : [])))];
  const jobIds = [...new Set(rows.flatMap((r) => (r.jobId ? [r.jobId] : [])))];
  const dispatched = lineIds.length
    ? await db.dispatchLine.findMany({ where: { salesOrderLineId: { in: lineIds } }, select: { salesOrderLineId: true, quantity: true, dispatch: { select: { warehouseId: true } } } })
    : [];
  const issued = jobIds.length
    ? await db.stockMovement.groupBy({
        by: ["referenceId", "itemId", "warehouseId"],
        where: { referenceType: "production_job", referenceId: { in: jobIds }, movementType: { in: ["production_consumption", "material_return"] } },
        _sum: { quantity: true },
      })
    : [];
  for (const r of rows) {
    let used = ZERO;
    if (r.salesOrderLineId) {
      for (const d of dispatched) if (d.salesOrderLineId === r.salesOrderLineId && d.dispatch.warehouseId === r.warehouseId) used = used.add(d.quantity);
    } else {
      const g = issued.find((x) => x.referenceId === r.jobId && x.itemId === r.itemId && x.warehouseId === r.warehouseId);
      used = g?._sum.quantity ? g._sum.quantity.neg() : ZERO; // issues are negative, returns positive
    }
    out.set(r.id, Prisma.Decimal.max(used, ZERO));
  }
  return out;
}

function heldOf(r: Row, consumed: Prisma.Decimal) {
  if (r.status !== "active") return ZERO;
  if (r.salesOrderLine && ORDER_FINISHED.has(r.salesOrderLine.salesOrder.status)) return ZERO;
  if (r.job && JOB_FINISHED.has(r.job.status)) return ZERO;
  return Prisma.Decimal.max(r.quantity.sub(consumed), ZERO);
}

/** Held quantity per (item, warehouse) for the organization -- for availability, MRP and stock views. */
export async function heldByItemWarehouse(db: Db, orgId: string, filter: { itemIds?: string[]; warehouseIds?: string[] } = {}) {
  const rows = await db.stockReservation.findMany({
    where: { orgId, status: "active", ...(filter.itemIds ? { itemId: { in: filter.itemIds } } : {}), ...(filter.warehouseIds ? { warehouseId: { in: filter.warehouseIds } } : {}) },
    include: INCLUDE,
  });
  const consumed = await consumedFor(db, rows);
  const held = new Map<string, Prisma.Decimal>();
  for (const r of rows) {
    const k = `${r.itemId}:${r.warehouseId}`;
    held.set(k, (held.get(k) ?? ZERO).add(heldOf(r, consumed.get(r.id) ?? ZERO)));
  }
  return held;
}

function toView(r: Row, consumed: Prisma.Decimal) {
  const held = heldOf(r, consumed);
  return {
    id: r.id,
    status: r.status,
    branchId: r.branchId,
    item: r.item,
    warehouse: r.warehouse,
    quantity: r.quantity.toString(),
    consumed: consumed.toString(),
    held: held.toString(),
    source: r.salesOrderLine
      ? { type: "sales_order_line" as const, salesOrderLineId: r.salesOrderLine.id, salesOrderId: r.salesOrderLine.salesOrder.id, orderNumber: r.salesOrderLine.salesOrder.orderNumber, status: r.salesOrderLine.salesOrder.status }
      : { type: "job" as const, jobId: r.job!.id, jobNumber: r.job!.jobNumber, status: r.job!.status },
    notes: r.notes,
    createdAt: r.createdAt,
    releasedAt: r.releasedAt,
    releaseReason: r.releaseReason,
  };
}
export type ReservationView = ReturnType<typeof toView>;

export async function listReservations(
  session: AuthenticatedSession,
  filter: { itemId?: string; warehouseId?: string; salesOrderId?: string; jobId?: string; status?: string; limit?: number; offset?: number } = {},
) {
  assertCapability(session.role, "stock:read");
  const uuid = z.string().uuid();
  for (const k of ["itemId", "warehouseId", "salesOrderId", "jobId"] as const) if (filter[k] && !uuid.safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  if (filter.status && filter.status !== "active" && filter.status !== "released") throw new ValidationError("Invalid status filter");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const where: Prisma.StockReservationWhereInput = {
    orgId: session.orgId,
    ...scope(session),
    ...(filter.itemId ? { itemId: filter.itemId } : {}),
    ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
    ...(filter.salesOrderId ? { salesOrderLine: { salesOrderId: filter.salesOrderId } } : {}),
    ...(filter.jobId ? { jobId: filter.jobId } : {}),
    ...(filter.status ? { status: filter.status as "active" | "released" } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.stockReservation.count({ where }),
    prisma.stockReservation.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  const consumed = await consumedFor(prisma, rows);
  return { total, limit, offset, rows: rows.map((r) => toView(r, consumed.get(r.id) ?? ZERO)) };
}

/** On hand, held and available per (item, warehouse) in the user's scope. */
export async function getAvailability(session: AuthenticatedSession, filter: { itemId?: string; warehouseId?: string } = {}) {
  assertCapability(session.role, "stock:read");
  const uuid = z.string().uuid();
  if (filter.itemId && !uuid.safeParse(filter.itemId).success) throw new ValidationError("Invalid itemId");
  if (filter.warehouseId && !uuid.safeParse(filter.warehouseId).success) throw new ValidationError("Invalid warehouseId");
  const balances = await prisma.stockBalance.findMany({
    where: {
      orgId: session.orgId,
      ...(filter.itemId ? { itemId: filter.itemId } : {}),
      ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
      ...(session.role === "OWNER_ADMIN" ? {} : { warehouse: { branchId: { in: [...session.branchIds] } } }),
    },
    include: { item: { select: { sku: true, name: true, uom: true } }, warehouse: { select: { name: true } } },
    orderBy: [{ itemId: "asc" }],
  });
  const held = await heldByItemWarehouse(prisma, session.orgId, { itemIds: [...new Set(balances.map((b) => b.itemId))] });
  return balances.map((b) => {
    const h = held.get(`${b.itemId}:${b.warehouseId}`) ?? ZERO;
    const free = b.quantity.sub(h);
    return {
      itemId: b.itemId,
      sku: b.item.sku,
      name: b.item.name,
      uom: b.item.uom,
      warehouseId: b.warehouseId,
      warehouseName: b.warehouse.name,
      onHand: b.quantity.toString(),
      held: h.toString(),
      available: Prisma.Decimal.max(free, ZERO).toString(),
      overCommitted: free.isNegative() ? free.neg().toString() : "0",
    };
  });
}

export async function createReservation(session: AuthenticatedSession, input: unknown): Promise<{ reservation: ReservationView; replayed: boolean }> {
  assertCapability(session.role, "reservation:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid reservation", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const existing = await prisma.stockReservation.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, include: INCLUDE });
    if (!existing) return null;
    if (existing.warehouseId !== d.warehouseId || existing.salesOrderLineId !== (d.salesOrderLineId ?? null) || existing.jobId !== (d.jobId ?? null)) {
      throw new ConflictError("clientRequestId was already used for a different reservation");
    }
    const c = await consumedFor(prisma, [existing]);
    return { reservation: toView(existing, c.get(existing.id) ?? ZERO), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const warehouse = await findWarehouseInScope(session, d.warehouseId);
  if (!warehouse) throw new NotFoundError("Warehouse");
  if (!warehouse.isActive) throw new ValidationError("Cannot reserve stock in an inactive warehouse");

  // Resolve the source, in the user's scope, and the item it fixes.
  let itemId: string;
  let branchId: string;
  let lineCap: Prisma.Decimal | null = null; // order line: quantity still to dispatch
  if (d.salesOrderLineId) {
    const line = await prisma.salesOrderLine.findFirst({
      where: { orgId: session.orgId, id: d.salesOrderLineId, salesOrder: scope(session) },
      include: { salesOrder: { select: { status: true, branchId: true } }, dispatchLines: { select: { quantity: true } } },
    });
    if (!line) throw new NotFoundError("Sales order line");
    if (!ORDER_OPEN.has(line.salesOrder.status)) throw new ConflictError(`Stock can only be reserved for a confirmed, open order (this one is ${line.salesOrder.status})`);
    if (d.itemId && d.itemId !== line.itemId) throw new ValidationError("itemId doesn't match the order line's item");
    itemId = line.itemId;
    branchId = line.salesOrder.branchId;
    lineCap = line.quantity.sub(line.dispatchLines.reduce((t, x) => t.add(x.quantity), ZERO));
  } else {
    const job = await prisma.productionJob.findFirst({ where: { orgId: session.orgId, id: d.jobId!, ...scope(session) }, select: { status: true, branchId: true, productItemId: true } });
    if (!job) throw new NotFoundError("Production job");
    if (JOB_FINISHED.has(job.status)) throw new ConflictError(`Stock can't be reserved for a ${job.status} job`);
    if (d.itemId === job.productItemId) throw new ValidationError("A job reserves its materials, not the product it makes");
    const item = await prisma.item.findFirst({ where: { orgId: session.orgId, id: d.itemId! }, select: { id: true } });
    if (!item) throw new NotFoundError("Item");
    itemId = item.id;
    branchId = job.branchId;
  }
  if (branchId !== warehouse.branchId) throw new ValidationError("Reserve from a warehouse in the same branch as the order or job");
  const qty = D(d.quantity);

  try {
    const id = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reservation:${itemId}:${warehouse.id}`}))`;
      if (lineCap !== null) {
        const mine = await tx.stockReservation.findMany({ where: { orgId: session.orgId, salesOrderLineId: d.salesOrderLineId!, status: "active" }, include: INCLUDE });
        const c = await consumedFor(tx, mine);
        const stillHeld = mine.reduce((t, r) => t.add(heldOf(r, c.get(r.id) ?? ZERO)), ZERO);
        if (stillHeld.add(qty).greaterThan(lineCap)) {
          throw new ConflictError(`Only ${Prisma.Decimal.max(lineCap.sub(stillHeld), ZERO).toString()} more can be reserved for this order line`);
        }
      }
      const bal = await tx.stockBalance.findUnique({ where: { itemId_warehouseId: { itemId, warehouseId: warehouse.id } } });
      const held = (await heldByItemWarehouse(tx, session.orgId, { itemIds: [itemId], warehouseIds: [warehouse.id] })).get(`${itemId}:${warehouse.id}`) ?? ZERO;
      const available = (bal?.quantity ?? ZERO).sub(held);
      if (qty.greaterThan(available)) throw new ConflictError(`Only ${Prisma.Decimal.max(available, ZERO).toString()} is available to reserve in this warehouse`);
      const r = await tx.stockReservation.create({
        data: {
          orgId: session.orgId,
          branchId,
          warehouseId: warehouse.id,
          itemId,
          quantity: qty,
          salesOrderLineId: d.salesOrderLineId ?? null,
          jobId: d.jobId ?? null,
          notes: d.notes ?? null,
          clientRequestId: d.clientRequestId,
          createdById: session.userId,
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId,
        actorUserId: session.userId,
        entityType: "stock_reservation",
        entityId: r.id,
        action: "create",
        afterValue: { itemId, warehouseId: warehouse.id, quantity: qty.toString(), salesOrderLineId: d.salesOrderLineId ?? null, jobId: d.jobId ?? null },
      });
      return r.id;
    });
    const row = await prisma.stockReservation.findUniqueOrThrow({ where: { id }, include: INCLUDE });
    return { reservation: toView(row, ZERO), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw err;
  }
}

export async function releaseReservation(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "reservation:manage");
  const parsed = releaseSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to release a reservation", parsed.error.issues);
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Reservation");
  const r = await prisma.stockReservation.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: INCLUDE });
  if (!r) throw new NotFoundError("Reservation");
  if (r.status === "active") {
    await prisma.$transaction(async (tx) => {
      const res = await tx.stockReservation.updateMany({
        where: { id: r.id, status: "active" },
        data: { status: "released", releasedAt: new Date(), releasedById: session.userId, releaseReason: parsed.data.reason },
      });
      if (res.count !== 1) return; // released concurrently: same end state
      await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "stock_reservation", entityId: r.id, action: "transition", beforeValue: { status: "active" }, afterValue: { status: "released" }, reason: parsed.data.reason });
    });
  }
  const row = await prisma.stockReservation.findUniqueOrThrow({ where: { id: r.id }, include: INCLUDE });
  const c = await consumedFor(prisma, [row]);
  return toView(row, c.get(row.id) ?? ZERO);
}

/** Open order lines and open jobs (with their materials) the caller may reserve stock for. */
export async function listReservableSources(session: AuthenticatedSession) {
  assertCapability(session.role, "reservation:manage");
  const s = scope(session);
  const can = (c: Parameters<typeof hasCapability>[1]) => hasCapability(session.role, c);
  const [lines, jobs] = await Promise.all([
    can("sales_order:read")
      ? prisma.salesOrderLine.findMany({
          where: { orgId: session.orgId, salesOrder: { status: { in: [...ORDER_OPEN] as ("confirmed" | "in_production" | "partially_delivered")[] }, ...s } },
          select: { id: true, quantity: true, item: { select: { sku: true } }, salesOrder: { select: { orderNumber: true, branchId: true } } },
          orderBy: { salesOrder: { createdAt: "desc" } },
          take: 300,
        })
      : [],
    can("production_job:read")
      ? prisma.productionJob.findMany({
          where: { orgId: session.orgId, status: { in: ["planned", "released", "in_progress", "on_hold"] }, ...s },
          select: { id: true, jobNumber: true, branchId: true, materialRequirements: { select: { materialItem: { select: { id: true, sku: true } } } } },
          orderBy: { createdAt: "desc" },
          take: 300,
        })
      : [],
  ]);
  return {
    orderLines: lines.map((l) => ({ id: l.id, label: `${l.salesOrder.orderNumber} · ${l.item.sku} × ${l.quantity.toString()}`, branchId: l.salesOrder.branchId })),
    jobs: jobs
      .map((j) => ({ id: j.id, label: j.jobNumber, branchId: j.branchId, materials: j.materialRequirements.map((m) => ({ id: m.materialItem.id, label: m.materialItem.sku })) }))
      .filter((j) => j.materials.length > 0),
  };
}

/**
 * HARD reservations (migration-free: enforced here, called by dispatch and material issue).
 * Runs inside the moving transaction, AFTER the outgoing movement is inserted (so the balance
 * already reflects it): what is left on hand must still cover everything reserved for OTHER
 * order lines / jobs. The mover's own reservation is excluded -- it is what this movement uses.
 * Takes the same advisory lock as createReservation and holds it to commit, so a reservation and a
 * dispatch/issue can't both pass on the same units.
 */
export async function assertNotTakingReservedStock(
  tx: Prisma.TransactionClient,
  orgId: string,
  move: { itemId: string; warehouseId: string; mine: { salesOrderLineId: string } | { jobId: string } },
) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`reservation:${move.itemId}:${move.warehouseId}`}))`;
  const rows = await tx.stockReservation.findMany({
    where: {
      orgId,
      status: "active",
      itemId: move.itemId,
      warehouseId: move.warehouseId,
      NOT: "salesOrderLineId" in move.mine ? { salesOrderLineId: move.mine.salesOrderLineId } : { jobId: move.mine.jobId },
    },
    include: INCLUDE,
  });
  if (rows.length === 0) return;
  const consumed = await consumedFor(tx, rows);
  const heldByOthers = rows.reduce((t, r) => t.add(heldOf(r, consumed.get(r.id) ?? ZERO)), ZERO);
  if (heldByOthers.isZero()) return;
  const bal = await tx.stockBalance.findUnique({ where: { itemId_warehouseId: { itemId: move.itemId, warehouseId: move.warehouseId } } });
  const left = bal?.quantity ?? ZERO;
  if (left.lessThan(heldByOthers)) {
    const item = rows[0]!.item;
    throw new ConflictError(
      `${item.sku}: ${heldByOthers.toString()} ${item.uom} in this warehouse is reserved for other orders or jobs; this would leave only ${Prisma.Decimal.max(left, ZERO).toString()}. Release or reduce those reservations first.`,
    );
  }
}
