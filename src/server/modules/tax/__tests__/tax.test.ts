// Tax rates and discounts on invoices -- real PostgreSQL as the least-privilege runtime role,
// so the immutability trigger, the line-arithmetic check and the column grants are exercised.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createTaxRate, listTaxRates, updateTaxRate } from "../tax-rate-service";
import { createInvoiceDraft, getInvoice, issueInvoice } from "../../receivables/invoice-service";
import { getArAging } from "../../receivables/ar-service";
import { computeLine } from "../../receivables/ar-math";
import { daysAhead, pay, shippedOrder, world } from "../../receivables/__tests__/ar-fixtures";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError, ValidationError } from "../../../shared/errors";

describe("computeLine (pure)", () => {
  it("rounds each step half-up to the currency's minor units", () => {
    // 3 x 33.335 = 100.005 -> 100.01; 10% discount 10.001 -> 10.00; net 90.01; 15% tax 13.5015 -> 13.50
    const a = computeLine("3", "33.335", "10", "15", 2);
    expect([a.gross, a.discount, a.net, a.tax, a.total].map(String)).toEqual(["100.01", "10", "90.01", "13.5", "103.51"]);
    const free = computeLine("2", "5", "100", "15", 2);
    expect([free.net, free.tax, free.total].map(String)).toEqual(["0", "0", "0"]);
  });
});

