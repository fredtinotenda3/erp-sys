// Stocktakes and cycle counts (core, industry-agnostic).
//
// draft      -- choose the warehouse and the items (all items with stock there = full count,
//               or a chosen list = cycle count). One open stocktake per warehouse (DB index).
// counting   -- starting snapshots each line's EXPECTED quantity from stock_balance. Counters
//               record counted quantities (and, only for an item with no cost basis in this
//               warehouse that turns out to have stock, a unit cost to value it at).
// posted     -- every line must be counted. Each non-zero variance (counted - expected) is one
//               "adjustment" movement through the normal ledger insert path (stock-core), in one
//               transaction: the trigger values it, refuses negative stock, and the balance is
//               the ledger as always. Because variance is measured against the SNAPSHOT, stock
//               that moved after counting started is kept (count = stock as of the snapshot).
//               The approval gate applies if the organization's policy requires it.
// cancelled  -- with a reason, from draft or counting; nothing posted.
//
// Segregation: counting needs stocktake:count; posting the variances (which revalues
// inventory) needs stocktake:post -- different role sets (authz.ts). Reading reuses stock:read.
// Like manual adjustments, posting does not touch material-lot quantities (documented limit).
import { notifyCreator } from "../approvals/notification-service";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { assertApproved } from "../approvals/approval-service";
import { postMovementInTransaction } from "./stock-core";
import { mapStockTriggerError } from "./stock-errors";
import { findWarehouseInScope } from "./warehouse-service";

export const STOCKTAKE_STATUS_VALUES = ["draft", "counting", "posted", "cancelled"] as const;
export type StocktakeStatus = (typeof STOCKTAKE_STATUS_VALUES)[number];

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

const createSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    warehouseId: z.string().uuid(),
    // Omitted = full count of every item with a stock record in the warehouse.
    itemIds: z.array(z.string().uuid()).min(1).max(1000).optional(),
    notes: z.string().trim().min(1).max(2000).optional(),
  })
  .strict();

const countsSchema = z
  .object({
    counts: z
      .array(
        z
          .object({
            itemId: z.string().uuid(),
            countedQty: z.number().finite().nonnegative("A count can't be negative").max(1_000_000_000).refine(hasAtMost4dp, "At most 4 decimal places"),
            unitCost: z.number().finite().nonnegative().max(9_999_999_999).refine(hasAtMost4dp, "At most 4 decimal places").optional(),
            currency: z.string().trim().toUpperCase().length(3).optional(),
          })
          .strict()
          .refine((c) => (c.unitCost === undefined) === (c.currency === undefined), "Give a unit cost and its currency together"),
      )
      .min(1)
      .max(1000),
  })
  .strict();

const cancelSchema = z.object({ reason: z.string().trim().min(3, "Say why in at least 3 characters").max(500) }).strict();

const INCLUDE = {
  warehouse: { select: { id: true, name: true } },
  lines: {
    orderBy: { item: { sku: "asc" } },
    include: { item: { select: { sku: true, name: true } }, adjustmentMovement: { select: { id: true, quantity: true, unitCost: true, currency: true } } },
  },
} satisfies Prisma.StocktakeInclude;
type Row = Prisma.StocktakeGetPayload<{ include: typeof INCLUDE }>;

function scope(session: AuthenticatedSession) {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

async function findInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.stocktake.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: INCLUDE });
}

