// Customer credit: applying an invoice's credit balance to another invoice, and refunds.
// Real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuedInvoice, pay, shippedOrder, world, type World } from "./ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { getInvoice, voidInvoice } from "../invoice-service";
import { allocatePayment, getPayment, voidPayment } from "../payment-service";
import { createCreditNoteDraft, issueCreditNote } from "../credit-note-service";
import { getArAging, getCustomerAccount } from "../ar-service";
import {
  applyCredit, createRefundDraft, getRefund, listCreditApplications, listRefunds, recordRefund, reverseCreditApplication, voidRefund,
} from "../customer-credit-service";
import { decideApproval, requestApproval, setApprovalPolicy } from "../../approvals/approval-service";
import { prisma } from "../../../shared/db";
import { ApprovalRequiredError, ConflictError, ForbiddenError, ValidationError } from "../../../shared/errors";

/** Invoice A (10 x 20 = 200) fully paid, then 3 units credited: the customer is 60 in credit on A. B owes 100. */
async function creditSetup(label: string) {
  const w = await world(label);
  const a = await issuedInvoice(w, await shippedOrder(w, 10, 20, 10));
  const b = await issuedInvoice(w, await shippedOrder(w, 5, 20, 5));
  await pay(w, 200, { allocations: [{ invoiceId: a.id, amount: 200 }] });
  const { creditNote } = await createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: a.id, reason: "three units faulty", lines: [{ invoiceLineId: a.lines[0].id, quantity: 3 }] });
  await issueCreditNote(w.owner, creditNote.id);
  return { w, a, b };
}
const apply = (w: World, from: string, to: string, amount: number, key = randomUUID()) =>
  applyCredit(w.owner, { clientRequestId: key, sourceInvoiceId: from, targetInvoiceId: to, amount });

