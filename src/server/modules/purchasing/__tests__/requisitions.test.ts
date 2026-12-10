// Purchase requisitions and supplier management: request -> approve -> order, segregation of duties,
// partial ordering, cancelled POs freeing quantity; supplier reviews, blocking, and the scorecard.
// Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { cancelPurchaseOrder, confirmPurchaseOrder, createPurchaseOrder } from "../purchase-order-service";
import { receiveGoodsForPurchaseOrder } from "../goods-receipt-service";
import { createBillDraft, postBill } from "../../payables/supplier-invoice-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { daysAgo, daysAhead } from "../../receivables/__tests__/ar-fixtures";
import {
  cancelRequisition, convertRequisition, createRequisition, decideRequisition, getRequisition, listRequisitions, submitRequisition, updateRequisition, withdrawRequisition,
} from "../requisition-service";
import { getSupplierScorecard, listSupplierReviews, recordSupplierReview } from "../../suppliers/supplier-performance-service";

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const supplier: any = await createSupplier(owner, { name: `Supplier ${label}` });
  const resin: any = await createItem(owner, { sku: `RQ-${label}-${Date.now()}`, itemType: "raw_material", name: "Resin", uom: "kg" });
  const ink: any = await createItem(owner, { sku: `RQI-${label}-${Date.now()}`, itemType: "raw_material", name: "Ink", uom: "l" });
  const ops = await sessionWithRole(owner, org.organizationId, "OPERATIONS_MANAGER", `${label}-ops`, [org.branchId]);
  const prod = await sessionWithRole(owner, org.organizationId, "PRODUCTION_MANAGER", `${label}-prod`, [org.branchId]);
  return { org, owner, supplier, resin, ink, ops, prod };
}

