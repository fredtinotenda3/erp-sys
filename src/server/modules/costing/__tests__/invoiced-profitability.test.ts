// Profitability on invoiced revenue: revenue from issued invoices less credit notes, cost from the
// stamped cost of the goods dispatched, margin only when comparable. Real PostgreSQL.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuedInvoice, shippedOrder, world } from "../../receivables/__tests__/ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createCreditNoteDraft, issueCreditNote } from "../../receivables/credit-note-service";
import { voidInvoice, createInvoiceDraft } from "../../receivables/invoice-service";
import { ForbiddenError, ValidationError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { getInvoicedProfitability } from "../invoiced-profitability";

const today = isoDate(todayUtc());

describe("profitability on invoiced revenue", () => {
  it("nets credit notes out of revenue and returned goods out of cost; ignores drafts and voids", async () => {
    const w = await world("ip-basic");
    // Each unit consumes 1 kg of material at 5: the goods leave stock at 5 a unit.
    const a = await issuedInvoice(w, await shippedOrder(w, 10, 20, 10)); // revenue 200, cost 50
    const { creditNote } = await createCreditNoteDraft(w.owner, {
      clientRequestId: randomUUID(), invoiceId: a.id, reason: "three units came back", lines: [{ invoiceLineId: a.lines[0].id, quantity: 3, returnToStock: true }],
    });
    await issueCreditNote(w.owner, creditNote.id); // revenue -60, cost -15
    // A draft invoice and a voided one never count.
    const draftOrder = await shippedOrder(w, 2, 50, 2);
    await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: draftOrder.id });
    const voided = await issuedInvoice(w, await shippedOrder(w, 1, 99, 1));
    await voidInvoice(w.owner, voided.id, { reason: "issued by mistake" });

    const r = await getInvoicedProfitability(w.owner, { from: today, to: today });
    expect(r.basis).toBe("invoiced_revenue");
    expect(r.lines).toHaveLength(1);
    expect(r.lines[0]).toMatchObject({ invoicedQty: "10", invoicedNet: "200", creditedNet: "60", revenue: "140", cost: "35", margin: "105", marginPercent: "75", unavailableReason: null });
    expect(r.totalsByCurrency).toEqual([expect.objectContaining({ currency: "USD", revenue: "140", cost: "35", margin: "105", linesWithoutMargin: 0 })]);

    const byCustomer: any = await getInvoicedProfitability(w.owner, { from: today, to: today, groupBy: "customer" });
    expect(byCustomer.groups[0]).toMatchObject({ customer: { id: w.customer.id }, revenue: "140", margin: "105", lines: 1 });
    // Outside the period there is nothing.
    expect((await getInvoicedProfitability(w.owner, { from: "2020-01-01", to: "2020-01-31" })).lines).toEqual([]);
  });

  it("withholds the margin when revenue and cost are in different currencies", async () => {
    const w = await world("ip-fx");
    await issuedInvoice(w, await shippedOrder(w, 2, 300, 2, "ZAR")); // goods costed in USD
    const r = await getInvoicedProfitability(w.owner, { from: today, to: today });
    expect(r.lines[0]).toMatchObject({ currency: "ZAR", revenue: "600", cost: "10", costCurrency: "USD", margin: null });
    expect(r.lines[0]!.unavailableReason).toMatch(/not comparable without an exchange rate/);
    expect(r.totalsByCurrency[0]).toMatchObject({ currency: "ZAR", revenue: "600", revenueWithKnownCost: "0", margin: "0", marginPercent: null, linesWithoutMargin: 1 });
  });

  it("needs both invoice and cost visibility, and valid dates", async () => {
    const w = await world("ip-caps");
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "ip-ops", [w.org.branchId]);
    const prod = await sessionWithRole(w.owner, w.org.organizationId, "PRODUCTION_MANAGER", "ip-prod", [w.org.branchId]);
    await expect(getInvoicedProfitability(prod)).rejects.toBeInstanceOf(ForbiddenError); // cost:read but no invoice:read
    expect((await getInvoicedProfitability(ops, { from: today, to: today })).lines).toEqual([]); // ops has both
    await expect(getInvoicedProfitability(w.owner, { from: "2026-02-30" })).rejects.toBeInstanceOf(ValidationError);
    await expect(getInvoicedProfitability(w.owner, { from: "2026-03-01", to: "2026-02-01" })).rejects.toBeInstanceOf(ValidationError);
  });
});