function toView(session: AuthenticatedSession, row: Row) {
  const showCost = hasCapability(session.role, "cost:read");
  const counted = row.lines.filter((l) => l.countedQty !== null).length;
  return {
    id: row.id,
    stocktakeNumber: row.stocktakeNumber,
    status: row.status as StocktakeStatus,
    branchId: row.branchId,
    warehouse: row.warehouse,
    isFullCount: row.isFullCount,
    notes: row.notes,
    progress: { counted, total: row.lines.length },
    lines: row.lines.map((l) => {
      const variance = l.countedQty !== null && l.expectedQty !== null ? l.countedQty.sub(l.expectedQty) : null;
      return {
        id: l.id,
        itemId: l.itemId,
        sku: l.item.sku,
        name: l.item.name,
        uom: l.uom,
        expectedQty: l.expectedQty?.toString() ?? null,
        countedQty: l.countedQty?.toString() ?? null,
        varianceQty: variance?.toString() ?? null,
        countedAt: l.countedAt,
        adjustmentMovementId: l.adjustmentMovementId,
        ...(showCost
          ? {
              unitCost: l.unitCost?.toString() ?? null,
              unitCostCurrency: l.unitCostCurrency?.trim() ?? null,
              postedUnitCost: l.adjustmentMovement?.unitCost?.toString() ?? null,
              postedCurrency: l.adjustmentMovement?.currency?.trim() ?? null,
            }
          : {}),
      };
    }),
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    postedAt: row.postedAt,
    cancelledAt: row.cancelledAt,
    cancelReason: row.cancelReason,
  };
}
export type StocktakeView = ReturnType<typeof toView>;

export async function getStocktake(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "stock:read");
  const row = await findInScope(session, id);
  if (!row) throw new NotFoundError("Stocktake");
  return toView(session, row);
}

