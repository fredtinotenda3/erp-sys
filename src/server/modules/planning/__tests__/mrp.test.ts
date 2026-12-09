// Basic MRP -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { createBranch } from "../../iam/branch-service";
import { productWithActiveBom, sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem, updateItem } from "../../catalog/item-service";
import { createBomVersion, activateBomVersion } from "../../catalog/bom-service";
import { createCustomer } from "../../customers/customer-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { confirmSalesOrder, createSalesOrder } from "../../sales/sales-order-service";
import { confirmPurchaseOrder, createPurchaseOrder } from "../../purchasing/purchase-order-service";
import { createJob } from "../../production/job-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { adjustStock, receiveStock } from "../../inventory/stock-service";
import { mrpToCsv, runMrp } from "../mrp-service";
import { ForbiddenError } from "../../../shared/errors";

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const wh = (await createWarehouse(owner, { branchId: org.branchId, name: "Main" })).id;
  const customer: any = await createCustomer(owner, { name: "Acme" });
  const supplier: any = await createSupplier(owner, { name: "Resin Co" });
  return { org, owner, wh, customer, supplier };
}
const row = (r: any, itemId: string) => r.rows.find((x: any) => x.itemId === itemId);

describe("MRP", () => {
  it("nets demand against stock, open jobs and open POs across BOM levels, with scrap and reorder thresholds", async () => {
    const t = await setup("mrp");
    // Product P (BOM: 2 kg resin + 1 sub-assembly S per unit); S (BOM: 0.5 kg resin, 10% scrap).
    const p = await productWithActiveBom(t.owner, [{ bomQty: 2, uom: "kg" }]);
    const resin = p.materialItems[0]!;
    const sub: any = await createItem(t.owner, { sku: `SUB-${Date.now().toString(36)}`, itemType: "wip", name: "Sub-assembly", uom: "ea" });
    const subBom = await createBomVersion(t.owner, sub.id, { lines: [{ materialItemId: resin.id, quantity: 0.5, uom: "kg", expectedScrapPct: 10 }] });
    await activateBomVersion(t.owner, sub.id, subBom!.id);
    const pBom2 = await createBomVersion(t.owner, p.product.id, { lines: [{ materialItemId: resin.id, quantity: 2, uom: "kg" }, { materialItemId: sub.id, quantity: 1, uom: "ea" }] });
    await activateBomVersion(t.owner, p.product.id, pBom2!.id);

    // Demand: 30 P on a confirmed order. Supply: 5 P on hand, an open job for 10 P.
    const so: any = await createSalesOrder(t.owner, { branchId: t.org.branchId, customerId: t.customer.id, currency: "USD", lines: [{ itemId: p.product.id, quantity: 30, unitPrice: 9 }] });
    await confirmSalesOrder(t.owner, so.id);
    await adjustStock(t.owner, { clientRequestId: randomUUID(), warehouseId: t.wh, itemId: p.product.id, quantity: 5, unitCost: 1, currency: "USD", reason: "opening stock" });
    const job: any = await createJob(t.owner, { branchId: t.org.branchId, productItemId: p.product.id, plannedQty: 10 });
    // Resin: 12 kg on hand, 20 kg on an open PO, reorder threshold 50 kg.
    await receiveStock(t.owner, { clientRequestId: randomUUID(), warehouseId: t.wh, itemId: resin.id, quantity: 12, unitCost: 2, currency: "USD" });
    const po: any = await createPurchaseOrder(t.owner, { branchId: t.org.branchId, supplierId: t.supplier.id, currency: "USD", lines: [{ itemId: resin.id, quantity: 20, uom: "kg", unitPrice: 2 }] });
    await confirmPurchaseOrder(t.owner, po.id);
    await updateItem(t.owner, resin.id, { reorderThreshold: 50 });

    const r: any = await runMrp(t.owner);
    expect(r.basis).toBe("not_time_phased");
    const P = row(r, p.product.id);
    expect(P).toMatchObject({ level: 0, action: "make", demand: { salesOrders: "30", total: "30" }, supply: { onHand: "5", openJobs: "10", total: "15" }, projected: "-15", suggestedQty: "15", reason: "shortage" });
    expect(P.references).toMatchObject({ salesOrders: [so.orderNumber], jobs: [job.jobNumber] });
    // S: the open job still needs 10 (its own requirement) + 15 P planned x 1 = 25; none on hand -> make 25.
    const S = row(r, sub.id);
    expect(S).toMatchObject({ level: 1, action: "make", demand: { jobMaterials: "10", plannedProduction: "15", total: "25" }, suggestedQty: "25" });
    // Resin: open job still needs 20 kg; planned P 15 x 2 = 30; planned S 25 x 0.5 x 1.10 = 13.75
    // -> 63.75 gross; supply 12 + 20 = 32 -> projected -31.75; top up to the 50 kg threshold -> buy 81.75.
    const R = row(r, resin.id);
    expect(R).toMatchObject({ level: 2, action: "buy", demand: { jobMaterials: "20", plannedProduction: "43.75", total: "63.75" }, supply: { onHand: "12", openPurchaseOrders: "20" }, projected: "-31.75", reorderThreshold: "50", suggestedQty: "81.75", reason: "shortage" });
    expect(r.summary).toMatchObject({ itemsToMake: 2, itemsToBuy: 1, bomCycles: [] });

    expect((await runMrp(t.owner, { onlySuggestions: true })).rows).toHaveLength(3);
    const csv = mrpToCsv(r);
    expect(csv.split("\r\n")[0]).toBe("sku,name,uom,level,action,salesOrders,jobMaterials,plannedProduction,onHand,openPurchaseOrders,openJobs,projected,reorderThreshold,suggestedQty,reason");
    expect(csv).toContain(",-31.75,"); // negative numbers stay numbers
  });

  it("is scoped to branches and the organization, and needs mrp:read", async () => {
    const t = await setup("mrp-scope");
    const b2 = (await createBranch(t.owner, { name: "Second" })).id;
    const p = await productWithActiveBom(t.owner, [{ bomQty: 1 }]);
    const so: any = await createSalesOrder(t.owner, { branchId: b2, customerId: t.customer.id, currency: "USD", lines: [{ itemId: p.product.id, quantity: 4, unitPrice: 1 }] });
    await confirmSalesOrder(t.owner, so.id);
    const ops1 = await sessionWithRole(t.owner, t.org.organizationId, "OPERATIONS_MANAGER", "mrp-o1", [t.org.branchId]);
    expect(row(await runMrp(ops1), p.product.id)).toBeUndefined();
    expect(row(await runMrp(t.owner, { branchId: b2 }), p.product.id).suggestedQty).toBe("4");
    await expect(runMrp(ops1, { branchId: b2 })).rejects.toBeInstanceOf(ForbiddenError);
    const fin = await sessionWithRole(t.owner, t.org.organizationId, "FINANCE_MANAGER", "mrp-f", [t.org.branchId]);
    await expect(runMrp(fin)).rejects.toBeInstanceOf(ForbiddenError); // mrp:read is Owner/Ops/Production/Inventory
    const other = await setup("mrp-other");
    expect(row(await runMrp(other.owner), p.product.id)).toBeUndefined();
  });

  it("neutralises spreadsheet formulas in CSV", () => {
    const csv = mrpToCsv({ rows: [{ sku: "=HYPERLINK(1)", name: 'a,"b"', uom: "ea", level: 0, action: "buy", demand: { salesOrders: "1", jobMaterials: "0", plannedProduction: "0" }, supply: { onHand: "0", openPurchaseOrders: "0", openJobs: "0" }, projected: "-1", reorderThreshold: null, suggestedQty: "1", reason: "shortage" }] } as any);
    expect(csv.split("\r\n")[1]).toBe(`'=HYPERLINK(1),"a,""b""",ea,0,buy,1,0,0,0,0,0,-1,,1,shortage`);
  });
});
