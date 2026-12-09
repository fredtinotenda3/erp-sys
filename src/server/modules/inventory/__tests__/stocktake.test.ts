// Stocktakes / cycle counts -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createWarehouse } from "../warehouse-service";
import { adjustStock, listStockBalances, receiveStock } from "../stock-service";
import { findBalanceMismatches } from "../reconciliation";
import { cancelStocktake, createStocktake, getStocktake, listStocktakes, postStocktake, recordCounts, startCounting } from "../stocktake-service";
import { requestApproval, decideApproval, setApprovalPolicy } from "../../approvals/approval-service";
import { prisma } from "../../../shared/db";
import { ApprovalRequiredError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../../shared/errors";

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const wh = await createWarehouse(owner, { branchId: org.branchId, name: `WH ${label}` });
  const mk = async (sku: string) => (await createItem(owner, { sku: `${sku}-${label}-${Date.now().toString(36)}`, itemType: "raw_material", name: sku, uom: "kg" })) as any;
  const a = await mk("A");
  const b = await mk("B");
  const c = await mk("C"); // never received: no stock record, no cost basis
  await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: wh.id, itemId: a.id, quantity: 100, unitCost: 2, currency: "USD" });
  await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: wh.id, itemId: b.id, quantity: 50, unitCost: 4, currency: "USD" });
  const b1 = [org.branchId];
  return {
    org, owner, wh, a, b, c,
    inv: await sessionWithRole(owner, org.organizationId, "INVENTORY_MANAGER", `${label}-inv`, b1),
    fin: await sessionWithRole(owner, org.organizationId, "FINANCE_MANAGER", `${label}-fin`, b1),
    ops: await sessionWithRole(owner, org.organizationId, "OPERATIONS_MANAGER", `${label}-ops`, b1),
  };
}
const qty = async (s: any, itemId: string, warehouseId: string) => ((await listStockBalances(s, { itemId, warehouseId })) as any[])[0]?.quantity?.toString();

