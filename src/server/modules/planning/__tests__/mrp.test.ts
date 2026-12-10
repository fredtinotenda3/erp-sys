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
import { convertToProductionJob, convertToPurchaseOrder, listMrpConversions, mrpToCsv, runMrp } from "../mrp-service";
import { prisma } from "../../../shared/db";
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
    expect(r.basis).toBe("time_phased");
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
    expect(csv.split("\r\n")[0]).toBe("sku,name,uom,level,action,leadTimeDays,salesOrders,jobMaterials,plannedProduction,onHand,openPurchaseOrders,openJobs,projected,reorderThreshold,suggestedQty,firstNeedDate,firstReleaseDate,lateOrders,expedites,reason");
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
    const csv = mrpToCsv({ rows: [{ sku: "=HYPERLINK(1)", name: 'a,"b"', uom: "ea", level: 0, action: "buy", leadTimeDays: null, demand: { salesOrders: "1", jobMaterials: "0", plannedProduction: "0" }, supply: { onHand: "0", openPurchaseOrders: "0", openJobs: "0" }, projected: "-1", reorderThreshold: null, suggestedQty: "1", plannedOrders: [{ needDate: "2027-01-05", releaseDate: "2027-01-05", quantity: "1", late: false }], exceptions: [], reason: "shortage" }] } as any);
    expect(csv.split("\r\n")[1]).toBe(`'=HYPERLINK(1),"a,""b""",ea,0,buy,,1,0,0,0,0,0,-1,,1,2027-01-05,2027-01-05,0,0,shortage`);
  });
});

const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);

