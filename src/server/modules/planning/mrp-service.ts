// MRP (core, industry-agnostic): what to make and what to buy, WHEN, from what is on the books.
//
// Per item, in low-level-code order (a product before its components, any number of BOM levels),
// a dated walk of demand and supply:
//   demand  open sales-order lines still to dispatch, due on the order's requested delivery date;
//           open jobs' material still to issue, due on the job's planned start;
//           components of production planned at a higher level, due on that order's RELEASE date
//           (BOM quantity x (1 + scrap%)).
//   supply  on hand today (warehouses in scope);
//           open purchase orders still to receive, on their requested delivery date;
//           open jobs' output still to come, on their planned end.
//   A missing or past date counts as TODAY and is flagged -- never invented.
// Walking the dates, whenever the projected balance would fall below the item's target (its
// reorder threshold, else zero): open supply scheduled LATER is pulled in first (an "expedite"
// message naming it), and only what is still short becomes a PLANNED ORDER -- need date = that
// date, release date = need date - the item's lead time (unknown lead time: no offset, and said
// so); "late" when the release date has already passed. "make" with an active BOM, else "buy".
// Totals equal the quantity-only netting (all supply counted), so nothing is double-ordered.
//
// Suggestions can be turned into DRAFT purchase orders and DRAFT production jobs (convert*):
// through the normal create services (their own validation, authorization and audit), with a
// trail row in mrp_conversion written in the same transaction and keyed by clientRequestId, so a
// retry never creates a second document. No lot sizing, capacity or calendars (working days).
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { heldByItemWarehouse } from "../inventory/reservation-service";
import { createPurchaseOrder, getPurchaseOrder } from "../purchasing/purchase-order-service";
import { createJob, getJob } from "../production/job-service";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);
const OPEN_ORDER = ["confirmed", "in_production", "partially_delivered"] as const;
const OPEN_JOB = ["planned", "released", "in_progress", "on_hold"] as const;
const OPEN_PO = ["confirmed", "partially_received"] as const;
const MAX_LEVEL = 25;
const DAY = 86_400_000;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const utcDay = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const todayUtc = () => utcDay(new Date());

const filterSchema = z.object({ branchId: z.string().uuid().optional(), onlySuggestions: z.boolean().optional() }).strict();

type EventKind = "sales_order" | "job_material" | "planned_production" | "purchase_order" | "job_output";
interface Ev {
  /** Effective date (missing/past -> today). */
  date: Date;
  /** The date on the document, if any. */
  scheduled: Date | null;
  qty: Prisma.Decimal;
  kind: EventKind;
  ref: string | null;
  supply: boolean;
}

type Acc = {
  salesDemand: Prisma.Decimal;
  jobMaterialDemand: Prisma.Decimal;
  plannedDependentDemand: Prisma.Decimal;
  onHand: Prisma.Decimal;
  held: Prisma.Decimal;
  openPurchase: Prisma.Decimal;
  openProduction: Prisma.Decimal;
  salesOrders: Set<string>;
  jobs: Set<string>;
  purchaseOrders: Set<string>;
  events: Ev[];
};
const emptyAcc = (): Acc => ({
  salesDemand: ZERO, jobMaterialDemand: ZERO, plannedDependentDemand: ZERO, onHand: ZERO, held: ZERO, openPurchase: ZERO, openProduction: ZERO,
  salesOrders: new Set(), jobs: new Set(), purchaseOrders: new Set(), events: [],
});

