// Invoicing and Accounts Receivable -- real PostgreSQL, run as the least-privilege
// mops_runtime role (docs/TESTING.md), so the triggers and grants in migration
// 20261209110000_invoicing_and_receivables are exercised for real. Fresh random
// organisation per scenario; no cleanup (audit rows make orgs undeletable by design).
//
// Covers:
//  - billing only what was shipped (dispatched - invoiced), drafts counting, no over-billing
//  - frozen, currency-rounded line totals
//  - draft -> issued -> void, gap-free numbering at issue, immutability (service AND database)
//  - payments: partial/full settlement, allocation limits on both sides, currency/customer/branch
//    rules, unapplied cash, later allocation, void releasing allocations
//  - AR aging as of a date, per currency, unapplied cash beside the buckets
//  - capability matrix, tenant and branch isolation, idempotency, concurrency
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession, type TestOrg } from "../../iam/__tests__/test-helpers";
import { createBranch } from "../../iam/branch-service";
import { createCustomer } from "../../customers/customer-service";
import { createJob, transitionJob } from "../../production/job-service";
import { recordOutput } from "../../production/output-service";
import { productWithActiveBom, sessionWithRole } from "../../production/__tests__/production-helpers";
import { createWarehouse } from "../../inventory/warehouse-service";
import { receiveStock } from "../../inventory/stock-service";
import { issueMaterialToJob } from "../../inventory/material-issue-service";
import { receiveFinishedGoods } from "../../inventory/finished-goods-service";
import { createDispatch } from "../../inventory/dispatch-service";
import { cancelSalesOrder, confirmSalesOrder, createSalesOrder } from "../../sales/sales-order-service";
import { createInvoiceDraft, getInvoice, getInvoiceableLines, issueInvoice, listInvoices, updateInvoiceDraft, voidInvoice } from "../invoice-service";
import { allocatePayment, getPayment, listPayments, recordPayment, voidPayment } from "../payment-service";
import { getArAging, getCustomerAccount } from "../ar-service";
import { isoDate, todayUtc } from "../ar-math";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../../shared/errors";
import type { AuthenticatedSession } from "../../iam/session-service";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));
const daysAhead = (n: number) => isoDate(new Date(todayUtc().getTime() + n * 86_400_000));

interface World {
  org: TestOrg;
  owner: AuthenticatedSession;
  customer: { id: string; name: string };
  warehouse: { id: string };
  productId: string;
  materialId: string;
}

async function world(label: string, branchId?: string): Promise<World> {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const customer = (await createCustomer(owner, { name: `Customer ${label}` })) as any;
  const warehouse = await createWarehouse(owner, { branchId: branchId ?? org.branchId, name: `WH ${label}` });
  const { product, materialItems } = await productWithActiveBom(owner, [{ uom: "kg", standardCost: 5, standardCostCurrency: "USD", bomQty: 1 }]);
  const materialId = materialItems[0]!.id;
  await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: warehouse.id, itemId: materialId, quantity: 10_000, unitCost: 5, currency: "USD" });
  return { org, owner, customer, warehouse, productId: product.id, materialId };
}

/** Produce `qty` good units into an active finished-goods batch, ready to dispatch. */
async function stock(w: World, qty: number) {
  const j = (await createJob(w.owner, { branchId: w.org.branchId, productItemId: w.productId, plannedQty: qty })) as any;
  await transitionJob(w.owner, j.id, { status: "released" });
  await issueMaterialToJob(w.owner, j.id, { clientRequestId: randomUUID(), materialItemId: w.materialId, warehouseId: w.warehouse.id, quantity: qty });
  await recordOutput(w.owner, j.id, { clientRequestId: randomUUID(), goodQty: qty });
  await receiveFinishedGoods(w.owner, j.id, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, quantity: qty });
}

async function confirmedOrder(w: World, lines: { qty: number; price: number }[], currency = "USD") {
  const draft: any = await createSalesOrder(w.owner, {
    branchId: w.org.branchId,
    customerId: w.customer.id,
    currency,
    lines: lines.map((l) => ({ itemId: w.productId, quantity: l.qty, unitPrice: l.price })),
  });
  return (await confirmSalesOrder(w.owner, draft.id)) as any;
}

