// Accounts payable: bills (from purchase orders and standalone), debit notes, supplier payments and
// allocations, AP aging, and the ledger postings they make. Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { createBranch } from "../../iam/branch-service";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { confirmPurchaseOrder, createPurchaseOrder } from "../../purchasing/purchase-order-service";
import { receiveGoodsForPurchaseOrder } from "../../purchasing/goods-receipt-service";
import { createTaxRate } from "../../tax/tax-rate-service";
import { decideApproval, requestApproval, setApprovalPolicy } from "../../approvals/approval-service";
import { createAccount } from "../../ledger/ledger-service";
import { getTrialBalance } from "../../ledger/ledger-reports";
import { prisma } from "../../../shared/db";
import { ApprovalRequiredError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../../shared/errors";
import { daysAgo, daysAhead } from "../../receivables/__tests__/ar-fixtures";
import { createBillDraft, getBill, getBillablePurchaseOrderLines, listBills, postBill, updateBillDraft, voidBill } from "../supplier-invoice-service";
import { createDebitNoteDraft, getDebitableLines, issueDebitNote, voidDebitNote } from "../debit-note-service";
import { allocateSupplierPayment, createSupplierPaymentDraft, getSupplierPayment, recordSupplierPayment, voidSupplierPayment } from "../supplier-payment-service";
import { getApAging, getSupplierAccount } from "../ap-service";

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const supplier: any = await createSupplier(owner, { name: `Supplier ${label}` });
  const material: any = await createItem(owner, { sku: `AP-${label}-${Date.now()}`, itemType: "raw_material", name: "Resin", uom: "kg" });
  const warehouse = await createWarehouse(owner, { branchId: org.branchId, name: `WH ${label}` });
  return { org, owner, supplier, material, warehouse };
}
type Ctx = Awaited<ReturnType<typeof setup>>;

/** A confirmed PO of `qty` @ `price`, `accepted` of it received and accepted (1 more rejected if `rejected`). */
async function receivedPo(c: Ctx, qty: number, price: number, accepted: number, rejected = 0) {
  const draft: any = await createPurchaseOrder(c.owner, { branchId: c.org.branchId, supplierId: c.supplier.id, currency: "USD", lines: [{ itemId: c.material.id, quantity: qty, uom: "kg", unitPrice: price }] });
  const po: any = await confirmPurchaseOrder(c.owner, draft.id);
  await receiveGoodsForPurchaseOrder(c.owner, po.id, {
    clientRequestId: randomUUID(),
    lines: [{ poLineId: po.lines[0].id, warehouseId: c.warehouse.id, receivedQty: accepted + rejected, acceptedQty: accepted, rejectedQty: rejected, ...(rejected ? { rejectReason: "damaged" } : {}) }],
  });
  return po;
}

const tb = async (c: Ctx) => {
  const r = await getTrialBalance(c.owner);
  const usd = r.currencies.find((x) => x.currency === "USD")!;
  const by = (code: string) => usd.lines.find((l) => l.code === code);
  return { usd, by };
};