describe("stocktakes", () => {
  it("full count: snapshots expected, posts only variances through the ledger, values found stock at average cost", async () => {
    const t = await setup("st-full");
    const { stocktake: st, replayed } = await createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: t.wh.id });
    expect(replayed).toBe(false);
    expect(st).toMatchObject({ status: "draft", stocktakeNumber: "ST-000001", isFullCount: true, progress: { counted: 0, total: 2 } });
    // One open stocktake per warehouse.
    await expect(createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: t.wh.id })).rejects.toThrow(/already has an open stocktake/);
    await expect(recordCounts(t.inv, st.id, { counts: [{ itemId: t.a.id, countedQty: 1 }] })).rejects.toThrow(/Start counting first/);

    const counting = await startCounting(t.inv, st.id);
    const line = (id: string) => counting.lines.find((l) => l.itemId === id)!;
    expect(line(t.a.id).expectedQty).toBe("100");
    expect(line(t.b.id).expectedQty).toBe("50");

    // Stock moving after the snapshot is preserved: variance is against the snapshot.
    await adjustStock(t.owner, { clientRequestId: randomUUID(), warehouseId: t.wh.id, itemId: t.a.id, quantity: -10, reason: "used after count started" });

    await recordCounts(t.inv, st.id, { counts: [{ itemId: t.a.id, countedQty: 97 }] });
    await expect(postStocktake(t.fin, st.id)).rejects.toThrow(/1 item is not counted yet/);
    await recordCounts(t.inv, st.id, { counts: [{ itemId: t.b.id, countedQty: 53 }] });

    // Counters can't post; posting is a separate capability.
    await expect(postStocktake(t.inv, st.id)).rejects.toBeInstanceOf(ForbiddenError);
    const posted = await postStocktake(t.fin, st.id);
    expect(posted.status).toBe("posted");
    const pa = posted.lines.find((l) => l.itemId === t.a.id)!;
    const pb = posted.lines.find((l) => l.itemId === t.b.id)!;
    expect(pa).toMatchObject({ varianceQty: "-3" });
    expect(pb).toMatchObject({ varianceQty: "3", postedUnitCost: "4", postedCurrency: "USD" });
    expect(pa.adjustmentMovementId).not.toBeNull();

    expect(await qty(t.owner, t.a.id, t.wh.id)).toBe("87"); // 100 - 10 - 3
    expect(await qty(t.owner, t.b.id, t.wh.id)).toBe("53");
    const mv = await prisma.stockMovement.findUnique({ where: { id: pa.adjustmentMovementId! } });
    expect(mv).toMatchObject({ movementType: "adjustment", referenceType: "manual", referenceId: st.id });
    expect(mv!.reason).toMatch(/^Stocktake ST-000001/);
    expect(await findBalanceMismatches(t.org.organizationId)).toEqual([]);

    // Posted is final and idempotent.
    expect((await postStocktake(t.fin, st.id)).status).toBe("posted");
    await expect(cancelStocktake(t.inv, st.id, { reason: "too late" })).rejects.toBeInstanceOf(ConflictError);
    await expect(prisma.stocktake.update({ where: { id: st.id }, data: { notes: "edited" } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.stocktakeLine.update({ where: { id: pa.id }, data: { countedQty: 1 } })).rejects.toThrow();
  });

  it("cycle count: needs a cost to value newly found stock, refuses counts that would leave the ledger negative, and can be cancelled", async () => {
    const t = await setup("st-cycle");
    const { stocktake: st } = await createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: t.wh.id, itemIds: [t.c.id], notes: "Aisle 4" });
    expect(st).toMatchObject({ isFullCount: false, progress: { total: 1 } });
    await startCounting(t.inv, st.id);
    await recordCounts(t.inv, st.id, { counts: [{ itemId: t.c.id, countedQty: 5 }] });
    await expect(postStocktake(t.fin, st.id)).rejects.toThrow(/no cost basis/);
    await expect(recordCounts(t.inv, st.id, { counts: [{ itemId: t.c.id, countedQty: 5, unitCost: 3 }] })).rejects.toBeInstanceOf(ValidationError);
    await expect(recordCounts(t.inv, st.id, { counts: [{ itemId: t.a.id, countedQty: 5 }] })).rejects.toThrow(/not part of this stocktake/);
    await recordCounts(t.inv, st.id, { counts: [{ itemId: t.c.id, countedQty: 5, unitCost: 3, currency: "USD" }] });
    await postStocktake(t.fin, st.id);
    expect(await qty(t.owner, t.c.id, t.wh.id)).toBe("5");

    // Expected 100, counted 10, but 95 left after the snapshot: a -90 adjustment would go negative.
    const { stocktake: st2 } = await createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: t.wh.id, itemIds: [t.a.id] });
    await startCounting(t.inv, st2.id);
    await adjustStock(t.owner, { clientRequestId: randomUUID(), warehouseId: t.wh.id, itemId: t.a.id, quantity: -95, reason: "dispatched meanwhile" });
    await recordCounts(t.inv, st2.id, { counts: [{ itemId: t.a.id, countedQty: 10 }] });
    await expect(postStocktake(t.fin, st2.id)).rejects.toThrow(/Insufficient stock/);
    expect((await getStocktake(t.inv, st2.id)).status).toBe("counting"); // nothing half-posted
    await expect(cancelStocktake(t.inv, st2.id, { reason: "x" })).rejects.toBeInstanceOf(ValidationError);
    expect((await cancelStocktake(t.inv, st2.id, { reason: "recount next week" })).status).toBe("cancelled");
    expect(await qty(t.owner, t.a.id, t.wh.id)).toBe("5");
    expect((await listStocktakes(t.inv, { status: "cancelled" })).total).toBe(1);
  });

  it("is idempotent, scoped to the user's branches and organization, and can be gated by approval", async () => {
    const t = await setup("st-scope");
    const other = await setup("st-scope2");
    const key = randomUUID();
    const first = await createStocktake(t.inv, { clientRequestId: key, warehouseId: t.wh.id, itemIds: [t.a.id] });
    expect((await createStocktake(t.inv, { clientRequestId: key, warehouseId: t.wh.id, itemIds: [t.a.id] })).replayed).toBe(true);
    await expect(getStocktake(other.owner, first.stocktake.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: other.wh.id })).rejects.toBeInstanceOf(NotFoundError);
    await expect(createStocktake(t.inv, { clientRequestId: randomUUID(), warehouseId: t.wh.id, itemIds: [other.a.id] })).rejects.toThrow(/do not belong/);

    await setApprovalPolicy(t.owner, "stocktake", { isActive: true });
    await startCounting(t.inv, first.stocktake.id);
    await recordCounts(t.inv, first.stocktake.id, { counts: [{ itemId: t.a.id, countedQty: 99 }] });
    await expect(postStocktake(t.fin, first.stocktake.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    const req = await requestApproval(t.fin, { entityType: "stocktake", entityId: first.stocktake.id });
    expect(req.amount).toBeNull(); // variance value isn't known before posting; never invented
    await decideApproval(t.ops, req.id, { decision: "approve" });
    expect((await postStocktake(t.fin, first.stocktake.id)).status).toBe("posted");
    expect(await qty(t.owner, t.a.id, t.wh.id)).toBe("99");
  });
});
