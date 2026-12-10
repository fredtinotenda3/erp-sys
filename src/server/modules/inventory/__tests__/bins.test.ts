// Warehouse bins: locations, putaway / move / pick by scanned codes, lot limits, FEFO pick suggestions,
// reconciliation against stock-core, append-only history and idempotency. Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { createWarehouse } from "../warehouse-service";
import { adjustStock } from "../stock-service";
import { confirmPurchaseOrder, createPurchaseOrder } from "../../purchasing/purchase-order-service";
import { receiveGoodsForPurchaseOrder } from "../../purchasing/goods-receipt-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import {
  createLocation, createLocationRange, getBinReconciliation, getBinStock, listBinMovements, recordBinMovement, scanLocation, suggestPick, suggestPutaway, updateLocation,
} from "../bin-service";

describe("warehouse bins", () => {
  it("puts away, moves and picks by scanned code, within what stock-core holds", async () => {
    const org = await createTestOrg("bins");
    const owner = await ownerSession(org);
    const inv = await sessionWithRole(owner, org.organizationId, "INVENTORY_MANAGER", "bins-inv", [org.branchId]);
    const viewer = await sessionWithRole(owner, org.organizationId, "VIEWER", "bins-vw", [org.branchId]);
    const wh = await createWarehouse(owner, { branchId: org.branchId, name: "Main" });
    const supplier = (await createSupplier(owner, { name: "Pellets Co" })) as { id: string };
    const sku = `PEL-${Date.now()}`;
    const resin = (await createItem(owner, { sku, itemType: "raw_material", name: "Pellets", uom: "kg" })) as { id: string };

    // Two lots: B expires before A.
    const po = (await confirmPurchaseOrder(owner, ((await createPurchaseOrder(owner, { branchId: org.branchId, supplierId: supplier.id, currency: "USD", lines: [{ itemId: resin.id, quantity: 100, uom: "kg", unitPrice: 1 }, { itemId: resin.id, quantity: 50, uom: "kg", unitPrice: 1 }] })) as { id: string }).id)) as { id: string; lines: { id: string }[] };
    await receiveGoodsForPurchaseOrder(owner, po.id, { clientRequestId: randomUUID(), lines: [
      { poLineId: po.lines[0]!.id, warehouseId: wh.id, receivedQty: 100, acceptedQty: 100, rejectedQty: 0, expiryDate: "2030-12-31" },
      { poLineId: po.lines[1]!.id, warehouseId: wh.id, receivedQty: 50, acceptedQty: 50, rejectedQty: 0, expiryDate: "2029-06-30" },
    ] });
    const lots = await prisma.materialLot.findMany({ where: { orgId: org.organizationId, itemId: resin.id }, orderBy: { expiryDate: "asc" } });
    const [lotB, lotA] = lots as [typeof lots[0], typeof lots[0]];

    // Locations.
    await expect(createLocation(viewer, { warehouseId: wh.id, code: "R-01" })).rejects.toBeInstanceOf(ForbiddenError);
    await createLocation(inv, { warehouseId: wh.id, code: "rcv", kind: "receiving" });
    const range = await createLocationRange(inv, { warehouseId: wh.id, prefix: "A-", from: 1, to: 3 });
    expect(range.created).toEqual(["A-01", "A-02", "A-03"]);
    expect((await createLocationRange(inv, { warehouseId: wh.id, prefix: "A-", from: 3, to: 4 })).skipped).toEqual(["A-03"]);
    const pick = await createLocation(inv, { warehouseId: wh.id, code: "P-01", kind: "picking" });
    await expect(createLocation(inv, { warehouseId: wh.id, code: "a-01" })).rejects.toBeInstanceOf(ConflictError);

    const move = (body: Record<string, unknown>) => recordBinMovement(inv, { clientRequestId: randomUUID(), sku, ...body });
    // Putaway is limited by what is on hand and not yet binned, and by the lot's remaining quantity.
    await move({ kind: "putaway", to: "a-01", lotNumber: lotA.lotNumber, quantity: 80 });
    await expect(move({ kind: "putaway", to: "A-02", lotNumber: lotA.lotNumber, quantity: 30 })).rejects.toThrow(/has 20 left to put away/);
    await move({ kind: "putaway", to: "A-02", lotNumber: lotB.lotNumber, quantity: 50 });
    await expect(move({ kind: "putaway", to: "A-03", quantity: 30 })).rejects.toThrow(/Only 20 kg/);
    // Moves need stock in the source; a replay doesn't double-post.
    await expect(move({ kind: "move", from: "A-01", to: "P-01", lotNumber: lotB.lotNumber, quantity: 1 })).rejects.toThrow(/holds 0/);
    const id = randomUUID();
    await recordBinMovement(inv, { clientRequestId: id, sku, kind: "move", from: "A-02", to: "P-01", lotNumber: lotB.lotNumber, quantity: 20 });
    expect((await recordBinMovement(inv, { clientRequestId: id, sku, kind: "move", from: "A-02", to: "P-01", lotNumber: lotB.lotNumber, quantity: 20 })).replayed).toBe(true);
    await expect(move({ kind: "move", from: "A-02", to: "A-02", lotNumber: lotB.lotNumber, quantity: 1 })).rejects.toThrow();

    const scan = await scanLocation(viewer, "p-01");
    expect(scan.location.code).toBe("P-01");
    expect(scan.contents).toMatchObject([{ item: { sku }, lot: { lotNumber: lotB.lotNumber }, quantity: "20" }]);

    // FEFO: lot B (earlier expiry) first, picking location before storage; shortfall reported, never over-allocated.
    const sp = await suggestPick(viewer, { warehouseId: wh.id, itemId: resin.id, quantity: 60 });
    expect(sp.lines.map((l) => [l.location.code, l.lot?.lotNumber, l.quantity])).toEqual([["P-01", lotB.lotNumber, "20"], ["A-02", lotB.lotNumber, "30"], ["A-01", lotA.lotNumber, "10"]]);
    expect((await suggestPick(viewer, { warehouseId: wh.id, itemId: resin.id, quantity: 500 })).shortfall).toBe("370");
    // Putaway suggestions consolidate first, then empty bins.
    const pa = await suggestPutaway(viewer, { warehouseId: wh.id, itemId: resin.id, lotId: lotA.id });
    expect(pa.slice(0, 2)).toEqual([{ code: "A-01", kind: "storage", reason: "holds the same lot" }, expect.objectContaining({ reason: "holds the same item" })]);
    expect(pa.some((p) => p.code === "A-03" && p.reason === "empty")).toBe(true);

    // Pick, then reconcile with stock-core: on hand 150, binned 130 - 20 picked = 110 (the picked 20 left through another flow).
    await move({ kind: "pick", from: "P-01", lotNumber: lotB.lotNumber, quantity: 20, reference: "Issue to JOB-1" });
    let rec = (await getBinReconciliation(viewer, wh.id)).find((r) => r.item.id === resin.id)!;
    expect(rec).toMatchObject({ onHand: "150", binned: "110", unbinned: "40", discrepancy: null });
    // Stock leaving without a pick shows as a discrepancy, never silently fixed.
    await adjustStock(owner, { clientRequestId: randomUUID(), warehouseId: wh.id, itemId: resin.id, quantity: -60, reason: "Spillage write-off" });
    rec = (await getBinReconciliation(viewer, wh.id)).find((r) => r.item.id === resin.id)!;
    expect(rec).toMatchObject({ onHand: "90", binned: "110", unbinned: "0", discrepancy: "20" });
    await move({ kind: "unbin", from: "A-01", lotNumber: lotA.lotNumber, quantity: 20, reference: "Spillage" });
    expect((await getBinReconciliation(viewer, wh.id)).find((r) => r.item.id === resin.id)!.discrepancy).toBeNull();

    // A location holding stock can't be deactivated; history is append-only.
    await expect(updateLocation(inv, (await scanLocation(inv, "A-01")).location.id, { isActive: false })).rejects.toThrow(/still holds stock/);
    expect((await updateLocation(inv, pick.id, { isActive: false })).isActive).toBe(false);
    await expect(move({ kind: "putaway", to: "P-01", quantity: 1 })).rejects.toThrow(/inactive/);
    const hist = await listBinMovements(viewer, { warehouseId: wh.id });
    expect(hist.map((h) => h.kind)).toEqual(["unbin", "pick", "move", "putaway", "putaway"]);
    await expect(prisma.binMovement.update({ where: { id: hist[0]!.id }, data: { reference: "x" } })).rejects.toThrow(/immutable|permission denied|not allowed/i);
    expect((await getBinStock(viewer, { warehouseId: wh.id, itemId: resin.id })).reduce((s, r) => s + Number(r.quantity), 0)).toBe(90);
  });
});
