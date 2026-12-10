// Tax-inclusive prices and several taxes per line -- real PostgreSQL as the runtime role, so the
// deferred tax-split check, the snapshot guard and the immutable tax mode are exercised.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createTaxRate, getTaxSettings, setTaxSettings } from "../tax-rate-service";
import { createInvoiceDraft, issueInvoice } from "../../receivables/invoice-service";
import { createCreditNoteDraft } from "../../receivables/credit-note-service";
import { computeTaxedLine } from "../../receivables/ar-math";
import { daysAhead, shippedOrder, world } from "../../receivables/__tests__/ar-fixtures";
import { prisma } from "../../../shared/db";
import { ForbiddenError, ValidationError } from "../../../shared/errors";

const s = (xs: { toString(): string }[]) => xs.map(String);

describe("computeTaxedLine (pure)", () => {
  it("exclusive: each tax on net, summed", () => {
    const a = computeTaxedLine(10, 20, 0, [15, 2], 2, false);
    expect(s([a.net, ...a.taxes, a.tax, a.total])).toEqual(["200", "30", "4", "34", "234"]);
  });
  it("inclusive: net backed out of the total; the last tax takes the rounding remainder", () => {
    const one = computeTaxedLine(10, 23, 0, [15], 2, true);
    expect(s([one.gross, one.net, one.tax, one.total])).toEqual(["230", "200", "30", "230"]);
    // 10.00 incl. 15% + 2%: net = round(1000/117) = 8.55; tax 1.45 = 1.28 (15% of 8.55) + 0.17 remainder.
    const two = computeTaxedLine(1, 10, 0, [15, 2], 2, true);
    expect(s([two.net, ...two.taxes, two.total])).toEqual(["8.55", "1.28", "0.17", "10"]);
    const disc = computeTaxedLine(2, 57.5, 10, [15], 2, true); // 115 - 11.5 = 103.5 incl -> 90 + 13.5
    expect(s([disc.discount, disc.total, disc.net, disc.tax])).toEqual(["11.5", "103.5", "90", "13.5"]);
    const none = computeTaxedLine(3, 1.1, 0, [], 2, true);
    expect(s([none.net, none.tax, none.total])).toEqual(["3.3", "0", "3.3"]);
  });
});