describe("purchase requisitions", () => {
  it("goes draft -> submitted -> approved by someone else, then into purchase orders without over-ordering", async () => {
    const c = await setup("rq-flow");
    const key = randomUUID();
    const input = { clientRequestId: key, branchId: c.org.branchId, purpose: "Resin for the January run", neededBy: daysAhead(14), lines: [
      { itemId: c.resin.id, quantity: 100, estimatedUnitPrice: 1.2, estimatedCurrency: "USD" },
      { itemId: c.ink.id, quantity: 20 },
    ] };
    const { requisition: r } = await createRequisition(c.prod, input);
    expect(r).toMatchObject({ requisitionNumber: "PR-00001", status: "draft", estimatedTotals: [{ currency: "USD", amount: "120" }], linesWithoutEstimate: 1 });
    expect(r.lines.map((l) => [l.uom, l.remainingQuantity])).toEqual([["kg", "100"], ["l", "20"]]);
    expect((await createRequisition(c.prod, input)).replayed).toBe(true);
    await expect(createRequisition(c.prod, { ...input, clientRequestId: randomUUID(), neededBy: daysAgo(1) })).rejects.toThrow(/in the past/);

    await updateRequisition(c.prod, r.id, { purpose: "Resin and ink for the January run" });
    await expect(updateRequisition(c.ops, r.id, { purpose: "hijack" })).rejects.toBeInstanceOf(ForbiddenError);
    await submitRequisition(c.prod, r.id);
    await expect(updateRequisition(c.prod, r.id, { purpose: "too late" })).rejects.toBeInstanceOf(ConflictError);
    await withdrawRequisition(c.prod, r.id);
    await submitRequisition(c.prod, r.id);

    // The requester can't decide; the database refuses it too.
    const opsAsRequester = await createRequisition(c.ops, { clientRequestId: randomUUID(), branchId: c.org.branchId, purpose: "Own request", lines: [{ itemId: c.ink.id, quantity: 1 }] });
    await submitRequisition(c.ops, opsAsRequester.requisition.id);
    await expect(decideRequisition(c.ops, opsAsRequester.requisition.id, { decision: "approve" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(prisma.purchaseRequisition.update({ where: { id: opsAsRequester.requisition.id }, data: { status: "approved", decidedById: c.ops.userId, decidedAt: new Date() } })).rejects.toThrow(/own requisition/);
    await expect(decideRequisition(c.prod, r.id, { decision: "approve" })).rejects.toBeInstanceOf(ForbiddenError); // no capability
    await expect(decideRequisition(c.ops, r.id, { decision: "reject" })).rejects.toThrow(/reason/);
    await expect(convertRequisition(c.owner, r.id, { clientRequestId: randomUUID(), supplierId: c.supplier.id, currency: "USD", lines: [{ requisitionLineId: r.lines[0]!.id, quantity: 1, unitPrice: 1 }] })).rejects.toThrow(/approved/);
    const approved = await decideRequisition(c.ops, r.id, { decision: "approve" });
    expect(approved).toMatchObject({ status: "approved", orderState: "not_ordered" });

    // Order 60 kg of resin now; the rest later or elsewhere.
    const conv = { clientRequestId: randomUUID(), supplierId: c.supplier.id, currency: "USD", lines: [{ requisitionLineId: r.lines[0]!.id, quantity: 60, unitPrice: 1.15 }] };
    const { purchaseOrder: po } = await convertRequisition(c.owner, r.id, conv);
    expect(po).toMatchObject({ status: "draft", currency: "USD" });
    expect((po as any).lines[0]).toMatchObject({ quantity: "60", unitPrice: "1.15", uom: "kg" });
    expect((await convertRequisition(c.owner, r.id, conv)).replayed).toBe(true);
    let now = await getRequisition(c.owner, r.id);
    expect(now.lines[0]).toMatchObject({ orderedQuantity: "60", remainingQuantity: "40" });
    expect(now.orderState).toBe("partly_ordered");
    await expect(convertRequisition(c.owner, r.id, { ...conv, clientRequestId: randomUUID(), lines: [{ requisitionLineId: r.lines[0]!.id, quantity: 41, unitPrice: 1 }] })).rejects.toThrow(/only 40 kg is left/);
    // The database holds the line even if the service were bypassed.
    const poLine = await prisma.purchaseOrderLine.findFirst({ where: { poId: po.id } });
    await expect(prisma.purchaseRequisitionConversion.create({ data: { orgId: c.org.organizationId, requisitionLineId: r.lines[0]!.id, purchaseOrderId: po.id, purchaseOrderLineId: poLine!.id, quantity: 1, clientRequestId: randomUUID() } })).rejects.toThrow();

    // Cancelling the PO frees the quantity again.
    await cancelPurchaseOrder(c.owner, po.id, { reason: "supplier out of stock" });
    now = await getRequisition(c.owner, r.id);
    expect(now.lines[0]).toMatchObject({ orderedQuantity: "0", remainingQuantity: "100" });
    await convertRequisition(c.owner, r.id, { clientRequestId: randomUUID(), supplierId: c.supplier.id, currency: "USD", lines: [{ requisitionLineId: r.lines[0]!.id, quantity: 100, unitPrice: 1.1 }, { requisitionLineId: r.lines[1]!.id, quantity: 20, unitPrice: 4 }] });
    expect((await getRequisition(c.owner, r.id)).orderState).toBe("ordered");

    expect((await listRequisitions(c.ops, { status: "submitted" })).rows.map((x) => x.requisitionNumber)).toEqual(["PR-00002"]);
    await cancelRequisition(c.ops, opsAsRequester.requisition.id, { reason: "no longer needed" });
    await expect(prisma.purchaseRequisition.delete({ where: { id: r.id } })).rejects.toThrow(/permission denied|not permitted/);
  });
});

describe("supplier management", () => {
  it("records reviews, blocks new orders from a blocked supplier, and scores performance from real documents", async () => {
    const c = await setup("sm");
    const wh = await createWarehouse(c.owner, { branchId: c.org.branchId, name: "WH sm" });
    // Before anything happens, the scorecard has no data rather than zeros.
    let card = await getSupplierScorecard(c.owner, c.supplier.id);
    expect(card.onTime.rate).toBeNull();
    expect(card.acceptance.rate).toBeNull();
    expect(card.leadTime.averageDays).toBeNull();
    expect(card.spend).toEqual([]);

    // Two dated orders: one received on time, one late (received after its date).
    const mk = async (date: string) => confirmPurchaseOrder(c.owner, ((await createPurchaseOrder(c.owner, { branchId: c.org.branchId, supplierId: c.supplier.id, currency: "USD", requestedDeliveryDate: date, lines: [{ itemId: c.resin.id, quantity: 10, uom: "kg", unitPrice: 2 }] })) as any).id) as Promise<any>;
    const onTime = await mk(daysAhead(5));
    const late = await mk(daysAgo(1)); // dated yesterday, received today
    for (const [po, acc, rej] of [[onTime, 10, 0], [late, 8, 2]] as const) {
      await receiveGoodsForPurchaseOrder(c.owner, po.id, { clientRequestId: randomUUID(), lines: [{ poLineId: po.lines[0].id, warehouseId: wh.id, receivedQty: acc + rej, acceptedQty: acc, rejectedQty: rej, ...(rej ? { rejectReason: "damaged" } : {}) }] });
    }
    const { bill } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), purchaseOrderId: onTime.id, supplierReference: "S-1", invoiceDate: daysAgo(0), dueDate: daysAhead(30), lines: [{ purchaseOrderLineId: onTime.lines[0].id, quantity: 10, unitPrice: 2.1 }] });
    await postBill(c.owner, bill.id);

    card = await getSupplierScorecard(c.owner, c.supplier.id);
    expect(card.orders.placed).toBe(2);
    expect(card.onTime).toMatchObject({ rate: 50, onTime: 1, basis: 2 });
    expect(card.acceptance).toMatchObject({ rate: 90, received: "20", accepted: "18" });
    expect(card.leadTime.basis).toBe(2);
    expect(card.leadTime.averageDays).not.toBeNull();
    expect(card.spend).toEqual([{ currency: "USD", billed: "21", bills: 1, debitNotes: "0", debitNoteCount: 0, net: "21" }]);
    expect(card.prices[0]).toMatchObject({ currency: "USD", lastPrice: "2.1", lowest: "2.1", highest: "2.1", bills: 1 });

    // Standing changes only through a review.
    await expect(prisma.supplier.update({ where: { id: c.supplier.id }, data: { qualificationStatus: "approved" } })).rejects.toThrow(/only by recording a review/);
    await expect(recordSupplierReview(c.prod, c.supplier.id, { clientRequestId: randomUUID(), qualificationStatus: "approved", notes: "fine" })).rejects.toBeInstanceOf(ForbiddenError);
    await recordSupplierReview(c.ops, c.supplier.id, { clientRequestId: randomUUID(), reviewDate: daysAgo(30), qualificationStatus: "approved", riskLevel: "low", qualityScore: 4, notes: "Annual review: good quality" });
    const { result } = await recordSupplierReview(c.ops, c.supplier.id, { clientRequestId: randomUUID(), qualificationStatus: "blocked", riskLevel: "high", deliveryScore: 1, notes: "Repeated late deliveries and rejects" });
    expect(result.supplier).toMatchObject({ qualificationStatus: "blocked", riskLevel: "high" });
    // A back-dated review is history, not the current standing.
    await recordSupplierReview(c.ops, c.supplier.id, { clientRequestId: randomUUID(), reviewDate: daysAgo(60), qualificationStatus: "approved", notes: "Onboarding check" });
    expect((await listSupplierReviews(c.owner, c.supplier.id)).supplier.qualificationStatus).toBe("blocked");

    // Blocked: no new PO, no confirmation, no standalone bill; a bill against an earlier PO still goes through.
    await expect(createPurchaseOrder(c.owner, { branchId: c.org.branchId, supplierId: c.supplier.id, currency: "USD", lines: [{ itemId: c.resin.id, quantity: 1, uom: "kg", unitPrice: 1 }] })).rejects.toThrow(/blocked/);
    await expect(prisma.purchaseOrder.create({ data: { orgId: c.org.organizationId, branchId: c.org.branchId, poNumber: "PO-99999", supplierId: c.supplier.id, currency: "USD" } })).rejects.toThrow(/blocked/);
    await expect(createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: "S-2", lines: [{ description: "Courier", quantity: 1, unitPrice: 10 }] })).rejects.toThrow(/blocked/);
    const lateBill = await createBillDraft(c.owner, { clientRequestId: randomUUID(), purchaseOrderId: late.id, supplierReference: "S-3", lines: [{ purchaseOrderLineId: late.lines[0].id, quantity: 8 }] });
    expect(lateBill.bill.status).toBe("draft");
  });
});