async function ship(w: World, order: any, perLine: number[]) {
  await createDispatch(w.owner, order.id, {
    clientRequestId: randomUUID(),
    warehouseId: w.warehouse.id,
    lines: perLine.map((q, i) => ({ salesOrderLineId: order.lines[i].id, quantity: q })).filter((l) => l.quantity > 0),
  });
}

/** An order of `qty` @ `price`, `shipped` of it dispatched. */
async function shippedOrder(w: World, qty: number, price: number, shipped: number, currency = "USD") {
  await stock(w, shipped);
  const order = await confirmedOrder(w, [{ qty, price }], currency);
  await ship(w, order, [shipped]);
  return order;
}

async function issuedInvoice(w: World, order: any, opts: { issueDate?: string; dueDate?: string } = {}) {
  const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
  return (await issueInvoice(w.owner, invoice.id, { issueDate: opts.issueDate, dueDate: opts.dueDate ?? daysAhead(30) })) as any;
}

const pay = (w: World, amount: number, extra: Record<string, unknown> = {}) =>
  recordPayment(w.owner, {
    clientRequestId: randomUUID(),
    branchId: w.org.branchId,
    customerId: w.customer.id,
    currency: "USD",
    amount,
    receivedOn: isoDate(todayUtc()),
    method: "bank_transfer",
    ...extra,
  });

// ---------------------------------------------------------------------------
// Billing what was shipped
// ---------------------------------------------------------------------------

describe("invoices: billing what was shipped", () => {
  it("bills only dispatched quantity, counts drafts against it, and never over-bills", async () => {
    const w = await world("ar-bill");
    await stock(w, 6);
    const order = await confirmedOrder(w, [{ qty: 10, price: 12.3456 }]);

    // Nothing shipped yet: nothing billable.
    const before: any = await getInvoiceableLines(w.owner, order.id);
    expect(before.billable).toBe(false);
    expect(before.lines[0].billableQty).toBe("0");
    await expect(createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id })).rejects.toBeInstanceOf(ConflictError);

    await ship(w, order, [6]);
    const after: any = await getInvoiceableLines(w.owner, order.id);
    expect(after.lines[0]).toMatchObject({ orderedQty: "10", dispatchedQty: "6", invoicedQty: "0", billableQty: "6" });

    // More than shipped is refused.
    await expect(
      createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 7 }] }),
    ).rejects.toThrow(/only 6 ea is billable/);

    const { invoice, replayed } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
    expect(replayed).toBe(false);
    expect(invoice.status).toBe("draft");
    expect(invoice.invoiceNumber).toBeNull();
    expect(invoice.lines).toHaveLength(1);
    // 6 x 12.3456 = 74.0736 -> frozen at USD's 2 decimals, half-up.
    expect(invoice.lines[0]).toMatchObject({ quantity: "6", unitPrice: "12.3456", lineTotal: "74.07", lineNo: 1 });
    expect(invoice.total).toBe("74.07");
    expect(invoice.paid).toBeNull(); // a draft owes nothing yet

    // The draft holds the claim: a second draft finds nothing left.
    await expect(createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id })).rejects.toThrow(/Nothing on this order is billable/);

    // Shrinking the draft releases the rest for another invoice.
    const edited: any = await updateInvoiceDraft(w.owner, invoice.id, { lines: [{ salesOrderLineId: order.lines[0].id, quantity: 4 }], customerReference: "PO-7781" });
    expect(edited.total).toBe("49.38"); // 4 x 12.3456 = 49.3824
    expect(edited.customerReference).toBe("PO-7781");
    const second = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
    expect(second.invoice.lines[0].quantity).toBe("2");

    // Voiding a draft releases its claim too.
    await voidInvoice(w.owner, second.invoice.id, { reason: "raised by mistake" });
    expect((await getInvoiceableLines(w.owner, order.id)).lines[0].billableQty).toBe("2");
  });

  it("follows the order's own line order and skips lines with nothing billable", async () => {
    const w = await world("ar-lines");
    await stock(w, 9);
    const order = await confirmedOrder(w, [{ qty: 2, price: 1 }, { qty: 3, price: 2 }, { qty: 4, price: 3 }]);
    expect(order.lines.map((l: any) => l.quantity)).toEqual(["2", "3", "4"]); // order lines keep entry order (line_no)
    await ship(w, order, [2, 0, 4]);
    const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
    expect(invoice.lines.map((l: any) => [l.lineNo, l.quantity, l.lineTotal])).toEqual([
      [1, "2", "2"],
      [2, "4", "12"],
    ]);
    expect(invoice.total).toBe("14");
  });

  it("is idempotent on clientRequestId and refuses reuse for a different order", async () => {
    const w = await world("ar-idem");
    const order = await shippedOrder(w, 5, 10, 5);
    const other = await shippedOrder(w, 2, 10, 2);
    const key = randomUUID();
    const first = await createInvoiceDraft(w.owner, { clientRequestId: key, salesOrderId: order.id });
    const again = await createInvoiceDraft(w.owner, { clientRequestId: key, salesOrderId: order.id });
    expect(again.replayed).toBe(true);
    expect(again.invoice.id).toBe(first.invoice.id);
    await expect(createInvoiceDraft(w.owner, { clientRequestId: key, salesOrderId: other.id })).rejects.toBeInstanceOf(ConflictError);
  });

  it("refuses orders that never shipped: draft and cancelled orders", async () => {
    const w = await world("ar-status");
    const draft: any = await createSalesOrder(w.owner, { branchId: w.org.branchId, customerId: w.customer.id, currency: "USD", lines: [{ itemId: w.productId, quantity: 1, unitPrice: 1 }] });
    await expect(createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: draft.id })).rejects.toThrow(/"draft" order/);
    const confirmed = await confirmSalesOrder(w.owner, draft.id);
    await cancelSalesOrder(w.owner, confirmed.id, { reason: "customer withdrew" });
    await expect(createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: draft.id })).rejects.toThrow(/"cancelled" order/);
  });

  it("two concurrent drafts for the same shipment: exactly one wins, nothing is over-billed", async () => {
    const w = await world("ar-race");
    const order = await shippedOrder(w, 8, 5, 8);
    const results = await Promise.allSettled(
      Array.from({ length: 4 }, () => createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    for (const r of results.filter((x) => x.status === "rejected")) expect((r as PromiseRejectedResult).reason).toBeInstanceOf(ConflictError);
    const pos: any = await getInvoiceableLines(w.owner, order.id);
    expect(pos.lines[0]).toMatchObject({ invoicedQty: "8", billableQty: "0" });
  });
});

