// Credit notes and the approvals gate -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createTaxRate } from "../../tax/tax-rate-service";
import { createInvoiceDraft, getInvoice, issueInvoice, voidInvoice } from "../invoice-service";
import { createCreditNoteDraft, getCreditableLines, issueCreditNote, listCreditNotes, updateCreditNoteDraft, voidCreditNote } from "../credit-note-service";
import { getArAging, getCustomerAccount } from "../ar-service";
import { cancelApprovalRequest, decideApproval, listApprovals, requestApproval, setApprovalPolicy } from "../../approvals/approval-service";
import { listMyNotifications, markNotificationsRead } from "../../approvals/notification-service";
import { daysAhead, pay, shippedOrder, world, type World } from "./ar-fixtures";
import { prisma } from "../../../shared/db";
import { ApprovalRequiredError, ConflictError, ForbiddenError, ValidationError } from "../../../shared/errors";

/** An issued invoice for 10 units @ 20.00 with 15% VAT: 230.00. */
async function vatInvoice(w: World) {
  await createTaxRate(w.owner, { code: "VAT15", name: "VAT 15%", ratePercent: 15, isDefault: true });
  const order = await shippedOrder(w, 10, 20, 10);
  const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
  return (await issueInvoice(w.owner, invoice.id, { dueDate: daysAhead(30) })) as any;
}

const cn = (w: World, invoiceId: string, lines: { invoiceLineId: string; quantity: number; unitPrice?: number }[], reason = "goods returned damaged") =>
  createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId, reason, lines });