describe("applying a customer's credit to another invoice", () => {
  it("moves credit from an invoice in credit onto an open one, bounded on both sides, reversible", async () => {
    const { w, a, b } = await creditSetup("cc-apply");
    expect(await getInvoice(w.owner, a.id)).toMatchObject({ creditBalance: "60", outstanding: "0" });

    await expect(apply(w, a.id, b.id, 61)).rejects.toThrow(/only 60 USD of credit/);
    await expect(apply(w, b.id, a.id, 1)).rejects.toThrow(/only 0 USD of credit/); // B isn't in credit
    await expect(apply(w, a.id, a.id, 1)).rejects.toBeInstanceOf(ValidationError);

    const key = randomUUID();
    const { application } = await apply(w, a.id, b.id, 40, key);
    expect(application).toMatchObject({ amount: "40", status: "active", sourceInvoice: { id: a.id }, targetInvoice: { id: b.id } });
    expect((await apply(w, a.id, b.id, 40, key)).replayed).toBe(true);
    await expect(apply(w, a.id, b.id, 41, key)).rejects.toThrow(/already used/);

    expect(await getInvoice(w.owner, a.id)).toMatchObject({ creditBalance: "20", creditAppliedOut: "40" });
    expect(await getInvoice(w.owner, b.id)).toMatchObject({ outstanding: "60", creditAppliedIn: "40", paymentState: "partially_paid" });
    const account: any = await getCustomerAccount(w.owner, w.customer.id);
    expect(account.balances[0]).toMatchObject({ outstanding: "60", unapplied: "20", netBalance: "40" });
    expect(account.balances[0].invoicesInCredit).toEqual([expect.objectContaining({ id: a.id, creditBalance: "20" })]);

    // The database bounds it too, whatever the service did.
    await expect(
      prisma.creditApplication.create({
        data: { orgId: w.org.organizationId, branchId: w.org.branchId, customerId: w.customer.id, currency: "USD", sourceInvoiceId: a.id, targetInvoiceId: b.id, amount: 21, appliedOn: new Date(), clientRequestId: randomUUID() },
      }),
    ).rejects.toThrow(/exceeds the source invoice's credit balance/);

    // Neither invoice can be voided while the credit link exists.
    await expect(voidInvoice(w.owner, b.id, { reason: "trying to void it" })).rejects.toBeInstanceOf(ConflictError);

    // Reversal restores both sides; it's final and the record stays.
    await expect(reverseCreditApplication(w.owner, application.id, { reason: "no" })).rejects.toBeInstanceOf(ValidationError);
    const rev = await reverseCreditApplication(w.owner, application.id, { reason: "applied to the wrong invoice" });
    expect(rev.status).toBe("reversed");
    expect(await getInvoice(w.owner, b.id)).toMatchObject({ outstanding: "100", creditAppliedIn: "0" });
    await expect(prisma.creditApplication.update({ where: { id: application.id }, data: { amount: 1 } })).rejects.toThrow(/only be reversed|permission denied/);
    await expect(prisma.creditApplication.delete({ where: { id: application.id } })).rejects.toThrow();
    expect(await listCreditApplications(w.owner, { invoiceId: b.id })).toHaveLength(1);
  });

  it("is Owner/Finance only, branch- and organization-scoped", async () => {
    const { w, a, b } = await creditSetup("cc-caps");
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "cc-ops", [w.org.branchId]);
    await expect(applyCredit(ops, { clientRequestId: randomUUID(), sourceInvoiceId: a.id, targetInvoiceId: b.id, amount: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    const other = await world("cc-other");
    await expect(apply(other, a.id, b.id, 1)).rejects.toThrow(/not found/i);
  });
});

describe("customer refunds", () => {
  it("refunds unallocated cash: draft holds nothing, recording numbers it and uses the cash up", async () => {
    const w = await world("rf-cash");
    const inv = await issuedInvoice(w, await shippedOrder(w, 5, 20, 5)); // 100
    const { payment } = await pay(w, 130, { allocations: [{ invoiceId: inv.id, amount: 100 }] }); // 30 over
    await expect(createRefundDraft(w.owner, { clientRequestId: randomUUID(), paymentId: payment.id, amount: 31, method: "bank_transfer" })).rejects.toThrow(/only 30 USD/);

    const key = randomUUID();
    const { refund } = await createRefundDraft(w.owner, { clientRequestId: key, paymentId: payment.id, amount: 25, method: "bank_transfer", reference: "EFT 991" });
    expect(refund).toMatchObject({ status: "draft", refundNumber: null, amount: "25", source: { type: "payment", id: payment.id } });
    expect((await createRefundDraft(w.owner, { clientRequestId: key, paymentId: payment.id, amount: 25, method: "bank_transfer" })).replayed).toBe(true);
    expect((await getPayment(w.owner, payment.id)).unallocated).toBe("30"); // a draft holds nothing

    const recorded = await recordRefund(w.owner, refund.id);
    expect(recorded).toMatchObject({ status: "recorded", refundNumber: "RF-000001" });
    expect(await getPayment(w.owner, payment.id)).toMatchObject({ refunded: "25", unallocated: "5" });
    expect(((await getArAging(w.owner)) as any).rows[0]).toMatchObject({ unapplied: "5" });

    // The refunded cash can't also be allocated, and the payment can't be voided under it.
    const inv2 = await issuedInvoice(w, await shippedOrder(w, 1, 20, 1));
    await expect(allocatePayment(w.owner, payment.id, { clientRequestId: randomUUID(), invoiceId: inv2.id, amount: 6 })).rejects.toThrow(/only 5/);
    await expect(voidPayment(w.owner, payment.id, { reason: "cheque bounced" })).rejects.toThrow(/refunds paid out/);
    await expect(prisma.customerPayment.update({ where: { id: payment.id }, data: { status: "void", voidedAt: new Date(), voidReason: "direct" } })).rejects.toThrow(/refunds paid out/);

    // Recorded is final except voiding; voiding frees the cash again.
    await expect(prisma.customerRefund.update({ where: { id: refund.id }, data: { amount: 1 } })).rejects.toThrow(/only be voided/);
    await voidRefund(w.owner, refund.id, { reason: "transfer bounced back" });
    expect((await getPayment(w.owner, payment.id)).unallocated).toBe("30");
    expect((await getRefund(w.owner, refund.id)).refundNumber).toBe("RF-000001"); // numbers are never reused
    expect((await listRefunds(w.owner, { status: "void" })).total).toBe(1);
  });

  it("refunds an invoice's credit balance, never twice over, and can be gated by approval", async () => {
    const { w, a } = await creditSetup("rf-inv"); // 60 in credit on A
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "rf-fin", [w.org.branchId]);
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "rf-ops", [w.org.branchId]);
    await expect(createRefundDraft(ops, { clientRequestId: randomUUID(), invoiceId: a.id, amount: 1, method: "cash" })).rejects.toBeInstanceOf(ForbiddenError);

    const r1 = await createRefundDraft(fin, { clientRequestId: randomUUID(), invoiceId: a.id, amount: 40, method: "cash" });
    const r2 = await createRefundDraft(fin, { clientRequestId: randomUUID(), invoiceId: a.id, amount: 40, method: "cash" }); // both fit alone
    await recordRefund(fin, r1.refund.id);
    await expect(recordRefund(fin, r2.refund.id)).rejects.toThrow(/Only 20 USD is available/);
    // ...and the database refuses it even if the service were bypassed.
    await expect(prisma.customerRefund.update({ where: { id: r2.refund.id }, data: { status: "recorded", refundNumber: "RF-999999", refundedOn: new Date(), recordedAt: new Date() } })).rejects.toThrow(/exceeds what is available/);
    expect(await getInvoice(fin, a.id)).toMatchObject({ creditBalance: "20", refunded: "40" });

    // Approval gate: refunds of 10 USD or more need a second person.
    await setApprovalPolicy(w.owner, "customer_refund", { isActive: true, minAmount: 10, currency: "USD" });
    const r3 = await createRefundDraft(fin, { clientRequestId: randomUUID(), invoiceId: a.id, amount: 15, method: "cash" });
    await expect(recordRefund(fin, r3.refund.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    const req = await requestApproval(fin, { entityType: "customer_refund", entityId: r3.refund.id });
    expect(req).toMatchObject({ amount: "15", currency: "USD" });
    await decideApproval(ops, req.id, { decision: "approve" });
    expect((await recordRefund(fin, r3.refund.id)).status).toBe("recorded");
    expect(await getInvoice(fin, a.id)).toMatchObject({ creditBalance: "5" });
  });
});