describe("bills from purchase orders", () => {
  it("bills only what was accepted at goods receipt, at the supplier's price, and posts to the ledger", async () => {
    const c = await setup("ap-po");
    const vat = await createTaxRate(c.owner, { code: "VAT15", name: "VAT", ratePercent: 15 });
    const po = await receivedPo(c, 10, 5, 6, 1);
    expect((await getBillablePurchaseOrderLines(c.owner, po.id)).lines[0]).toMatchObject({ acceptedQty: "6", billedQty: "0", billableQty: "6" });

    await expect(createBillDraft(c.owner, { clientRequestId: randomUUID(), purchaseOrderId: po.id, supplierReference: "INV-1", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: 7 }] }))
      .rejects.toThrow(/only 6 kg is billable/);

    const key = randomUUID();
    const input = { clientRequestId: key, purchaseOrderId: po.id, supplierReference: "INV-1", invoiceDate: daysAgo(2), dueDate: daysAhead(28), lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: 6, unitPrice: 5.5, taxRateId: vat.id }] };
    const { bill } = await createBillDraft(c.owner, input);
    expect(bill).toMatchObject({ status: "draft", billNumber: null, currency: "USD", netTotal: "33", taxTotal: "4.95", total: "37.95", supplier: { id: c.supplier.id } });
    expect(bill.lines[0]).toMatchObject({ quantity: "6", unitPrice: "5.5", poUnitPrice: "5", taxCode: "VAT15" });
    expect((await createBillDraft(c.owner, input)).replayed).toBe(true);

    // A draft already claims the receipt, and the supplier invoice number can't be reused (any case).
    expect((await getBillablePurchaseOrderLines(c.owner, po.id)).lines[0].billableQty).toBe("0");
    await expect(createBillDraft(c.owner, { ...input, clientRequestId: randomUUID(), supplierReference: "inv-1 ", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: 0.5 }] }))
      .rejects.toThrow(/already has a bill with invoice number/);
    // The database refuses an over-billed line whatever the service did.
    await expect(prisma.supplierInvoiceLine.create({
      data: { orgId: c.org.organizationId, supplierInvoiceId: bill.id, lineNo: 9, purchaseOrderLineId: po.lines[0].id, itemId: c.material.id, description: "x", quantity: 1, unitPrice: 5, grossAmount: 5, discountAmount: 0, netAmount: 5, taxAmount: 0, lineTotal: 5, currency: "USD" },
    })).rejects.toThrow(/exceed the quantity accepted at goods receipt/);

    const posted: any = await postBill(c.owner, bill.id);
    expect(posted).toMatchObject({ status: "posted", billNumber: "BILL-000001", outstanding: "37.95", paymentState: "unpaid", overdue: false });
    expect((await postBill(c.owner, bill.id)).billNumber).toBe("BILL-000001"); // idempotent
    await expect(updateBillDraft(c.owner, bill.id, { notes: "late edit" })).rejects.toBeInstanceOf(ConflictError);
    await expect(prisma.supplierInvoice.update({ where: { id: bill.id }, data: { dueDate: new Date() } })).rejects.toThrow(/posted bill cannot be changed/);

    // Ledger: Dr Purchases 33, Dr Input tax 4.95, Cr Accounts payable 37.95.
    const { usd, by } = await tb(c);
    expect(by("5000")).toMatchObject({ debit: "33" });
    expect(by("1200")).toMatchObject({ debit: "4.95" });
    expect(by("2000")).toMatchObject({ credit: "37.95" });
    expect(usd.balanced).toBe(true);
  });

  it("needs the invoice and due dates to post, and a non-future invoice date", async () => {
    const c = await setup("ap-dates");
    const po = await receivedPo(c, 4, 10, 4);
    const { bill } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), purchaseOrderId: po.id, supplierReference: "S-77", lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: 4 }] });
    await expect(postBill(c.owner, bill.id)).rejects.toThrow(/supplier's invoice date/);
    await expect(postBill(c.owner, bill.id, { invoiceDate: daysAgo(1) })).rejects.toThrow(/due date/);
    await expect(postBill(c.owner, bill.id, { invoiceDate: daysAhead(1), dueDate: daysAhead(30) })).rejects.toThrow(/future/);
    await expect(postBill(c.owner, bill.id, { invoiceDate: daysAgo(1), dueDate: daysAgo(2) })).rejects.toThrow(/before the invoice date/);
    const posted = await postBill(c.owner, bill.id, { invoiceDate: daysAgo(40), dueDate: daysAgo(10) });
    expect(posted).toMatchObject({ total: "40", overdue: true, daysOverdue: 10 });
    expect((await listBills(c.owner, { overdue: true })).rows.map((r) => r.id)).toEqual([bill.id]);
  });
});