export async function listStocktakes(session: AuthenticatedSession, filter: { status?: string; warehouseId?: string; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "stock:read");
  if (filter.status && !(STOCKTAKE_STATUS_VALUES as readonly string[]).includes(filter.status)) throw new ValidationError("Invalid status filter");
  if (filter.warehouseId && !z.string().uuid().safeParse(filter.warehouseId).success) throw new ValidationError("Invalid warehouseId");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const where: Prisma.StocktakeWhereInput = {
    orgId: session.orgId,
    ...scope(session),
    ...(filter.status ? { status: filter.status as StocktakeStatus } : {}),
    ...(filter.warehouseId ? { warehouseId: filter.warehouseId } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.stocktake.count({ where }),
    prisma.stocktake.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map((r) => toView(session, r)) };
}

export async function createStocktake(session: AuthenticatedSession, input: unknown): Promise<{ stocktake: StocktakeView; replayed: boolean }> {
  assertCapability(session.role, "stocktake:count");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid stocktake", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const existing = await prisma.stocktake.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
    if (!existing) return null;
    if (existing.warehouseId !== d.warehouseId) throw new ConflictError("clientRequestId was already used for a different stocktake");
    return { stocktake: await getStocktake(session, existing.id), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const warehouse = await findWarehouseInScope(session, d.warehouseId);
  if (!warehouse) throw new NotFoundError("Warehouse");
  if (!warehouse.isActive) throw new ValidationError("Cannot count an inactive warehouse");

  let itemIds: string[];
  if (d.itemIds) {
    itemIds = [...new Set(d.itemIds)];
    const found = await prisma.item.count({ where: { orgId: session.orgId, id: { in: itemIds } } });
    if (found !== itemIds.length) throw new ValidationError("One or more items do not belong to this organization");
  } else {
    itemIds = (await prisma.stockBalance.findMany({ where: { orgId: session.orgId, warehouseId: warehouse.id }, select: { itemId: true } })).map((b) => b.itemId);
    if (itemIds.length === 0) throw new ValidationError("This warehouse has no stock records to count; choose the items to count instead");
  }
  const items = await prisma.item.findMany({ where: { orgId: session.orgId, id: { in: itemIds } }, select: { id: true, uom: true } });

  try {
    const id = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"stocktake_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(stocktake_number from '^ST-([0-9]+)$')::int) AS n FROM stocktake WHERE org_id = ${session.orgId}::uuid`;
      const stocktakeNumber = `ST-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      const st = await tx.stocktake.create({
        data: {
          orgId: session.orgId,
          branchId: warehouse.branchId,
          warehouseId: warehouse.id,
          stocktakeNumber,
          isFullCount: !d.itemIds,
          notes: d.notes ?? null,
          clientRequestId: d.clientRequestId,
          createdById: session.userId,
        },
      });
      await tx.stocktakeLine.createMany({ data: items.map((i) => ({ orgId: session.orgId, stocktakeId: st.id, itemId: i.id, uom: i.uom })) });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: warehouse.branchId,
        actorUserId: session.userId,
        entityType: "stocktake",
        entityId: st.id,
        action: "create",
        afterValue: { stocktakeNumber, warehouseId: warehouse.id, isFullCount: !d.itemIds, itemCount: items.length },
      });
      return st.id;
    });
    return { stocktake: await getStocktake(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
      throw new ConflictError("This warehouse already has an open stocktake; finish or cancel it first");
    }
    throw err;
  }
}

/** Snapshots expected quantities and opens counting. */
export async function startCounting(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "stocktake:count");
  const st = await findInScope(session, id);
  if (!st) throw new NotFoundError("Stocktake");
  if (st.status === "counting") return toView(session, st); // idempotent
  if (st.status !== "draft") throw new ConflictError(`A ${st.status} stocktake can't start counting`);
  await prisma.$transaction(async (tx) => {
    const balances = await tx.stockBalance.findMany({ where: { orgId: session.orgId, warehouseId: st.warehouseId, itemId: { in: st.lines.map((l) => l.itemId) } } });
    const qty = new Map(balances.map((b) => [b.itemId, b.quantity]));
    for (const l of st.lines) await tx.stocktakeLine.update({ where: { id: l.id }, data: { expectedQty: qty.get(l.itemId) ?? ZERO } });
    const res = await tx.stocktake.updateMany({ where: { id: st.id, status: "draft" }, data: { status: "counting", startedAt: new Date(), startedById: session.userId } });
    if (res.count !== 1) throw new ConflictError("This stocktake changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: st.branchId, actorUserId: session.userId, entityType: "stocktake", entityId: st.id, action: "transition", beforeValue: { status: "draft" }, afterValue: { status: "counting" } });
  });
  return getStocktake(session, st.id);
}

export async function recordCounts(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "stocktake:count");
  const parsed = countsSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid counts", parsed.error.issues);
  const st = await findInScope(session, id);
  if (!st) throw new NotFoundError("Stocktake");
  if (st.status !== "counting") throw new ConflictError(st.status === "draft" ? "Start counting first" : `A ${st.status} stocktake can't take counts`);
  const byItem = new Map(st.lines.map((l) => [l.itemId, l]));
  for (const c of parsed.data.counts) {
    if (!byItem.has(c.itemId)) throw new ValidationError("An item is not part of this stocktake");
    if (c.currency && !(await prisma.currency.findUnique({ where: { code: c.currency } }))) throw new ValidationError(`Unknown currency code "${c.currency}"`);
  }
  await prisma.$transaction(async (tx) => {
    for (const c of parsed.data.counts) {
      const l = byItem.get(c.itemId)!;
      await tx.stocktakeLine.update({
        where: { id: l.id },
        data: {
          countedQty: D(c.countedQty),
          countedById: session.userId,
          countedAt: new Date(),
          ...(c.unitCost !== undefined ? { unitCost: D(c.unitCost), unitCostCurrency: c.currency! } : {}),
        },
      });
    }
    await recordAudit(tx, {
      orgId: session.orgId,
      branchId: st.branchId,
      actorUserId: session.userId,
      entityType: "stocktake",
      entityId: st.id,
      action: "update",
      afterValue: { counted: parsed.data.counts.map((c) => ({ itemId: c.itemId, countedQty: String(c.countedQty) })) },
    });
  });
  return getStocktake(session, st.id);
}

/** Posts every non-zero variance as one adjustment movement, atomically. */
export async function postStocktake(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "stocktake:post");
  const st = await findInScope(session, id);
  if (!st) throw new NotFoundError("Stocktake");
  if (st.status === "posted") return toView(session, st); // idempotent
  if (st.status !== "counting") throw new ConflictError(st.status === "draft" ? "Start counting first" : `A ${st.status} stocktake can't be posted`);
  const uncounted = st.lines.filter((l) => l.countedQty === null);
  if (uncounted.length > 0) throw new ConflictError(`${uncounted.length} item${uncounted.length === 1 ? " is" : "s are"} not counted yet (${uncounted.slice(0, 5).map((l) => l.item.sku).join(", ")})`);

  try {
    await prisma.$transaction(async (tx) => {
      await assertApproved(tx, session, "stocktake", st.id, null, null);
      // Re-check under the row: one poster wins.
      const cur = await tx.$queryRaw<{ status: string }[]>`SELECT status::text FROM stocktake WHERE id = ${st.id}::uuid FOR UPDATE`;
      if (cur[0]?.status !== "counting") throw new ConflictError("This stocktake was posted or cancelled meanwhile");
      const warehouse = { id: st.warehouseId, branchId: st.branchId };
      let posted = 0;
      for (const l of st.lines) {
        const variance = l.countedQty!.sub(l.expectedQty ?? ZERO);
        if (variance.isZero()) continue;
        let unitCost: Prisma.Decimal | null = null;
        let currency: string | null = null;
        if (variance.greaterThan(0)) {
          // Value found stock at the counter's stated cost, else at the warehouse's current average.
          if (l.unitCost !== null) {
            unitCost = l.unitCost;
            currency = l.unitCostCurrency!.trim();
          } else {
            const bal = await tx.stockBalance.findUnique({ where: { itemId_warehouseId: { itemId: l.itemId, warehouseId: st.warehouseId } } });
            if (!bal?.averageUnitCost || !bal.averageUnitCostCurrency) {
              throw new ConflictError(`${l.item.sku} has no cost basis in this warehouse; record a unit cost with its count before posting`);
            }
            unitCost = bal.averageUnitCost;
            currency = bal.averageUnitCostCurrency.trim();
          }
        }
        const movement = await postMovementInTransaction(tx, session, {
          warehouse,
          itemId: l.itemId,
          movementType: "adjustment",
          quantity: variance,
          unitCost,
          currency,
          referenceType: "manual",
          referenceId: st.id,
          reason: `Stocktake ${st.stocktakeNumber}: counted ${l.countedQty!.toString()} vs expected ${(l.expectedQty ?? ZERO).toString()}`,
          clientRequestId: randomUUID(),
        });
        await tx.stocktakeLine.update({ where: { id: l.id }, data: { adjustmentMovementId: movement.id } });
        posted += 1;
      }
      await tx.stocktake.update({ where: { id: st.id }, data: { status: "posted", postedAt: new Date(), postedById: session.userId } });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: st.branchId,
        actorUserId: session.userId,
        entityType: "stocktake",
        entityId: st.id,
        action: "transition",
        beforeValue: { status: "counting" },
        afterValue: { status: "posted", adjustmentsPosted: posted },
      });
      await notifyCreator(tx, session.orgId, {
        creatorId: st.createdById, actorId: session.userId, type: "stocktake_posted",
        title: `Stocktake ${st.stocktakeNumber} was posted`, body: `${posted} stock adjustment${posted === 1 ? "" : "s"} recorded.`, link: `/inventory/stocktakes/${st.id}`,
      });
    });
  } catch (err) {
    throw mapStockTriggerError(err);
  }
  return getStocktake(session, st.id);
}

export async function cancelStocktake(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "stocktake:count");
  const parsed = cancelSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to cancel a stocktake", parsed.error.issues);
  const st = await findInScope(session, id);
  if (!st) throw new NotFoundError("Stocktake");
  if (st.status === "cancelled") return toView(session, st);
  if (st.status === "posted") throw new ConflictError("A posted stocktake can't be cancelled; its adjustments are in the ledger");
  await prisma.$transaction(async (tx) => {
    const res = await tx.stocktake.updateMany({ where: { id: st.id, status: st.status }, data: { status: "cancelled", cancelledAt: new Date(), cancelReason: parsed.data.reason } });
    if (res.count !== 1) throw new ConflictError("This stocktake changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: st.branchId, actorUserId: session.userId, entityType: "stocktake", entityId: st.id, action: "transition", beforeValue: { status: st.status }, afterValue: { status: "cancelled" }, reason: parsed.data.reason });
  });
  return getStocktake(session, st.id);
}