describe("credit notes", () => {
  it("credits quantities and prices with the invoice's own tax, reduces what is owed, and can leave the customer in credit", async () => {
    const w = await world("cn-flow");
    const inv = await vatInvoice(w);
    const lineId = inv.lines[0].id;
    expect(inv.total).toBe("230");

    // Quantity credit: 2 units back -> 40 + 6 tax = 46.
    const q = await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 2 }]);
    expect(q.creditNote).toMatchObject({ status: "draft", creditNoteNumber: null, total: "46" });
    expect(q.creditNote.lines[0]).toMatchObject({ unitPrice: "20", grossAmount: "40", taxCode: "VAT15", taxAmount: "6", lineTotal: "46" });
    // A draft doesn't reduce what is owed yet...
    expect((await getInvoice(w.owner, inv.id)).outstanding).toBe("230");
    const issued = await issueCreditNote(w.owner, q.creditNote.id);
    expect(issued).toMatchObject({ status: "issued", creditNoteNumber: "CN-000001" });
    // ...an issued one does.
    expect(await getInvoice(w.owner, inv.id)).toMatchObject({ credited: "46", outstanding: "184", paymentState: "unpaid" });

    // Price correction: all 10 units were over-charged by 1.50 -> 15 + 2.25 tax = 17.25.
    const p = await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 10, unitPrice: 1.5 }], "agreed price correction");
    expect(p.creditNote.total).toBe("17.25");
    await issueCreditNote(w.owner, p.creditNote.id);
    expect((await getInvoice(w.owner, inv.id)).outstanding).toBe("166.75");

    // Payments are capped at what is owed after credits; paying it all settles the invoice.
    await expect(pay(w, 166.76, { allocations: [{ invoiceId: inv.id, amount: 166.76 }] })).rejects.toBeInstanceOf(ConflictError);
    await pay(w, 166.75, { allocations: [{ invoiceId: inv.id, amount: 166.75 }] });
    expect(await getInvoice(w.owner, inv.id)).toMatchObject({ paymentState: "paid", outstanding: "0", creditBalance: "0" });

    // Crediting a paid invoice puts the customer in credit (owed to them), shown in AR beside the buckets.
    const late = await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 1 }], "late return after payment");
    await issueCreditNote(w.owner, late.creditNote.id);
    expect(await getInvoice(w.owner, inv.id)).toMatchObject({ outstanding: "0", creditBalance: "23" });
    const aging: any = await getArAging(w.owner);
    expect(aging.rows[0]).toMatchObject({ outstanding: "0", unapplied: "23", netBalance: "-23" });
    const account: any = await getCustomerAccount(w.owner, w.customer.id);
    expect(account.balances[0]).toMatchObject({ outstanding: "0", unapplied: "23", netBalance: "-23" });

    // The invoice can't be voided while it has credit notes (service and DB).
    await expect(voidInvoice(w.owner, inv.id, { reason: "trying to void" })).rejects.toBeInstanceOf(ConflictError);
    expect((await listCreditNotes(w.owner, { invoiceId: inv.id })).total).toBe(3);
  });

  it("never credits more than a line was invoiced for, counting drafts, and refuses bad credits", async () => {
    const w = await world("cn-bounds");
    const inv = await vatInvoice(w);
    const lineId = inv.lines[0].id;
    await expect(cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 11 }])).rejects.toThrow(/more than the invoiced/);
    await expect(cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 1, unitPrice: 25 }])).rejects.toThrow(/above the invoiced/);
    await expect(cn(w, inv.id, [{ invoiceLineId: randomUUID(), quantity: 1 }])).rejects.toThrow(/does not belong/);
    await expect(createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: inv.id, reason: "no", lines: [{ invoiceLineId: lineId, quantity: 1 }] })).rejects.toBeInstanceOf(ValidationError);

    const a = await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 6 }]); // 138 of 230 claimed by a draft
    await expect(cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 5 }])).rejects.toThrow(/only 92 USD/);
    expect((await getCreditableLines(w.owner, inv.id)).lines[0]).toMatchObject({ creditedTotal: "138", remainingCreditable: "92" });
    // Shrinking the draft frees the rest; voiding it frees everything.
    await updateCreditNoteDraft(w.owner, a.creditNote.id, { lines: [{ invoiceLineId: lineId, quantity: 2 }] });
    await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 8 }]);
    await voidCreditNote(w.owner, a.creditNote.id, { reason: "raised in error" });
    expect((await getCreditableLines(w.owner, inv.id)).lines[0].remainingCreditable).toBe("46");

    // Drafts and void invoices can't be credited.
    const order2 = await shippedOrder(w, 1, 5, 1);
    const draftInv = (await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order2.id })).invoice;
    await expect(cn(w, draftInv.id, [{ invoiceLineId: draftInv.lines[0].id, quantity: 1 }])).rejects.toThrow(/Only an issued invoice/);

    // The database refuses a tampered credit line (wrong tax for the invoice line).
    const d = await cn(w, inv.id, [{ invoiceLineId: lineId, quantity: 1 }]);
    await prisma.creditNoteLine.deleteMany({ where: { creditNoteId: d.creditNote.id } });
    await expect(
      prisma.creditNoteLine.create({
        data: {
          orgId: w.org.organizationId, creditNoteId: d.creditNote.id, lineNo: 1, invoiceLineId: lineId, description: "x", quantity: 1, uom: "ea",
          unitPrice: 20, grossAmount: 20, discountPercent: 0, discountAmount: 0, netAmount: 20, taxCode: null, taxPercent: 0, taxAmount: 0, lineTotal: 20, currency: "USD",
        },
      }),
    ).rejects.toThrow(/own discount and tax/);
  });

  it("is immutable once issued, idempotent, and Owner/Finance commit what Operations drafts", async () => {
    const w = await world("cn-caps");
    const inv = await vatInvoice(w);
    const lineId = inv.lines[0].id;
    const b = [w.org.branchId];
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "cn-ops", b);
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "cn-fin", b);
    const prod = await sessionWithRole(w.owner, w.org.organizationId, "PRODUCTION_MANAGER", "cn-prod", b);

    const key = randomUUID();
    const body = { clientRequestId: key, invoiceId: inv.id, reason: "short shipment", lines: [{ invoiceLineId: lineId, quantity: 1 }] };
    const draft = await createCreditNoteDraft(ops, body);
    expect((await createCreditNoteDraft(ops, body)).replayed).toBe(true);
    await expect(issueCreditNote(ops, draft.creditNote.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createCreditNoteDraft(prod, { ...body, clientRequestId: randomUUID() })).rejects.toBeInstanceOf(ForbiddenError);
    const issued = await issueCreditNote(fin, draft.creditNote.id);
    await expect(updateCreditNoteDraft(fin, issued.id, { reason: "changing it later" })).rejects.toBeInstanceOf(ConflictError);
    await expect(prisma.creditNote.update({ where: { id: issued.id }, data: { reason: "edited directly" } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.creditNote.delete({ where: { id: issued.id } })).rejects.toThrow();
    const voided = await voidCreditNote(fin, issued.id, { reason: "credited the wrong line" });
    expect(voided).toMatchObject({ status: "void", creditNoteNumber: "CN-000001" });
    expect((await getInvoice(fin, inv.id)).outstanding).toBe("230"); // a void credit no longer counts
  });
});

