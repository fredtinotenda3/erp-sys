// Goods returned to stock on a credit note (core).
//
// A credit-note line marked returnToStock brings its quantity back when the credit note is issued:
// into the finished-goods batches it was dispatched from, latest dispatch first, each portion at the
// unit cost that batch's dispatch movement left at (never invented), in that batch's warehouse.
// One customer_return stock movement + one customer_return batch movement + one credit_note_return
// row per portion, in the issuing transaction. What can come back is bounded per dispatch
// allocation (quantity dispatched minus what earlier credit notes brought back and didn't reverse):
// checked here under row locks and by a trigger.
//
// Voiding an issued credit note takes each portion back out (an adjustment of the batch and the
// ledger). Refused if those goods have since left the batch -- the ledger never goes negative.
//
// Limit: returns are matched to dispatches at the sales-order-line level; when one order line was
// billed on several invoices, a credit on one invoice can draw on any of the line's dispatches.
import { randomUUID } from "node:crypto";
import { Prisma } from "../../../generated/prisma/client";
import type { Db } from "../../shared/db";
import { ConflictError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { postMovementInTransaction } from "../inventory/stock-core";
import { remainingOfBatch } from "../inventory/finished-goods-service";

const ZERO = new Prisma.Decimal(0);

export interface ReturnableAllocation {
  allocationId: string;
  batchId: string;
  warehouseId: string;
  branchId: string;
  itemId: string;
  dispatchedAt: Date;
  remaining: Prisma.Decimal;
  unitCost: Prisma.Decimal | null;
  currency: string | null;
}

/** Dispatch allocations of these order lines that can still take goods back, latest dispatch first. */
export async function returnableAllocations(db: Db, orgId: string, salesOrderLineIds: string[]) {
  const allocs = await db.dispatchBatchAllocation.findMany({
    where: { orgId, dispatchLine: { salesOrderLineId: { in: salesOrderLineIds } } },
    include: {
      dispatchLine: { select: { salesOrderLineId: true, dispatch: { select: { dispatchedAt: true, warehouseId: true } } } },
      fgBatchMovement: { select: { movement: { select: { unitCost: true, currency: true, warehouseId: true, branchId: true, itemId: true } } } },
    },
  });
  const returned = allocs.length
    ? await db.creditNoteReturn.groupBy({ by: ["dispatchBatchAllocationId"], where: { orgId, dispatchBatchAllocationId: { in: allocs.map((a) => a.id) }, reversalMovementId: null }, _sum: { quantity: true } })
    : [];
  const back = new Map(returned.map((r) => [r.dispatchBatchAllocationId, r._sum.quantity ?? ZERO]));
  const bySoLine = new Map<string, ReturnableAllocation[]>();
  for (const a of allocs) {
    const m = a.fgBatchMovement.movement;
    const row: ReturnableAllocation = {
      allocationId: a.id,
      batchId: a.batchId,
      warehouseId: m.warehouseId,
      branchId: m.branchId,
      itemId: m.itemId,
      dispatchedAt: a.dispatchLine.dispatch.dispatchedAt,
      remaining: a.quantity.sub(back.get(a.id) ?? ZERO),
      unitCost: m.unitCost,
      currency: m.currency?.trim() ?? null,
    };
    const list = bySoLine.get(a.dispatchLine.salesOrderLineId) ?? [];
    list.push(row);
    bySoLine.set(a.dispatchLine.salesOrderLineId, list);
  }
  for (const list of bySoLine.values()) list.sort((x, y) => y.dispatchedAt.getTime() - x.dispatchedAt.getTime() || x.allocationId.localeCompare(y.allocationId));
  return bySoLine;
}

export function returnableQty(list: ReturnableAllocation[] | undefined) {
  return (list ?? []).reduce((t, a) => t.add(Prisma.Decimal.max(a.remaining, ZERO)), ZERO);
}

/** Posts the returns of an issuing credit note. Runs inside the issue transaction. */
export async function postCreditNoteReturns(
  tx: Prisma.TransactionClient,
  session: AuthenticatedSession,
  cn: { id: string; creditNoteNumber: string; lines: { id: string; lineNo: number; quantity: Prisma.Decimal; returnToStock: boolean; salesOrderLineId: string | null; sku: string | null }[] },
) {
  const marked = cn.lines.filter((l) => l.returnToStock);
  if (marked.length === 0) return 0;
  // An opening-balance line billed no goods: nothing can come back into stock against it.
  const noGoods = marked.find((l) => l.salesOrderLineId === null);
  if (noGoods) throw new ConflictError(`Line ${noGoods.lineNo}: an opening-balance amount has no goods to return to stock`);
  const lines = marked.map((l) => ({ ...l, salesOrderLineId: l.salesOrderLineId as string, sku: l.sku ?? "" }));
  // Serialise returns against the same dispatches (the trigger locks each allocation row as well).
  const soLineIds = [...new Set(lines.map((l) => l.salesOrderLineId))];
  for (const id of soLineIds.sort()) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"credit_return:" + id}))`;
  const available = await returnableAllocations(tx, session.orgId, soLineIds);
  let posted = 0;
  for (const l of lines) {
    let need = l.quantity;
    const list = available.get(l.salesOrderLineId) ?? [];
    if (returnableQty(list).lessThan(need)) {
      throw new ConflictError(`Line ${l.lineNo} (${l.sku}): only ${returnableQty(list).toString()} of what was dispatched can still come back into stock`);
    }
    for (const a of list) {
      if (need.lte(0)) break;
      if (a.remaining.lte(0)) continue;
      const q = Prisma.Decimal.min(a.remaining, need);
      if (a.unitCost === null || a.currency === null) {
        throw new ConflictError(`Line ${l.lineNo} (${l.sku}): the dispatch it came from has no recorded cost, so the goods can't be valued coming back`);
      }
      const unitCost = a.unitCost;
      const currency = a.currency;
      await postMovementInTransaction(tx, session, {
        warehouse: { id: a.warehouseId, branchId: a.branchId },
        itemId: a.itemId,
        movementType: "customer_return",
        quantity: q,
        unitCost,
        currency,
        referenceType: "credit_note",
        referenceId: cn.id,
        reason: `Returned on ${cn.creditNoteNumber}`,
        clientRequestId: randomUUID(),
        afterInsert: async (inner, m) => {
          const fg = await inner.fgBatchMovement.create({
            data: { orgId: session.orgId, batchId: a.batchId, movementId: m.id, type: "customer_return", quantity: q, reason: `Returned on ${cn.creditNoteNumber}`, createdById: session.userId },
          });
          await inner.creditNoteReturn.create({
            data: {
              orgId: session.orgId, creditNoteId: cn.id, creditNoteLineId: l.id, dispatchBatchAllocationId: a.allocationId, batchId: a.batchId,
              warehouseId: a.warehouseId, quantity: q, unitCost, currency, stockMovementId: m.id, fgBatchMovementId: fg.id,
            },
          });
        },
      });
      a.remaining = a.remaining.sub(q);
      need = need.sub(q);
      posted += 1;
    }
  }
  return posted;
}