// ---------------------------------------------------------------------------
// Lifecycle and immutability
// ---------------------------------------------------------------------------

describe("invoices: issue, void, immutability", () => {
  it("issues with gap-free numbers, validates dates, and is idempotent", async () => {
    const w = await world("ar-issue");
    const o1 = await shippedOrder(w, 1, 100, 1);
    const o2 = await shippedOrder(w, 1, 50, 1);
    const d1 = (await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: o1.id })).invoice;
    const d2 = (await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: o2.id })).invoice;

    await expect(issueInvoice(w.owner, d1.id, {})).rejects.toBeInstanceOf(ValidationError); // due date is required, never defaulted
    await expect(issueInvoice(w.owner, d1.id, { issueDate: daysAhead(1), dueDate: daysAhead(30) })).rejects.toThrow(/future date/);
    await expect(issueInvoice(w.owner, d1.id, { issueDate: daysAgo(5), dueDate: daysAgo(6) })).rejects.toThrow(/before the issue date/);
    await expect(issueInvoice(w.owner, d1.id, { dueDate: "2026-02-30" })).rejects.toBeInstanceOf(ValidationError);

    const i1: any = await issueInvoice(w.owner, d1.id, { dueDate: daysAhead(30) });
    const i2: any = await issueInvoice(w.owner, d2.id, { issueDate: daysAgo(3), dueDate: daysAhead(14) });
    expect(i1).toMatchObject({ status: "issued", invoiceNumber: "INV-000001", issueDate: isoDate(todayUtc()), paymentState: "unpaid", paid: "0", outstanding: "100" });
    expect(i2.invoiceNumber).toBe("INV-000002");
    expect(i2.issueDate).toBe(daysAgo(3));
    expect((await issueInvoice(w.owner, d1.id, { dueDate: daysAhead(60) })).invoiceNumber).toBe("INV-000001"); // replay changes nothing
  });

  it("an issued invoice can't be edited -- by the service or directly in the database", async () => {
    const w = await world("ar-immut");
    const order = await shippedOrder(w, 2, 10, 2);
    const inv = await issuedInvoice(w, order);
    await expect(updateInvoiceDraft(w.owner, inv.id, { notes: "changed" })).rejects.toBeInstanceOf(ConflictError);
    // The database is the guarantee: even a direct write as the runtime role is refused.
    await expect(prisma.invoice.update({ where: { id: inv.id }, data: { dueDate: new Date("2030-01-01T00:00:00Z") } })).rejects.toThrow(/issued invoice cannot be changed/);
    await expect(prisma.invoiceLine.deleteMany({ where: { invoiceId: inv.id } })).rejects.toThrow(/cannot be changed/);
    await expect(prisma.invoice.delete({ where: { id: inv.id } })).rejects.toThrow();
    // And a line whose total isn't quantity x price (rounded) is refused even on a draft.
    const o2 = await shippedOrder(w, 1, 10, 1);
    const draft = (await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: o2.id })).invoice;
    await prisma.invoiceLine.deleteMany({ where: { invoiceId: draft.id } });
    await expect(
      prisma.invoiceLine.create({
        data: {
          orgId: w.org.organizationId,
          invoiceId: draft.id,
          lineNo: 1,
          salesOrderLineId: o2.lines[0].id,
          itemId: w.productId,
          description: "x",
          quantity: 1,
          uom: "ea",
          unitPrice: 10,
          lineTotal: 9.99,
          currency: "USD",
        },
      }),
    ).rejects.toThrow(/not quantity x unit price/);
  });

  it("void needs a reason, is blocked while payments are applied, and is final", async () => {
    const w = await world("ar-void");
    const order = await shippedOrder(w, 3, 10, 3);
    const inv = await issuedInvoice(w, order);
    await expect(voidInvoice(w.owner, inv.id, { reason: "no" })).rejects.toBeInstanceOf(ValidationError);

    const { payment } = await pay(w, 10, { allocations: [{ invoiceId: inv.id, amount: 10 }] });
    await expect(voidInvoice(w.owner, inv.id, { reason: "pricing error" })).rejects.toThrow(/void those payments/);

    await voidPayment(w.owner, payment.id, { reason: "cheque bounced" });
    const voided: any = await voidInvoice(w.owner, inv.id, { reason: "pricing error" });
    expect(voided).toMatchObject({ status: "void", voidReason: "pricing error", invoiceNumber: inv.invoiceNumber, paid: null, outstanding: null });
    // Voiding the issued invoice releases its quantity to be re-invoiced correctly.
    expect((await getInvoiceableLines(w.owner, order.id)).lines[0].billableQty).toBe("3");
    expect((await voidInvoice(w.owner, inv.id, { reason: "again please" })).status).toBe("void"); // idempotent
    await expect(prisma.invoice.update({ where: { id: inv.id }, data: { status: "issued" } })).rejects.toThrow(/void invoice cannot be changed/);
  });
});