export async function runMrp(session: AuthenticatedSession, input: unknown = {}) {
  assertCapability(session.role, "mrp:read");
  const parsed = filterSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid MRP filter", parsed.error.issues);
  const f = parsed.data;
  if (f.branchId) assertBranchAccess(session, f.branchId);
  const orgId = session.orgId;
  const today = todayUtc();
  const effective = (d: Date | null) => (d && utcDay(d).getTime() > today.getTime() ? utcDay(d) : today);
  const branchFilter = f.branchId ? { branchId: f.branchId } : session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };

  const [items, boms, orderLines, jobs, poLines, warehouses] = await Promise.all([
    prisma.item.findMany({ where: { orgId }, select: { id: true, sku: true, name: true, uom: true, itemType: true, isActive: true, reorderThreshold: true, leadTimeDays: true } }),
    prisma.billOfMaterial.findMany({ where: { orgId, status: "active" }, select: { id: true, productItemId: true, version: true, lines: { select: { materialItemId: true, quantity: true, expectedScrapPct: true } } } }),
    prisma.salesOrderLine.findMany({
      where: { orgId, salesOrder: { status: { in: [...OPEN_ORDER] }, ...branchFilter } },
      select: { itemId: true, quantity: true, salesOrder: { select: { orderNumber: true, requestedDeliveryDate: true } }, dispatchLines: { select: { quantity: true } } },
    }),
    prisma.productionJob.findMany({
      where: { orgId, status: { in: [...OPEN_JOB] }, ...branchFilter },
      select: { id: true, jobNumber: true, productItemId: true, plannedQty: true, plannedStart: true, plannedEnd: true, materialRequirements: { select: { materialItemId: true, expectedQty: true } } },
    }),
    prisma.purchaseOrderLine.findMany({
      where: { orgId, po: { status: { in: [...OPEN_PO] }, ...branchFilter } },
      select: { itemId: true, quantity: true, po: { select: { poNumber: true, requestedDeliveryDate: true } }, goodsReceiptLines: { select: { acceptedQty: true } } },
    }),
    prisma.warehouse.findMany({ where: { orgId, ...branchFilter }, select: { id: true } }),
  ]);
  const whIds = warehouses.map((w) => w.id);
  const jobIds = jobs.map((j) => j.id);
  const [balances, jobMovements, held] = await Promise.all([
    whIds.length ? prisma.stockBalance.findMany({ where: { orgId, warehouseId: { in: whIds } }, select: { itemId: true, quantity: true } }) : [],
    jobIds.length
      ? prisma.stockMovement.groupBy({
          by: ["referenceId", "itemId", "movementType"],
          where: { orgId, referenceType: "production_job", referenceId: { in: jobIds }, movementType: { in: ["production_consumption", "material_return", "finished_goods_receipt"] } },
          _sum: { quantity: true },
        })
      : [],
    whIds.length ? heldByItemWarehouse(prisma, orgId, { warehouseIds: whIds }) : new Map<string, Prisma.Decimal>(),
  ]);

  const acc = new Map<string, Acc>();
  const at = (id: string) => {
    let a = acc.get(id);
    if (!a) acc.set(id, (a = emptyAcc()));
    return a;
  };
  const event = (a: Acc, e: Omit<Ev, "date">) => a.events.push({ ...e, date: effective(e.scheduled) });

  for (const l of orderLines) {
    const remaining = l.quantity.sub(l.dispatchLines.reduce((t, d) => t.add(d.quantity), ZERO));
    if (remaining.lte(0)) continue;
    const a = at(l.itemId);
    a.salesDemand = a.salesDemand.add(remaining);
    a.salesOrders.add(l.salesOrder.orderNumber);
    event(a, { scheduled: l.salesOrder.requestedDeliveryDate, qty: remaining, kind: "sales_order", ref: l.salesOrder.orderNumber, supply: false });
  }
  const moved = (jobId: string, itemId: string, type: string) =>
    jobMovements.find((m) => m.referenceId === jobId && m.itemId === itemId && m.movementType === type)?._sum.quantity ?? ZERO;
  for (const j of jobs) {
    const toCome = Prisma.Decimal.max(j.plannedQty.sub(moved(j.id, j.productItemId, "finished_goods_receipt")), ZERO);
    if (toCome.gt(0)) {
      const a = at(j.productItemId);
      a.openProduction = a.openProduction.add(toCome);
      a.jobs.add(j.jobNumber);
      event(a, { scheduled: j.plannedEnd, qty: toCome, kind: "job_output", ref: j.jobNumber, supply: true });
    }
    for (const r of j.materialRequirements) {
      const netIssued = moved(j.id, r.materialItemId, "production_consumption").add(moved(j.id, r.materialItemId, "material_return")).neg();
      const still = Prisma.Decimal.max(r.expectedQty.sub(netIssued), ZERO);
      if (still.lte(0)) continue;
      const a = at(r.materialItemId);
      a.jobMaterialDemand = a.jobMaterialDemand.add(still);
      a.jobs.add(j.jobNumber);
      event(a, { scheduled: j.plannedStart, qty: still, kind: "job_material", ref: j.jobNumber, supply: false });
    }
  }
  for (const l of poLines) {
    const outstanding = l.quantity.sub(l.goodsReceiptLines.reduce((t, g) => t.add(g.acceptedQty), ZERO));
    if (outstanding.lte(0)) continue;
    const a = at(l.itemId);
    a.openPurchase = a.openPurchase.add(outstanding);
    a.purchaseOrders.add(l.po.poNumber);
    event(a, { scheduled: l.po.requestedDeliveryDate, qty: outstanding, kind: "purchase_order", ref: l.po.poNumber, supply: true });
  }
  for (const b of balances) at(b.itemId).onHand = at(b.itemId).onHand.add(b.quantity);
  for (const [k, v] of held) {
    const a = at(k.split(":")[0]!);
    a.held = a.held.add(v);
  }
  for (const i of items) if (i.reorderThreshold !== null && i.isActive) at(i.id);

  // Low-level codes over active BOMs, with cycle detection.
  const bomOf = new Map(boms.map((b) => [b.productItemId, b]));
  const level = new Map<string, number>();
  const cycles = new Set<string>();
  const visit = (itemId: string, depth: number, path: Set<string>) => {
    if (path.has(itemId) || depth > MAX_LEVEL) {
      cycles.add(itemId);
      return;
    }
    if ((level.get(itemId) ?? -1) >= depth) return;
    level.set(itemId, depth);
    const bom = bomOf.get(itemId);
    if (!bom) return;
    path.add(itemId);
    for (const l of bom.lines) visit(l.materialItemId, depth + 1, path);
    path.delete(itemId);
  };
  for (const id of new Set([...acc.keys(), ...bomOf.keys()])) visit(id, 0, new Set());
  for (const id of level.keys()) at(id);

  const itemById = new Map(items.map((i) => [i.id, i]));
  const order = [...acc.keys()].sort((x, y) => (level.get(x) ?? 0) - (level.get(y) ?? 0) || (itemById.get(x)?.sku ?? "").localeCompare(itemById.get(y)?.sku ?? ""));

  const rows = [];
  for (const id of order) {
    const item = itemById.get(id);
    if (!item) continue;
    const a = acc.get(id)!;
    const bom = bomOf.get(id);
    const action = bom ? ("make" as const) : ("buy" as const);
    const target = item.reorderThreshold ?? ZERO;
    const lead = item.leadTimeDays;

    // ---- dated walk ----
    const evs = [...a.events].sort((x, y) => x.date.getTime() - y.date.getTime() || Number(y.supply) - Number(x.supply));
    const dates = [...new Set([today.getTime(), ...evs.map((e) => e.date.getTime())])].sort((x, y) => x - y);
    const applied = new Set<Ev>();
    let balance = a.onHand;
    let firstShortage: Date | null = null;
    const plannedOrders: { needDate: string; releaseDate: string; quantity: string; late: boolean }[] = [];
    const exceptions: { type: "expedite"; reference: string | null; kind: EventKind; scheduledDate: string | null; neededBy: string; quantity: string }[] = [];
    for (const t of dates) {
      const date = new Date(t);
      for (const e of evs) {
        if (applied.has(e) || e.date.getTime() !== t) continue;
        applied.add(e);
        balance = e.supply ? balance.add(e.qty) : balance.sub(e.qty);
      }
      if (balance.lt(0) && firstShortage === null) firstShortage = date;
      if (!balance.lt(target)) continue;
      // Pull in scheduled supply due later, earliest first.
      for (const e of evs) {
        if (!balance.lt(target)) break;
        if (!e.supply || applied.has(e) || e.date.getTime() <= t) continue;
        applied.add(e);
        balance = balance.add(e.qty);
        exceptions.push({ type: "expedite", reference: e.ref, kind: e.kind, scheduledDate: e.scheduled ? iso(e.scheduled) : null, neededBy: iso(date), quantity: e.qty.toString() });
      }
      if (balance.lt(target)) {
        const qty = target.sub(balance);
        const release = new Date(t - (lead ?? 0) * DAY);
        plannedOrders.push({ needDate: iso(date), releaseDate: iso(release), quantity: qty.toString(), late: release.getTime() < today.getTime() });
        balance = balance.add(qty);
        // Components are needed when production of this order starts (its release date).
        if (bom && !cycles.has(id)) {
          for (const l of bom.lines) {
            const scrap = l.expectedScrapPct ? l.expectedScrapPct.div(100).add(1) : D(1);
            const need = l.quantity.mul(qty).mul(scrap).toDecimalPlaces(4, Prisma.Decimal.ROUND_UP);
            const c = at(l.materialItemId);
            c.plannedDependentDemand = c.plannedDependentDemand.add(need);
            event(c, { scheduled: release, qty: need, kind: "planned_production", ref: item.sku, supply: false });
          }
        }
      }
    }

    const gross = a.salesDemand.add(a.jobMaterialDemand).add(a.plannedDependentDemand);
    const supply = a.onHand.add(a.openPurchase).add(a.openProduction);
    const projected = supply.sub(gross);
    const suggested = plannedOrders.reduce((t, p) => t.add(D(p.quantity)), ZERO);
    const reason = suggested.isZero() ? null : projected.lt(0) ? ("shortage" as const) : ("below_reorder_threshold" as const);
    const undated = a.events.some((e) => e.scheduled === null);
    const pastDue = a.events.some((e) => e.scheduled !== null && utcDay(e.scheduled).getTime() < today.getTime());
    const row = {
      itemId: id,
      sku: item.sku,
      name: item.name,
      uom: item.uom,
      itemType: item.itemType,
      level: level.get(id) ?? 0,
      action,
      bom: bom ? { id: bom.id, version: bom.version } : null,
      leadTimeDays: lead,
      demand: { salesOrders: a.salesDemand.toString(), jobMaterials: a.jobMaterialDemand.toString(), plannedProduction: a.plannedDependentDemand.toString(), total: gross.toString() },
      supply: { onHand: a.onHand.toString(), openPurchaseOrders: a.openPurchase.toString(), openJobs: a.openProduction.toString(), incoming: a.openPurchase.add(a.openProduction).toString(), total: supply.toString() },
      reservedOnHand: a.held.toString(),
      projected: projected.toString(),
      reorderThreshold: item.reorderThreshold?.toString() ?? null,
      suggestedQty: suggested.toString(),
      reason,
      firstShortageDate: firstShortage ? iso(firstShortage) : null,
      plannedOrders,
      exceptions,
      flags: { undatedDocuments: undated, pastDueDocuments: pastDue, leadTimeUnknown: lead === null && plannedOrders.length > 0 },
      bomCycle: cycles.has(id),
      inactiveItem: !item.isActive,
      references: { salesOrders: [...a.salesOrders].sort().slice(0, 20), jobs: [...a.jobs].sort().slice(0, 20), purchaseOrders: [...a.purchaseOrders].sort().slice(0, 20) },
    };
    if (gross.isZero() && supply.isZero() && suggested.isZero() && item.reorderThreshold === null) continue;
    if (f.onlySuggestions && suggested.isZero() && exceptions.length === 0) continue;
    rows.push(row);
  }

  return {
    generatedAt: new Date(),
    asOf: iso(today),
    branchId: f.branchId ?? null,
    basis: "time_phased" as const,
    notes: [
      "Dated by each document: requested delivery (orders, purchase orders), planned start/end (jobs). Missing or past dates count as today and are flagged.",
      "Release date = need date minus the item's lead time; items with no lead time are planned with no offset.",
      "Open supply due too late is pulled in as an expedite message before anything new is suggested.",
      "Calendar days, no lot sizes or capacity. Suggestions are not created automatically: convert them into draft purchase orders and jobs.",
    ],
    summary: {
      itemsToMake: rows.filter((r) => r.action === "make" && r.suggestedQty !== "0").length,
      itemsToBuy: rows.filter((r) => r.action === "buy" && r.suggestedQty !== "0").length,
      lateOrders: rows.reduce((t, r) => t + r.plannedOrders.filter((p) => p.late).length, 0),
      expedites: rows.reduce((t, r) => t + r.exceptions.length, 0),
      bomCycles: [...cycles].map((cid) => itemById.get(cid)?.sku ?? cid),
    },
    rows,
  };
}