describe("MRP: dates, lead times and conversion to drafts", () => {
  it("dates planned orders by need, offsets release by lead time, flags late and undated", async () => {
    const t = await setup("mrp-dates");
    const p = await productWithActiveBom(t.owner, [{ bomQty: 2, uom: "kg" }]);
    const resin = p.materialItems[0]!;
    await updateItem(t.owner, p.product.id, { leadTimeDays: 2 });
    await updateItem(t.owner, resin.id, { leadTimeDays: 10 });
    const so: any = await createSalesOrder(t.owner, { branchId: t.org.branchId, customerId: t.customer.id, currency: "USD", requestedDeliveryDate: day(5), lines: [{ itemId: p.product.id, quantity: 10, unitPrice: 9 }] });
    await confirmSalesOrder(t.owner, so.id);

    const r: any = await runMrp(t.owner);
    const P = row(r, p.product.id);
    expect(P).toMatchObject({ leadTimeDays: 2, suggestedQty: "10", firstShortageDate: day(5), flags: { undatedDocuments: false, leadTimeUnknown: false } });
    expect(P.plannedOrders).toEqual([{ needDate: day(5), releaseDate: day(3), quantity: "10", late: false }]);
    // Resin is needed when production starts (day 3); with 10 days' lead time it should have been ordered already.
    const R = row(r, resin.id);
    expect(R.plannedOrders).toEqual([{ needDate: day(3), releaseDate: day(-7), quantity: "20", late: true }]);
    expect(r.summary.lateOrders).toBe(1);

    // An undated order counts as due today and is flagged; unknown lead time plans with no offset.
    const x: any = await createItem(t.owner, { sku: `X-${Date.now().toString(36)}`, itemType: "finished_good", name: "Bought-in", uom: "ea" });
    const so2: any = await createSalesOrder(t.owner, { branchId: t.org.branchId, customerId: t.customer.id, currency: "USD", lines: [{ itemId: x.id, quantity: 3, unitPrice: 1 }] });
    await confirmSalesOrder(t.owner, so2.id);
    const X = row(await runMrp(t.owner), x.id);
    expect(X).toMatchObject({ action: "buy", flags: { undatedDocuments: true, leadTimeUnknown: true } });
    expect(X.plannedOrders).toEqual([{ needDate: day(0), releaseDate: day(0), quantity: "3", late: false }]);
  });

  it("pulls in supply that arrives too late as an expedite, instead of ordering again", async () => {
    const t = await setup("mrp-exp");
    const p = await productWithActiveBom(t.owner, [{ bomQty: 2, uom: "kg" }]);
    const resin = p.materialItems[0]!;
    // A job starting on day 2 needs 10 kg; the only resin is a PO due on day 10.
    await createJob(t.owner, { branchId: t.org.branchId, productItemId: p.product.id, plannedQty: 5, plannedStart: day(2), plannedEnd: day(4) });
    const po: any = await createPurchaseOrder(t.owner, { branchId: t.org.branchId, supplierId: t.supplier.id, currency: "USD", requestedDeliveryDate: day(10), lines: [{ itemId: resin.id, quantity: 10, uom: "kg", unitPrice: 1 }] });
    await confirmPurchaseOrder(t.owner, po.id);
    const R = row(await runMrp(t.owner), resin.id);
    expect(R).toMatchObject({ suggestedQty: "0", plannedOrders: [] });
    expect(R.exceptions).toEqual([{ type: "expedite", reference: po.poNumber, kind: "purchase_order", scheduledDate: day(10), neededBy: day(2), quantity: "10" }]);
  });

  it("turns suggestions into draft POs and jobs, once per request, with a trail", async () => {
    const t = await setup("mrp-conv");
    const p = await productWithActiveBom(t.owner, [{ bomQty: 2, uom: "kg" }]);
    const resin = p.materialItems[0]!;
    await updateItem(t.owner, p.product.id, { leadTimeDays: 1 });
    const so: any = await createSalesOrder(t.owner, { branchId: t.org.branchId, customerId: t.customer.id, currency: "USD", requestedDeliveryDate: day(20), lines: [{ itemId: p.product.id, quantity: 4, unitPrice: 9 }] });
    await confirmSalesOrder(t.owner, so.id);

    const key = randomUUID();
    const body = { clientRequestId: key, branchId: t.org.branchId, supplierId: t.supplier.id, currency: "USD", lines: [{ itemId: resin.id, quantity: 8, unitPrice: 2.5 }] };
    const { purchaseOrder, replayed } = await convertToPurchaseOrder(t.owner, body);
    expect(replayed).toBe(false);
    expect(purchaseOrder).toMatchObject({ status: "draft", requestedDeliveryDate: day(19) }); // resin needed at the job's release
    expect((await convertToPurchaseOrder(t.owner, body)).purchaseOrder.id).toBe(purchaseOrder.id);
    expect(await prisma.purchaseOrder.count({ where: { orgId: t.org.organizationId } })).toBe(1);

    const { job } = (await convertToProductionJob(t.owner, { clientRequestId: randomUUID(), branchId: t.org.branchId, productItemId: p.product.id, plannedQty: 4 })) as any;
    expect(job).toMatchObject({ status: "planned" });
    expect(new Date(job.plannedStart).toISOString().slice(0, 10)).toBe(day(19));
    expect(new Date(job.plannedEnd).toISOString().slice(0, 10)).toBe(day(20));
    await expect(convertToProductionJob(t.owner, { clientRequestId: randomUUID(), branchId: t.org.branchId, productItemId: resin.id, plannedQty: 1 })).rejects.toThrow(/buy it instead|active bill/);
    await expect(convertToProductionJob(t.owner, { clientRequestId: key, branchId: t.org.branchId, productItemId: p.product.id, plannedQty: 4 })).rejects.toThrow(/different conversion/);

    const trailRows = await listMrpConversions(t.owner);
    expect(trailRows.map((c) => c.kind).sort()).toEqual(["production_job", "purchase_order"]);
    await expect(prisma.mrpConversion.delete({ where: { id: (await prisma.mrpConversion.findFirstOrThrow({ where: { orgId: t.org.organizationId } })).id } })).rejects.toThrow();

    // Each conversion needs the create right for what it makes.
    const prod = await sessionWithRole(t.owner, t.org.organizationId, "PRODUCTION_MANAGER", "mrp-pm", [t.org.branchId]);
    await expect(convertToPurchaseOrder(prod, { ...body, clientRequestId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