// ---------------------------------------------------------------------------
// Payments and allocation
// ---------------------------------------------------------------------------

describe("payments: receipts and allocation", () => {
  it("partial then full settlement; payment state is derived; unapplied cash is kept", async () => {
    const w = await world("ar-pay");
    const order = await shippedOrder(w, 4, 25, 4); // 100.00
    const inv = await issuedInvoice(w, order);

    const p1 = await pay(w, 30, { allocations: [{ invoiceId: inv.id, amount: 30 }], reference: "EFT 1182" });
    expect(p1.payment).toMatchObject({ paymentNumber: "RCPT-000001", amount: "30", allocated: "30", unallocated: "0", status: "recorded" });
    let current: any = await getInvoice(w.owner, inv.id);
    expect(current).toMatchObject({ paymentState: "partially_paid", paid: "30", outstanding: "70" });

    // 100 received, 70 applied; 30 stays on account.
    const p2 = await pay(w, 100, { allocations: [{ invoiceId: inv.id, amount: 70 }] });
    expect(p2.payment).toMatchObject({ paymentNumber: "RCPT-000002", allocated: "70", unallocated: "30" });
    current = await getInvoice(w.owner, inv.id);
    expect(current).toMatchObject({ paymentState: "paid", outstanding: "0" });
    expect(current.payments.map((p: any) => [p.paymentNumber, p.amount, p.counts])).toEqual([
      ["RCPT-000001", "30", true],
      ["RCPT-000002", "70", true],
    ]);

    // The unapplied 30 can settle the next invoice later.
    const order2 = await shippedOrder(w, 1, 30, 1);
    const inv2 = await issuedInvoice(w, order2);
    const key = randomUUID();
    const alloc = await allocatePayment(w.owner, p2.payment.id, { clientRequestId: key, invoiceId: inv2.id, amount: 30 });
    expect(alloc.payment.unallocated).toBe("0");
    expect((await allocatePayment(w.owner, p2.payment.id, { clientRequestId: key, invoiceId: inv2.id, amount: 30 })).replayed).toBe(true);
    expect((await getInvoice(w.owner, inv2.id)).paymentState).toBe("paid");

    // Voiding a payment releases everything it paid.
    await voidPayment(w.owner, p2.payment.id, { reason: "duplicate receipt" });
    expect(await getInvoice(w.owner, inv.id)).toMatchObject({ paymentState: "partially_paid", outstanding: "70" });
    expect((await getInvoice(w.owner, inv2.id)).paymentState).toBe("unpaid");
    const voided: any = await getPayment(w.owner, p2.payment.id);
    expect(voided).toMatchObject({ status: "void", allocated: "0", unallocated: "0" });
    expect(voided.allocations.every((a: any) => a.counts === false)).toBe(true);
    await expect(allocatePayment(w.owner, p2.payment.id, { clientRequestId: randomUUID(), invoiceId: inv.id, amount: 1 })).rejects.toThrow(/voided/);
  });

  it("refuses over-allocation on either side, foreign currencies, other customers, drafts and bad amounts", async () => {
    const w = await world("ar-rules");
    const order = await shippedOrder(w, 1, 50, 1);
    const inv = await issuedInvoice(w, order);

    await expect(pay(w, 60, { allocations: [{ invoiceId: inv.id, amount: 60 }] })).rejects.toThrow(/only 50 USD outstanding/);
    await expect(pay(w, 10, { allocations: [{ invoiceId: inv.id, amount: 20 }] })).rejects.toThrow(/more than the payment amount/);
    await expect(pay(w, 10.005)).rejects.toThrow(/at most 2 decimal places/);
    await expect(pay(w, 10, { receivedOn: daysAhead(2) })).rejects.toThrow(/future/);
    await expect(pay(w, 10, { currency: "ZAR", allocations: [{ invoiceId: inv.id, amount: 10 }] })).rejects.toThrow(/no implicit currency conversion/);

    const otherCustomer: any = await createCustomer(w.owner, { name: "Someone else" });
    await expect(pay(w, 10, { customerId: otherCustomer.id, allocations: [{ invoiceId: inv.id, amount: 10 }] })).rejects.toThrow(/different customer/);

    const order2 = await shippedOrder(w, 1, 5, 1);
    const draft = (await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order2.id })).invoice;
    await expect(pay(w, 5, { allocations: [{ invoiceId: draft.id, amount: 5 }] })).rejects.toThrow(/only be allocated to issued invoices/);

    // A failed receipt writes nothing at all (no orphan payment, no number consumed).
    const { payment } = await pay(w, 50, { allocations: [{ invoiceId: inv.id, amount: 50 }] });
    expect(payment.paymentNumber).toBe("RCPT-000001");

    // The database refuses an over-allocation even when the service is bypassed.
    const { payment: spare } = await pay(w, 5);
    await expect(
      prisma.paymentAllocation.create({ data: { orgId: w.org.organizationId, paymentId: spare.id, invoiceId: inv.id, amount: 5 } }),
    ).rejects.toThrow(/exceeds the invoice's outstanding amount/);
    // Refused twice over: the runtime role has no DELETE grant, and the append-only trigger backs it up.
    await expect(prisma.paymentAllocation.deleteMany({ where: { paymentId: payment.id } })).rejects.toThrow(/permission denied|append-only/);
    // amount is outside the runtime role's column grant; the guard trigger also refuses it for the owner.
    await expect(prisma.customerPayment.update({ where: { id: payment.id }, data: { amount: 1 } })).rejects.toThrow(/permission denied|can only be voided/);
  });

  it("is idempotent, and two concurrent receipts can't both settle the same balance", async () => {
    const w = await world("ar-pay-race");
    const order = await shippedOrder(w, 1, 40, 1);
    const inv = await issuedInvoice(w, order);
    const key = randomUUID();
    const body = { clientRequestId: key, branchId: w.org.branchId, customerId: w.customer.id, currency: "USD", amount: 5, receivedOn: isoDate(todayUtc()), method: "cash" };
    const a = await recordPayment(w.owner, body);
    const b = await recordPayment(w.owner, body);
    expect(b.replayed).toBe(true);
    expect(b.payment.id).toBe(a.payment.id);
    await expect(recordPayment(w.owner, { ...body, amount: 6 })).rejects.toBeInstanceOf(ConflictError);

    const results = await Promise.allSettled(Array.from({ length: 4 }, () => pay(w, 40, { allocations: [{ invoiceId: inv.id, amount: 40 }] })));
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect((await getInvoice(w.owner, inv.id)).paid).toBe("40");
  });

  it("lists open, overdue and unallocated items", async () => {
    const w = await world("ar-lists");
    const o1 = await shippedOrder(w, 1, 10, 1);
    const o2 = await shippedOrder(w, 1, 20, 1);
    const late = await issuedInvoice(w, o1, { issueDate: daysAgo(40), dueDate: daysAgo(10) });
    const fresh = await issuedInvoice(w, o2);
    await pay(w, 15); // nothing allocated

    const open: any = await listInvoices(w.owner, { open: true });
    expect(open.rows.map((r: any) => r.id).sort()).toEqual([late.id, fresh.id].sort());
    const overdue: any = await listInvoices(w.owner, { overdue: true });
    expect(overdue.rows.map((r: any) => r.id)).toEqual([late.id]);
    expect(overdue.rows[0]).toMatchObject({ overdue: true, daysOverdue: 10 });
    expect((await listPayments(w.owner, { unallocated: true })).rows).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// AR aging
// ---------------------------------------------------------------------------

describe("AR aging and customer account", () => {
  it("buckets by days past due as of a date, per currency, with unapplied cash beside the buckets", async () => {
    const w = await world("ar-aging");
    const a = await issuedInvoice(w, await shippedOrder(w, 1, 100, 1), { issueDate: daysAgo(70), dueDate: daysAgo(40) }); // 31-60
    await issuedInvoice(w, await shippedOrder(w, 1, 200, 1), { issueDate: daysAgo(5), dueDate: daysAhead(25) }); // current
    await issuedInvoice(w, await shippedOrder(w, 1, 300, 1, "ZAR"), { issueDate: daysAgo(120), dueDate: daysAgo(100) }); // 90+, ZAR
    await pay(w, 40, { allocations: [{ invoiceId: a.id, amount: 40 }] });
    await pay(w, 15); // unapplied USD

    const report: any = await getArAging(w.owner);
    const usd = report.rows.find((r: any) => r.currency === "USD");
    const zar = report.rows.find((r: any) => r.currency === "ZAR");
    expect(usd).toMatchObject({ outstanding: "260", unapplied: "15", netBalance: "245", invoiceCount: 2, oldestDueDate: daysAgo(40) });
    expect(usd.buckets).toEqual({ current: "200", d1_30: "0", d31_60: "60", d61_90: "0", d90_plus: "0" });
    expect(zar.buckets).toEqual({ current: "0", d1_30: "0", d31_60: "0", d61_90: "0", d90_plus: "300" });
    // Totals stay per currency; nothing adds USD to ZAR.
    expect(report.totalsByCurrency.map((t: any) => [t.currency, t.outstanding])).toEqual([
      ["USD", "260"],
      ["ZAR", "300"],
    ]);

    // As of 50 days ago: only invoices issued by then, and no payment received since counts.
    const past: any = await getArAging(w.owner, { asOf: daysAgo(50) });
    expect(past.rows.find((r: any) => r.currency === "USD")).toMatchObject({ outstanding: "100", unapplied: "0" });
    expect(past.rows.find((r: any) => r.currency === "USD").buckets.current).toBe("100"); // not yet due 50 days ago

    const account: any = await getCustomerAccount(w.owner, w.customer.id);
    const usdAcc = account.balances.find((b: any) => b.currency === "USD");
    expect(usdAcc).toMatchObject({ outstanding: "260", overdue: "60", unapplied: "15", netBalance: "245" });
    expect(usdAcc.openInvoices).toHaveLength(2);
    expect(usdAcc.unappliedPayments[0].unallocated).toBe("15");
    await expect(getArAging(w.owner, { asOf: "not-a-date" })).rejects.toBeInstanceOf(ValidationError);
  });
});

// ---------------------------------------------------------------------------
// Authorization and isolation
// ---------------------------------------------------------------------------

describe("receivables: capabilities and isolation", () => {
  it("enforces the capability matrix (segregation of drafting from issuing and receiving)", async () => {
    const w = await world("ar-caps");
    const order = await shippedOrder(w, 2, 10, 2);
    const b = [w.org.branchId];
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "ar-ops", b);
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "ar-fin", b);

    // Operations may draft and read, but not issue, void or take money.
    const { invoice } = await createInvoiceDraft(ops, { clientRequestId: randomUUID(), salesOrderId: order.id });
    await expect(issueInvoice(ops, invoice.id, { dueDate: daysAhead(30) })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(voidInvoice(ops, invoice.id, { reason: "ops cannot" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(recordPayment(ops, { clientRequestId: randomUUID(), branchId: w.org.branchId, customerId: w.customer.id, currency: "USD", amount: 1, receivedOn: isoDate(todayUtc()), method: "cash" })).rejects.toBeInstanceOf(ForbiddenError);
    expect((await listPayments(ops)).total).toBe(0);

    // Finance owns the cycle.
    const issued: any = await issueInvoice(fin, invoice.id, { dueDate: daysAhead(30) });
    const { payment } = await recordPayment(fin, { clientRequestId: randomUUID(), branchId: w.org.branchId, customerId: w.customer.id, currency: "USD", amount: 20, receivedOn: isoDate(todayUtc()), method: "mobile_money", allocations: [{ invoiceId: issued.id, amount: 20 }] });
    await voidPayment(fin, payment.id, { reason: "testing finance void" });

    for (const role of ["PRODUCTION_MANAGER", "INVENTORY_MANAGER", "PRODUCTION_OPERATOR", "VIEWER"] as const) {
      const s = await sessionWithRole(w.owner, w.org.organizationId, role, `ar-${role.toLowerCase()}`, b);
      await expect(getInvoice(s, invoice.id)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(listPayments(s)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(getArAging(s)).rejects.toBeInstanceOf(ForbiddenError);
      await expect(createInvoiceDraft(s, { clientRequestId: randomUUID(), salesOrderId: order.id })).rejects.toBeInstanceOf(ForbiddenError);
    }
  });

  it("never discloses another organization's or an inaccessible branch's receivables", async () => {
    const w = await world("ar-iso-a");
    const order = await shippedOrder(w, 1, 10, 1);
    const inv = await issuedInvoice(w, order);
    const { payment } = await pay(w, 10, { allocations: [{ invoiceId: inv.id, amount: 10 }] });

    const other = await world("ar-iso-b");
    await expect(getInvoice(other.owner, inv.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getPayment(other.owner, payment.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(createInvoiceDraft(other.owner, { clientRequestId: randomUUID(), salesOrderId: order.id })).rejects.toBeInstanceOf(NotFoundError);
    await expect(getCustomerAccount(other.owner, w.customer.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await listInvoices(other.owner)).total).toBe(0);
    expect((await getArAging(other.owner)).rows).toHaveLength(0);
    // Another org can't settle this org's invoice with its own receipt.
    await expect(pay(other, 1, { allocations: [{ invoiceId: inv.id, amount: 1 }] })).rejects.toThrow(/invoice you can access/);

    // Branch isolation inside one organization.
    const branch2: any = await createBranch(w.owner, { name: `Second ${randomUUID().slice(0, 8)}` });
    const finB2 = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "ar-fin-b2", [branch2.id]);
    await expect(getInvoice(finB2, inv.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(getPayment(finB2, payment.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await getArAging(finB2)).rows).toHaveLength(0);
    await expect(listInvoices(finB2, { branchId: w.org.branchId })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