describe("several taxes and tax-inclusive invoices", () => {
  it("charges several taxes on a line, summarises them per rate, and credits mirror them", async () => {
    const w = await world("mtax-ex");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT", ratePercent: 15 });
    const levy = await createTaxRate(w.owner, { code: "LEVY2", name: "Levy", ratePercent: 2 });
    const order = await shippedOrder(w, 10, 20, 10);
    await expect(createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 1, taxRateIds: [vat.id, vat.id] }] })).rejects.toBeInstanceOf(ValidationError);
    const { invoice } = await createInvoiceDraft(w.owner, {
      clientRequestId: randomUUID(), salesOrderId: order.id,
      lines: [{ salesOrderLineId: order.lines[0].id, quantity: 10, taxRateIds: [vat.id, levy.id] }],
    });
    expect(invoice).toMatchObject({ pricesIncludeTax: false, netTotal: "200", taxTotal: "34", total: "234" });
    expect(invoice.lines[0]).toMatchObject({ taxCode: "VAT15+LEVY2", taxRateId: null, taxPercent: "17", taxAmount: "34" });
    expect(invoice.lines[0]!.taxes.map((t) => [t.taxCode, t.taxAmount])).toEqual([["VAT15", "30"], ["LEVY2", "4"]]);
    expect(invoice.taxSummary.map((t) => [t.taxCode, t.taxableAmount, t.taxAmount])).toEqual([["VAT15", "200", "30"], ["LEVY2", "200", "4"]]);

    const issued: any = await issueInvoice(w.owner, invoice.id, { dueDate: daysAhead(30) });
    const { creditNote } = await createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: issued.id, reason: "two units back", lines: [{ invoiceLineId: issued.lines[0].id, quantity: 2 }] });
    expect(creditNote).toMatchObject({ total: "46.8" });
    expect(creditNote.lines[0]!.taxes.map((t) => [t.taxCode, t.taxAmount])).toEqual([["VAT15", "6"], ["LEVY2", "0.8"]]);
    // Issued: tax rows can't be touched.
    const row = await prisma.invoiceLineTax.findFirstOrThrow({ where: { invoiceLineId: issued.lines[0].id } });
    await expect(prisma.invoiceLineTax.delete({ where: { id: row.id } })).rejects.toThrow(/cannot be changed|permission denied/);
  });

  it("tax-inclusive: from the organization default or per invoice, fixed once created", async () => {
    const w = await world("mtax-in");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT", ratePercent: 15, isDefault: true });
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "mtax-fin", [w.org.branchId]);
    const viewer = await sessionWithRole(w.owner, w.org.organizationId, "VIEWER", "mtax-v", [w.org.branchId]);
    await expect(setTaxSettings(viewer, { pricesIncludeTaxDefault: true })).rejects.toBeInstanceOf(ForbiddenError);
    expect(await setTaxSettings(fin, { pricesIncludeTaxDefault: true })).toEqual({ pricesIncludeTaxDefault: true });
    expect(await getTaxSettings(w.owner)).toEqual({ pricesIncludeTaxDefault: true });

    const order = await shippedOrder(w, 10, 23, 10);
    const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 4 }] });
    expect(invoice).toMatchObject({ pricesIncludeTax: true, subtotal: "92", netTotal: "80", taxTotal: "12", total: "92" });
    expect(invoice.lines[0]!.taxes[0]).toMatchObject({ taxRateId: vat.id, taxAmount: "12" });
    // Per invoice override, and the mode can't be flipped afterwards.
    const { invoice: ex } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, pricesIncludeTax: false, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 1 }] });
    expect(ex).toMatchObject({ pricesIncludeTax: false, netTotal: "23", taxTotal: "3.45", total: "26.45" });
    await expect(prisma.invoice.update({ where: { id: invoice.id }, data: { pricesIncludeTax: false } })).rejects.toThrow(/fixed when it is created|permission denied/);
  });

  it("the database refuses tax rows that don't match the line", async () => {
    const w = await world("mtax-db");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT", ratePercent: 15 });
    const order = await shippedOrder(w, 2, 10, 2);
    const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id, lines: [{ salesOrderLineId: order.lines[0].id, quantity: 2, taxRateId: null }] });
    const lineId = invoice.lines[0]!.id;
    // A tax row on an untaxed line breaks the line's sums: refused at commit.
    await expect(prisma.invoiceLineTax.create({ data: { orgId: w.org.organizationId, invoiceLineId: lineId, seq: 1, taxRateId: vat.id, taxCode: "VAT15", taxPercent: 15, taxAmount: 3 } })).rejects.toThrow(/don't add up/);
    // A wrong snapshot is refused immediately.
    await expect(prisma.invoiceLineTax.create({ data: { orgId: w.org.organizationId, invoiceLineId: lineId, seq: 1, taxRateId: vat.id, taxCode: "VAT15", taxPercent: 16, taxAmount: 0 } })).rejects.toThrow(/snapshot/);
  });

  it("tax-inclusive with two taxes: the split adds up exactly, credits follow it, and a tampered code is refused", async () => {
    const w = await world("mtax-in2");
    const vat = await createTaxRate(w.owner, { code: "VAT15", name: "VAT", ratePercent: 15 });
    const levy = await createTaxRate(w.owner, { code: "LEVY2", name: "Levy", ratePercent: 2 });
    const order = await shippedOrder(w, 3, 10, 3);
    const { invoice } = await createInvoiceDraft(w.owner, {
      clientRequestId: randomUUID(), salesOrderId: order.id, pricesIncludeTax: true,
      lines: [{ salesOrderLineId: order.lines[0].id, quantity: 1, taxRateIds: [vat.id, levy.id] }],
    });
    // 10.00 incl. 17%: net 8.55, VAT 1.28, levy takes the remainder 0.17.
    expect(invoice).toMatchObject({ pricesIncludeTax: true, netTotal: "8.55", taxTotal: "1.45", total: "10" });
    expect(invoice.lines[0]!.taxes.map((t) => t.taxAmount)).toEqual(["1.28", "0.17"]);
    const issued: any = await issueInvoice(w.owner, invoice.id, { dueDate: daysAhead(30) });
    const { creditNote } = await createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: issued.id, reason: "price correction", lines: [{ invoiceLineId: issued.lines[0].id, quantity: 1, unitPrice: 5 }] });
    expect(creditNote).toMatchObject({ total: "5" });
    expect(creditNote.lines[0]).toMatchObject({ priceIncludesTax: true, netAmount: "4.27" });
    expect(creditNote.lines[0]!.taxes.map((t) => t.taxAmount)).toEqual(["0.64", "0.09"]);

    // A line whose code doesn't describe its tax rows is refused at commit.
    const o2 = await shippedOrder(w, 1, 10, 1);
    await expect(
      prisma.$transaction(async (tx) => {
        const inv2 = await tx.invoice.create({
          data: { orgId: w.org.organizationId, branchId: w.org.branchId, salesOrderId: o2.id, customerId: w.customer.id, currency: "USD", status: "draft", clientRequestId: randomUUID(), createdById: w.owner.userId },
        });
        const l = await tx.invoiceLine.create({
          data: {
            orgId: w.org.organizationId, invoiceId: inv2.id, lineNo: 1, salesOrderLineId: o2.lines[0].id, itemId: w.productId, description: "x", quantity: 1, uom: "ea",
            unitPrice: 10, grossAmount: 10, discountPercent: 0, discountAmount: 0, netAmount: 10, taxRateId: null, taxCode: "WRONG", taxPercent: 15, taxAmount: 1.5, lineTotal: 11.5, currency: "USD",
          },
        });
        await tx.invoiceLineTax.create({ data: { orgId: w.org.organizationId, invoiceLineId: l.id, seq: 1, taxRateId: vat.id, taxCode: "VAT15", taxPercent: 15, taxAmount: 1.5 } });
      }),
    ).rejects.toThrow(/does not match its tax rows|single tax rate/);
  });
});