describe("approvals", () => {
  it("gates credit-note issue by amount, notifies deciders, forbids self-approval, and re-gates on change", async () => {
    const w = await world("ap-cn");
    const inv = await vatInvoice(w);
    const lineId = inv.lines[0].id;
    const b = [w.org.branchId];
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "ap-fin", b);
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "ap-ops", b);

    await expect(setApprovalPolicy(fin, "credit_note", { isActive: true })).rejects.toBeInstanceOf(ForbiddenError); // Owner only
    await setApprovalPolicy(w.owner, "credit_note", { isActive: true, minAmount: 100, currency: "USD" });

    // Below the threshold: no approval needed.
    const small = await createCreditNoteDraft(fin, { clientRequestId: randomUUID(), invoiceId: inv.id, reason: "small credit", lines: [{ invoiceLineId: lineId, quantity: 1 }] });
    await expect(requestApproval(fin, { entityType: "credit_note", entityId: small.creditNote.id })).rejects.toThrow(/No approval is required/);
    await issueCreditNote(fin, small.creditNote.id);

    // At/above it: blocked until approved by someone else.
    const big = await createCreditNoteDraft(fin, { clientRequestId: randomUUID(), invoiceId: inv.id, reason: "big credit", lines: [{ invoiceLineId: lineId, quantity: 5 }] }); // 115
    await expect(issueCreditNote(fin, big.creditNote.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    const req = await requestApproval(fin, { entityType: "credit_note", entityId: big.creditNote.id });
    expect(req).toMatchObject({ status: "pending", amount: "115", currency: "USD" });
    expect((await requestApproval(fin, { entityType: "credit_note", entityId: big.creditNote.id })).id).toBe(req.id); // idempotent

    // Deciders in the branch were notified; the requester was not.
    const opsInbox = await listMyNotifications(ops);
    expect(opsInbox.unread).toBe(1);
    expect(opsInbox.rows[0]).toMatchObject({ type: "approval_requested", link: "/approvals" });
    expect((await listMyNotifications(fin)).unread).toBe(0);

    await expect(decideApproval(fin, req.id, { decision: "approve" })).rejects.toThrow(/your own/);
    await expect(decideApproval(ops, req.id, { decision: "reject" })).rejects.toBeInstanceOf(ValidationError); // rejection needs a reason
    // The DB also refuses self-approval even if a service were wrong.
    await expect(prisma.approvalRequest.update({ where: { id: req.id }, data: { status: "approved", decidedById: req.requestedById, decidedAt: new Date() } })).rejects.toThrow(/not_self_approved/);

    // Editing after approval invalidates it.
    await decideApproval(ops, req.id, { decision: "approve" });
    await updateCreditNoteDraft(fin, big.creditNote.id, { lines: [{ invoiceLineId: lineId, quantity: 6 }] }); // 138 now
    await expect(issueCreditNote(fin, big.creditNote.id)).rejects.toThrow(/changed after it was approved/);
    const again = await requestApproval(fin, { entityType: "credit_note", entityId: big.creditNote.id });
    await decideApproval(w.owner, again.id, { decision: "approve", note: "ok at 138" });
    expect((await issueCreditNote(fin, big.creditNote.id)).status).toBe("issued");

    const finInbox = await listMyNotifications(fin);
    expect(finInbox.rows.filter((n) => n.type === "approval_decided")).toHaveLength(2);
    expect((await markNotificationsRead(fin, { all: true })).marked).toBe(finInbox.unread);
    expect((await listMyNotifications(fin)).unread).toBe(0);
    // Requesters see only their own requests; deciders see all in their branches.
    expect((await listApprovals(fin)).every((r) => r.requestedById === fin.userId)).toBe(true);
    expect((await listApprovals(ops, { status: "approved" })).length).toBe(2);
  });

  it("gates purchase-order confirmation; a different currency always needs approval; requests can be cancelled", async () => {
    const w = await world("ap-po");
    const { createSupplier } = await import("../../suppliers/supplier-service");
    const { createPurchaseOrder, confirmPurchaseOrder } = await import("../../purchasing/purchase-order-service");
    const supplier: any = await createSupplier(w.owner, { name: "Resin Co" });
    await setApprovalPolicy(w.owner, "purchase_order", { isActive: true, minAmount: 1000, currency: "USD" });
    const po = async (currency: string, qty: number) =>
      createPurchaseOrder(w.owner, { branchId: w.org.branchId, supplierId: supplier.id, currency, lines: [{ itemId: w.materialId, quantity: qty, uom: "kg", unitPrice: 10 }] });

    const cheap: any = await po("USD", 10); // 100 USD, under the threshold
    expect((await confirmPurchaseOrder(w.owner, cheap.id)).status).toBe("confirmed");
    const zar: any = await po("ZAR", 1); // tiny, but a threshold in USD can't waive a ZAR order
    await expect(confirmPurchaseOrder(w.owner, zar.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    const req = await requestApproval(w.owner, { entityType: "purchase_order", entityId: zar.id });
    expect((await cancelApprovalRequest(w.owner, req.id)).status).toBe("cancelled");
    await setApprovalPolicy(w.owner, "purchase_order", { isActive: false });
    expect((await confirmPurchaseOrder(w.owner, zar.id)).status).toBe("confirmed"); // policy off: no gate
  });
});