/** Takes a voided credit note's returned goods back out. Runs inside the void transaction. */
export async function reverseCreditNoteReturns(tx: Prisma.TransactionClient, session: AuthenticatedSession, cn: { id: string; creditNoteNumber: string | null }) {
  const rows = await tx.creditNoteReturn.findMany({ where: { orgId: session.orgId, creditNoteId: cn.id, reversalMovementId: null }, orderBy: { createdAt: "asc" } });
  for (const r of rows) {
    const batch = await tx.finishedGoodsBatch.findFirstOrThrow({ where: { orgId: session.orgId, id: r.batchId }, select: { goodQty: true, warehouse: { select: { id: true, branchId: true } }, productItemId: true } });
    await tx.$queryRaw`SELECT id FROM finished_goods_batch WHERE id = ${r.batchId}::uuid FOR UPDATE`;
    const left = await remainingOfBatch(tx, session.orgId, r.batchId, batch.goodQty);
    if (left.lessThan(r.quantity)) {
      throw new ConflictError(`The goods returned on ${cn.creditNoteNumber ?? "this credit note"} have since left their batch (${left.toString()} of ${r.quantity.toString()} still there), so it can't be voided`);
    }
    const reason = `Void of ${cn.creditNoteNumber ?? "credit note"}: returned goods taken back out`;
    await postMovementInTransaction(tx, session, {
      warehouse: { id: batch.warehouse.id, branchId: batch.warehouse.branchId },
      itemId: batch.productItemId,
      movementType: "adjustment",
      quantity: r.quantity.neg(),
      unitCost: null,
      currency: null,
      referenceType: "credit_note",
      referenceId: cn.id,
      reason,
      clientRequestId: randomUUID(),
      afterInsert: async (inner, m) => {
        const fg = await inner.fgBatchMovement.create({ data: { orgId: session.orgId, batchId: r.batchId, movementId: m.id, type: "adjustment", quantity: r.quantity.neg(), reason, createdById: session.userId } });
        await inner.creditNoteReturn.update({ where: { id: r.id }, data: { reversalMovementId: m.id, reversalFgBatchMovementId: fg.id, reversedAt: new Date() } });
      },
    });
  }
  return rows.length;
}