describe("tax rates", () => {
  it("creates rates, keeps one default, never changes code or percent, and is Owner/Finance-managed", async () => {
    const w = await world("tax-rates");
    const vat = await createTaxRate(w.owner, { code: "vat15", name: "VAT 15%", ratePercent: 15, isDefault: true });
    expect(vat).toMatchObject({ code: "VAT15", ratePercent: "15", isDefault: true, isActive: true });
    const zero = await createTaxRate(w.owner, { code: "ZERO", name: "Zero rated", ratePercent: 0, isDefault: true });
    // Making ZERO the default un-defaults VAT15 (at most one default).
    const rates = await listTaxRates(w.owner);
    expect(rates.filter((r) => r.isDefault).map((r) => r.code)).toEqual(["ZERO"]);

    await expect(createTaxRate(w.owner, { code: "VAT15", name: "dup", ratePercent: 15 })).rejects.toThrow(/already exists/);
    await expect(createTaxRate(w.owner, { code: "BAD CODE", name: "x", ratePercent: 1 })).rejects.toBeInstanceOf(ValidationError);
    await expect(createTaxRate(w.owner, { code: "HIGH", name: "x", ratePercent: 101 })).rejects.toBeInstanceOf(ValidationError);
    // The percent is not an updatable field, and the database refuses it even when written directly.
    await expect(updateTaxRate(w.owner, vat.id, { ratePercent: 16 })).rejects.toBeInstanceOf(ValidationError);
    await expect(prisma.taxRate.update({ where: { id: vat.id }, data: { ratePercent: 16 } })).rejects.toThrow(/permission denied|never change/);
    await expect(updateTaxRate(w.owner, zero.id, { isActive: false, isDefault: true })).rejects.toThrow(/inactive rate can't be the default/);
    const off = await updateTaxRate(w.owner, zero.id, { isActive: false });
    expect(off).toMatchObject({ isActive: false, isDefault: false }); // deactivating drops the default flag

    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "tax-ops", [w.org.branchId]);
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "tax-fin", [w.org.branchId]);
    const inv = await sessionWithRole(w.owner, w.org.organizationId, "INVENTORY_MANAGER", "tax-inv", [w.org.branchId]);
    await expect(createTaxRate(ops, { code: "X1", name: "x", ratePercent: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createTaxRate(fin, { code: "X2", name: "x", ratePercent: 1 })).resolves.toMatchObject({ code: "X2" });
    expect((await listTaxRates(ops)).length).toBeGreaterThan(0); // reading needs invoice:read
    await expect(listTaxRates(inv)).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("invoices with discounts and tax", () => {
  it("freezes discount and tax per line, applies the default rate, and AR owes the tax-inclusive total", async () => {
    const w = await world("tax-inv");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT 15%", ratePercent: 15, isDefault: true });
    const zero = await createTaxRate(w.owner, { code: "ZERO", name: "Zero rated", ratePercent: 0 });
    const order = await shippedOrder(w, 10, 33.335, 10); // gross 333.35

    // No lines given: every billable line, default rate (VAT15), no discount.
    const plain = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 3 }] });
    expect(plain.invoice.lines[0]).toMatchObject({ grossAmount: "100.01", discountAmount: "0", netAmount: "100.01", taxCode: "VAT15", taxPercent: "15", taxAmount: "15", lineTotal: "115.01" });

    // Explicit discount and an explicit rate; null = no tax at all.
    const disc = await createInvoiceDraft(w.owner, {
      clientRequestId: randomUUID(),
      salesOrderId: order.id,
      lines: [{ salesOrderLineId: order.lines[0].id, quantity: 3, discountPercent: 10, taxRateId: vat.id }],
    });
    expect(disc.invoice.lines[0]).toMatchObject({ discountPercent: "10", discountAmount: "10", netAmount: "90.01", taxAmount: "13.5", lineTotal: "103.51" });
    expect(disc.invoice).toMatchObject({ subtotal: "100.01", discountTotal: "10", netTotal: "90.01", taxTotal: "13.5", total: "103.51" });
    expect(disc.invoice.taxSummary).toEqual([{ taxCode: "VAT15", taxPercent: "15", taxableAmount: "90.01", taxAmount: "13.5" }]);

    const noTax = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 3, taxRateId: null }] });
    expect(noTax.invoice.lines[0]).toMatchObject({ taxCode: null, taxPercent: "0", taxAmount: "0", lineTotal: noTax.invoice.lines[0].netAmount });

    // An inactive rate can't be put on new lines.
    await updateTaxRate(w.owner, zero.id, { isActive: false });
    await expect(
      createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 1, taxRateId: zero.id }] }),
    ).rejects.toThrow(/inactive/);

    // Issued: what is owed includes tax; payments and aging work on the tax-inclusive total.
    const issued: any = await issueInvoice(w.owner, disc.invoice.id, { dueDate: daysAhead(30) });
    expect(issued).toMatchObject({ total: "103.51", outstanding: "103.51" });
    await expect(pay(w, 103.52, { allocations: [{ invoiceId: issued.id, amount: 103.52 }] })).rejects.toBeInstanceOf(ConflictError);
    await pay(w, 103.51, { allocations: [{ invoiceId: issued.id, amount: 103.51 }] });
    expect((await getInvoice(w.owner, issued.id)).paymentState).toBe("paid");
    const aging: any = await getArAging(w.owner);
    expect(aging.rows).toHaveLength(0); // drafts don't count; the issued one is paid

    // Changing the default later never changes an existing line (it is a frozen snapshot).
    await updateTaxRate(w.owner, vat.id, { isDefault: false });
    expect((await getInvoice(w.owner, issued.id)).lines[0]).toMatchObject({ taxCode: "VAT15", taxAmount: "13.5" });
  });

  it("the database refuses a line whose tax snapshot doesn't match its rate", async () => {
    const w = await world("tax-db");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT 15%", ratePercent: 15 });
    const order = await shippedOrder(w, 1, 100, 1);
    const draft = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 1, taxRateId: null }] });
    await prisma.invoiceLine.deleteMany({ where: { invoiceId: draft.invoice.id } });
    // Arithmetic is internally consistent for 10%, but the cited rate is 15%: refused.
    await expect(
      prisma.invoiceLine.create({
        data: {
          orgId: w.org.organizationId, invoiceId: draft.invoice.id, lineNo: 1, salesOrderLineId: order.lines[0].id, itemId: w.productId,
          description: "x", quantity: 1, uom: "ea", unitPrice: 100, grossAmount: 100, netAmount: 100,
          taxRateId: vat.id, taxCode: "VAT15", taxPercent: 10, taxAmount: 10, lineTotal: 110, currency: "USD",
        },
      }),
    ).rejects.toThrow(/tax snapshot does not match/);
  });
});