// ---------------------------------------------------------------------------
// Converting suggestions into draft documents
// ---------------------------------------------------------------------------
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const qtySchema = z.number().finite().positive().max(1_000_000_000).refine(hasAtMost4dp, "At most 4 decimal places");
const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

const toPoSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    branchId: z.string().uuid(),
    supplierId: z.string().uuid(),
    currency: z.string().trim().toUpperCase().length(3),
    // Omitted = the earliest need date among the lines' planned orders (if any).
    requestedDeliveryDate: dateStr.optional(),
    // Unit price is the buyer's to give (no price is invented); quantity defaults to nothing either.
    lines: z.array(z.object({ itemId: z.string().uuid(), quantity: qtySchema, unitPrice: z.number().finite().nonnegative().max(9_999_999_999).refine(hasAtMost4dp, "At most 4 decimal places") }).strict()).min(1).max(100),
    notes: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((d) => new Set(d.lines.map((l) => l.itemId)).size === d.lines.length, "Each item may appear only once");

const toJobSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    branchId: z.string().uuid(),
    productItemId: z.string().uuid(),
    plannedQty: qtySchema,
    // Omitted = the item's first planned order: start on its release date, finish by its need date.
    plannedStart: dateStr.optional(),
    plannedEnd: dateStr.optional(),
  })
  .strict();