describe("standalone bills, debit notes and supplier payments", () => {
  it("runs the whole cycle with approvals, allocations, voids and ledger reversals", async () => {
    const c = await setup("ap-cycle");
    const utilities = await createAccount(c.owner, { code: "6100", name: "Utilities", type: "expense" });
    const vat = await createTaxRate(c.owner, { code: "VAT15", name: "VAT", ratePercent: 15 });
    // Tax-inclusive bill: 115.00 incl. 15% -> net 100, tax 15; plus 20 of untaxed freight to Purchases.
    const { bill } = await createBillDraft(c.owner, {
      clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: "UTIL-2026-11",
      invoiceDate: daysAgo(5), dueDate: daysAhead(25), pricesIncludeTax: true,
      lines: [{ description: "Electricity November", quantity: 1, unitPrice: 115, taxRateId: vat.id, accountId: utilities.id }, { description: "Freight", quantity: 1, unitPrice: 20 }],
    });
    expect(bill).toMatchObject({ pricesIncludeTax: true, netTotal: "120", taxTotal: "15", total: "135", purchaseOrder: null });
    await expect(createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: "X", lines: [{ description: "x", quantity: 1, unitPrice: 1, accountId: (await prisma.ledgerAccount.findFirst({ where: { orgId: c.org.organizationId, systemKey: "accounts_payable" } }))!.id }] }))
      .rejects.toThrow(/control account/);
    await postBill(c.owner, bill.id);

    // Debit note: 10 off the electricity line (price correction to 105 incl. tax) -> net 8.70, tax 1.30.
    await expect(createDebitNoteDraft(c.owner, { clientRequestId: randomUUID(), supplierInvoiceId: bill.id, reason: "price correction", lines: [{ supplierInvoiceLineId: bill.lines[0].id, quantity: 1, unitPrice: 116 }] }))
      .rejects.toThrow(/higher price/);
    const { debitNote } = await createDebitNoteDraft(c.owner, { clientRequestId: randomUUID(), supplierInvoiceId: bill.id, reason: "overcharged on tariff", lines: [{ supplierInvoiceLineId: bill.lines[0].id, quantity: 1, unitPrice: 10 }] });
    expect(debitNote).toMatchObject({ total: "10", netTotal: "8.7", taxTotal: "1.3" });
    expect((await getDebitableLines(c.owner, bill.id)).lines[0]).toMatchObject({ debitedTotal: "10", remainingTotal: "105" });
    const dn: any = await issueDebitNote(c.owner, debitNote.id);
    expect(dn.debitNoteNumber).toBe("DN-000001");
    expect(await getBill(c.owner, bill.id)).toMatchObject({ debited: "10", outstanding: "125" });

    // Payments need approval once the policy is on; the requester can't approve their own.
    await setApprovalPolicy(c.owner, "supplier_payment", { isActive: true });
    const { payment } = await createSupplierPaymentDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", amount: 150, method: "bank_transfer", reference: "EFT 2201" });
    await expect(recordSupplierPayment(c.owner, payment.id, { allocations: [{ supplierInvoiceId: bill.id, amount: 125 }] })).rejects.toBeInstanceOf(ApprovalRequiredError);
    const fin = await sessionWithRole(c.owner, c.org.organizationId, "FINANCE_MANAGER", "ap-fin", [c.org.branchId]);
    const req: any = await requestApproval(c.owner, { entityType: "supplier_payment", entityId: payment.id });
    await decideApproval(fin, req.id, { decision: "approve" });
    await expect(recordSupplierPayment(c.owner, payment.id, { allocations: [{ supplierInvoiceId: bill.id, amount: 126 }] })).rejects.toThrow(/only has 125/);
    const rec: any = await recordSupplierPayment(c.owner, payment.id, { allocations: [{ supplierInvoiceId: bill.id, amount: 125 }] });
    expect(rec).toMatchObject({ status: "recorded", paymentNumber: "PAY-000001", allocated: "125", unallocated: "25" });
    expect(await getBill(c.owner, bill.id)).toMatchObject({ outstanding: "0", paymentState: "paid" });

    // Allocation bounds hold in the database too; allocations are append-only.
    await expect(prisma.supplierPaymentAllocation.create({ data: { orgId: c.org.organizationId, paymentId: payment.id, supplierInvoiceId: bill.id, amount: 1 } }))
      .rejects.toThrow(/exceeds what the bill still owes/);
    const allocId = rec.allocations[0].id;
    await expect(prisma.supplierPaymentAllocation.update({ where: { id: allocId }, data: { amount: 1 } })).rejects.toThrow();

    // The bill can't be voided while paid or debited.
    await expect(voidBill(c.owner, bill.id, { reason: "entered twice" })).rejects.toThrow(/payments allocated/);

    // Ledger: Utilities 100 - 8.70; Purchases 20; Input tax 15 - 1.30; AP 135 - 10 - 150 = -25 (we paid 25 ahead); Bank -150.
    let { usd, by } = await tb(c);
    expect(by("6100")).toMatchObject({ debit: "91.3" });
    expect(by("5000")).toMatchObject({ debit: "20" });
    expect(by("1200")).toMatchObject({ debit: "13.7" });
    expect(by("2000")).toMatchObject({ debit: "25" });
    expect(by("1010")).toMatchObject({ credit: "150" });
    expect(usd.balanced).toBe(true);

    // AP aging: nothing outstanding, a 25 advance; the supplier account says the same.
    const aging = await getApAging(c.owner);
    expect(aging.rows).toEqual([expect.objectContaining({ supplier: { id: c.supplier.id, name: c.supplier.name }, outstanding: "0", advances: "25", netBalance: "-25" })]);
    expect((await getSupplierAccount(c.owner, c.supplier.id)).balances[0]).toMatchObject({ outstanding: "0", advances: "25" });

    // Voiding the payment releases its allocations and reverses its posting; then the debit note and the bill.
    await voidSupplierPayment(c.owner, payment.id, { reason: "paid the wrong supplier account" });
    expect(await getSupplierPayment(c.owner, payment.id)).toMatchObject({ status: "void", unallocated: null });
    expect(await getBill(c.owner, bill.id)).toMatchObject({ outstanding: "125" });
    await voidDebitNote(c.owner, debitNote.id, { reason: "supplier withdrew it" });
    await voidBill(c.owner, bill.id, { reason: "duplicate of another bill" });
    ({ usd, by } = await tb(c));
    expect(usd.lines).toEqual([]); // every posting reversed: all balances back to zero
    const entries = await prisma.journalEntry.findMany({ where: { orgId: c.org.organizationId }, select: { sourceType: true, sourceEvent: true, reversesEntryId: true } });
    expect(entries.filter((e) => e.sourceEvent === "void").every((e) => e.reversesEntryId)).toBe(true);
    expect(entries).toHaveLength(6);
  });

  it("allocates later, replays retries, and refuses other suppliers, currencies and draft bills", async () => {
    const c = await setup("ap-alloc");
    const other: any = await createSupplier(c.owner, { name: "Someone else" });
    const mk = async (supplierId: string, currency: string, ref: string, amount: number, post = true) => {
      const { bill } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId, branchId: c.org.branchId, currency, supplierReference: ref, invoiceDate: daysAgo(1), dueDate: daysAhead(30), lines: [{ description: "Service", quantity: 1, unitPrice: amount }] });
      return post ? postBill(c.owner, bill.id) : bill;
    };
    const b1 = await mk(c.supplier.id, "USD", "A1", 60);
    const bOther = await mk(other.id, "USD", "B1", 10);
    const bZar = await mk(c.supplier.id, "ZAR", "Z1", 10);
    const bDraft = await mk(c.supplier.id, "USD", "D1", 10, false);
    const { payment } = await createSupplierPaymentDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", amount: 50, method: "cash" });
    await expect(allocateSupplierPayment(c.owner, payment.id, { clientRequestId: randomUUID(), supplierInvoiceId: b1.id, amount: 1 })).rejects.toThrow(/Only a recorded payment/);
    await recordSupplierPayment(c.owner, payment.id);
    for (const [b, re] of [[bOther, /different supplier/], [bZar, /no implicit conversion/], [bDraft, /posted bills/]] as const) {
      await expect(allocateSupplierPayment(c.owner, payment.id, { clientRequestId: randomUUID(), supplierInvoiceId: b.id, amount: 1 })).rejects.toThrow(re);
    }
    const key = randomUUID();
    const first = await allocateSupplierPayment(c.owner, payment.id, { clientRequestId: key, supplierInvoiceId: b1.id, amount: 30 });
    expect(first.replayed).toBe(false);
    expect((await allocateSupplierPayment(c.owner, payment.id, { clientRequestId: key, supplierInvoiceId: b1.id, amount: 30 })).replayed).toBe(true);
    await expect(allocateSupplierPayment(c.owner, payment.id, { clientRequestId: key, supplierInvoiceId: b1.id, amount: 31 })).rejects.toThrow(/already used/);
    await expect(allocateSupplierPayment(c.owner, payment.id, { clientRequestId: randomUUID(), supplierInvoiceId: b1.id, amount: 21 })).rejects.toThrow(/only has 20/);
    expect(await getBill(c.owner, b1.id)).toMatchObject({ outstanding: "30", paymentState: "partially_paid" });
    // A cash payment credits Cash, not Bank.
    const { by } = await tb(c);
    expect(by("1000")).toMatchObject({ credit: "50" });
  });

  it("enforces drafting-vs-committing roles, and organization and branch scope", async () => {
    const c = await setup("ap-caps");
    const po = await receivedPo(c, 2, 10, 2);
    const ops = await sessionWithRole(c.owner, c.org.organizationId, "OPERATIONS_MANAGER", "ap-ops", [c.org.branchId]);
    const inv = await sessionWithRole(c.owner, c.org.organizationId, "INVENTORY_MANAGER", "ap-inv", [c.org.branchId]);
    const { bill } = await createBillDraft(ops, { clientRequestId: randomUUID(), purchaseOrderId: po.id, supplierReference: "R-1", invoiceDate: daysAgo(1), dueDate: daysAhead(10), lines: [{ purchaseOrderLineId: po.lines[0].id, quantity: 2 }] });
    await expect(postBill(ops, bill.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(getBill(inv, bill.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createSupplierPaymentDraft(ops, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", amount: 1, method: "cash" })).rejects.toBeInstanceOf(ForbiddenError);

    const other = await setup("ap-caps-other");
    await expect(getBill(other.owner, bill.id)).rejects.toBeInstanceOf(NotFoundError);
    const branch2: any = await createBranch(c.owner, { name: "Second" });
    const fin2 = await sessionWithRole(c.owner, c.org.organizationId, "FINANCE_MANAGER", "ap-fin2", [branch2.id]);
    await expect(getBill(fin2, bill.id)).rejects.toBeInstanceOf(NotFoundError);
    expect((await listBills(fin2)).total).toBe(0);
    await expect(createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: "no lines", lines: [] })).rejects.toBeInstanceOf(ValidationError);
  });

  it("approval gate on posting bills applies to the exact amount", async () => {
    const c = await setup("ap-bill-appr");
    await setApprovalPolicy(c.owner, "supplier_invoice", { isActive: true, minAmount: 100, currency: "USD" });
    const mk = (ref: string, amount: number) => createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: c.supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: ref, invoiceDate: daysAgo(1), dueDate: daysAhead(10), lines: [{ description: "Service", quantity: 1, unitPrice: amount }] });
    const small = (await mk("S", 99)).bill;
    expect((await postBill(c.owner, small.id)).status).toBe("posted"); // below the threshold
    const big = (await mk("B", 500)).bill;
    await expect(postBill(c.owner, big.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
    const fin = await sessionWithRole(c.owner, c.org.organizationId, "FINANCE_MANAGER", "ap-appr-fin", [c.org.branchId]);
    const req: any = await requestApproval(c.owner, { entityType: "supplier_invoice", entityId: big.id });
    await decideApproval(fin, req.id, { decision: "approve" });
    // Editing after approval needs a new approval.
    await updateBillDraft(c.owner, big.id, { lines: [{ description: "Service", quantity: 1, unitPrice: 600 }] });
    await expect(postBill(c.owner, big.id)).rejects.toBeInstanceOf(ApprovalRequiredError);
  });
});