/** Replays a conversion by clientRequestId: the document it created, or null. */
async function conversionFor(session: AuthenticatedSession, clientRequestId: string) {
  return prisma.mrpConversion.findFirst({ where: { orgId: session.orgId, clientRequestId } });
}

const REPLAY = "MRP_CONVERSION_REPLAY";
function trail(session: AuthenticatedSession, args: { clientRequestId: string; branchId: string; basis: Prisma.InputJsonValue } & ({ kind: "purchase_order" } | { kind: "production_job" })) {
  return async (tx: Prisma.TransactionClient, id: string) => {
    try {
      await tx.mrpConversion.create({
        data: {
          orgId: session.orgId, branchId: args.branchId, kind: args.kind, clientRequestId: args.clientRequestId, basis: args.basis, createdById: session.userId,
          ...(args.kind === "purchase_order" ? { purchaseOrderId: id } : { productionJobId: id }),
        },
      });
    } catch (err) {
      // A concurrent identical request won: roll this document back and replay theirs.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(REPLAY);
      throw err;
    }
  };
}

/** Creates ONE draft purchase order from MRP "buy" suggestions (one supplier, one currency). */
export async function convertToPurchaseOrder(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "mrp:read");
  assertCapability(session.role, "purchase_order:create");
  const parsed = toPoSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid conversion", parsed.error.issues);
  const d = parsed.data;
  const replay = async () => {
    const c = await conversionFor(session, d.clientRequestId);
    if (!c) return null;
    if (c.kind !== "purchase_order") throw new ConflictError("clientRequestId was already used for a different conversion");
    return { purchaseOrder: await getPurchaseOrder(session, c.purchaseOrderId!), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const items = await prisma.item.findMany({ where: { orgId: session.orgId, id: { in: d.lines.map((l) => l.itemId) } }, select: { id: true, uom: true, sku: true } });
  if (items.length !== d.lines.length) throw new ValidationError("One or more items do not belong to this organization");
  const uom = new Map(items.map((i) => [i.id, i.uom]));
  const plan = await runMrp(session, { branchId: d.branchId });
  const planned = plan.rows.filter((r) => d.lines.some((l) => l.itemId === r.itemId));
  const earliestNeed = planned.flatMap((r) => r.plannedOrders.map((p) => p.needDate)).sort()[0];
  const requestedDeliveryDate = d.requestedDeliveryDate ?? (earliestNeed && earliestNeed >= plan.asOf ? earliestNeed : undefined);

  try {
    const po = await createPurchaseOrder(
      session,
      {
        branchId: d.branchId,
        supplierId: d.supplierId,
        currency: d.currency,
        ...(requestedDeliveryDate ? { requestedDeliveryDate } : {}),
        notes: d.notes ?? `Created from material planning on ${plan.asOf}`,
        lines: d.lines.map((l) => ({ itemId: l.itemId, quantity: l.quantity, uom: uom.get(l.itemId)!, unitPrice: l.unitPrice })),
      },
      {
        afterCreate: trail(session, {
          kind: "purchase_order",
          clientRequestId: d.clientRequestId,
          branchId: d.branchId,
          basis: { asOf: plan.asOf, items: planned.map((r) => ({ itemId: r.itemId, sku: r.sku, suggestedQty: r.suggestedQty, plannedOrders: r.plannedOrders })) } as Prisma.InputJsonValue,
        }),
      },
    );
    return { purchaseOrder: po, replayed: false };
  } catch (err) {
    if (err instanceof ConflictError && err.message === REPLAY) {
      const winner = await replay();
      if (winner) return winner;
    }
    throw err;
  }
}

/** Creates ONE draft (planned) production job from an MRP "make" suggestion. */
export async function convertToProductionJob(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "mrp:read");
  assertCapability(session.role, "production_job:create");
  const parsed = toJobSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid conversion", parsed.error.issues);
  const d = parsed.data;
  const replay = async () => {
    const c = await conversionFor(session, d.clientRequestId);
    if (!c) return null;
    if (c.kind !== "production_job") throw new ConflictError("clientRequestId was already used for a different conversion");
    return { job: await getJob(session, c.productionJobId!), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const plan = await runMrp(session, { branchId: d.branchId });
  const row = plan.rows.find((r) => r.itemId === d.productItemId);
  if (row && row.action !== "make") throw new ValidationError("This item has no active bill of materials, so it can't be made -- buy it instead");
  if (!row && !(await prisma.billOfMaterial.findFirst({ where: { orgId: session.orgId, productItemId: d.productItemId, status: "active" } }))) {
    throw new NotFoundError("Item with an active bill of materials");
  }
  const first = row?.plannedOrders[0];
  const plannedStart = d.plannedStart ?? (first ? (first.releaseDate < plan.asOf ? plan.asOf : first.releaseDate) : undefined);
  const plannedEnd = d.plannedEnd ?? (first && plannedStart && first.needDate >= plannedStart ? first.needDate : undefined);

  try {
    const job = await createJob(
      session,
      { branchId: d.branchId, productItemId: d.productItemId, plannedQty: d.plannedQty, ...(plannedStart ? { plannedStart } : {}), ...(plannedEnd ? { plannedEnd } : {}) },
      {
        afterCreate: trail(session, {
          kind: "production_job",
          clientRequestId: d.clientRequestId,
          branchId: d.branchId,
          basis: { asOf: plan.asOf, itemId: d.productItemId, suggestedQty: row?.suggestedQty ?? "0", plannedOrders: row?.plannedOrders ?? [] } as Prisma.InputJsonValue,
        }),
      },
    );
    return { job, replayed: false };
  } catch (err) {
    if (err instanceof ConflictError && err.message === REPLAY) {
      const winner = await replay();
      if (winner) return winner;
    }
    throw err;
  }
}

/** The conversion trail: drafts created from MRP, newest first. */
export async function listMrpConversions(session: AuthenticatedSession, limit = 50) {
  assertCapability(session.role, "mrp:read");
  const rows = await prisma.mrpConversion.findMany({
    where: { orgId: session.orgId, ...(session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } }) },
    include: { purchaseOrder: { select: { id: true, poNumber: true, status: true } }, productionJob: { select: { id: true, jobNumber: true, status: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: Math.min(Math.max(Math.trunc(limit), 1), 200),
  });
  return rows.map((r) => ({
    id: r.id,
    kind: r.kind,
    createdAt: r.createdAt,
    document: r.purchaseOrder ? { id: r.purchaseOrder.id, number: r.purchaseOrder.poNumber, status: r.purchaseOrder.status } : { id: r.productionJob!.id, number: r.productionJob!.jobNumber, status: r.productionJob!.status },
  }));
}

const CSV_COLUMNS = [
  "sku", "name", "uom", "level", "action", "leadTimeDays", "salesOrders", "jobMaterials", "plannedProduction", "onHand", "openPurchaseOrders", "openJobs",
  "projected", "reorderThreshold", "suggestedQty", "firstNeedDate", "firstReleaseDate", "lateOrders", "expedites", "reason",
] as const;

/** CSV with spreadsheet-formula neutralisation (OWASP CSV injection). */
export function mrpToCsv(result: Awaited<ReturnType<typeof runMrp>>) {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.join(",")];
  for (const r of result.rows) {
    const flat: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      sku: r.sku, name: r.name, uom: r.uom, level: r.level, action: r.action, leadTimeDays: r.leadTimeDays,
      salesOrders: r.demand.salesOrders, jobMaterials: r.demand.jobMaterials, plannedProduction: r.demand.plannedProduction,
      onHand: r.supply.onHand, openPurchaseOrders: r.supply.openPurchaseOrders, openJobs: r.supply.openJobs,
      projected: r.projected, reorderThreshold: r.reorderThreshold, suggestedQty: r.suggestedQty,
      firstNeedDate: r.plannedOrders[0]?.needDate ?? null, firstReleaseDate: r.plannedOrders[0]?.releaseDate ?? null,
      lateOrders: r.plannedOrders.filter((p) => p.late).length, expedites: r.exceptions.length, reason: r.reason,
    };
    lines.push(CSV_COLUMNS.map((c) => cell(flat[c])).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
