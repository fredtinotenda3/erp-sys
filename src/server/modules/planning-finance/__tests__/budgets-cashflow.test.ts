// Budgets (versions, approval lock, budget vs. actual from the ledger) and the cash-flow forecast (opening
// cash from the ledger, open invoices and bills by due date, planned items, committed orders shown apart).
// Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuedInvoice, pay, shippedOrder, world, daysAgo, daysAhead, confirmedOrder } from "../../receivables/__tests__/ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createAccount, listAccounts, createManualJournal } from "../../ledger/ledger-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { createBillDraft, postBill } from "../../payables/supplier-invoice-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { approveBudget, copyBudget, createBudget, deleteBudget, getBudgetVsActual, updateBudget } from "../budget-service";
import { createForecastItem, getCashForecast, occurrences, updateForecastItem } from "../cash-flow-service";

const year = todayUtc().getUTCFullYear();
const month = todayUtc().getUTCMonth() + 1;
const twelve = (v: number) => Array.from({ length: 12 }, () => v);

describe("budgets", () => {
  it("versions and locks budgets, and compares with posted ledger activity", async () => {
    const w = await world("bud");
    const chart = await listAccounts(w.owner);
    const rent = await createAccount(w.owner, { code: "6100", name: "Rent", type: "expense" });
    const sales = chart.find((a) => a.systemKey === "sales_revenue")!;
    const bank = chart.find((a) => a.systemKey === "bank")!;
    await expect(createBudget(w.owner, { clientRequestId: randomUUID(), name: "x", fiscalYear: year, currency: "USD", lines: [{ accountId: bank.id, months: twelve(1) }] })).rejects.toThrow(/income and expense/);

    const key = randomUUID();
    const { budget } = await createBudget(w.owner, { clientRequestId: key, name: `Plan ${year}`, fiscalYear: year, currency: "USD", lines: [{ accountId: sales.id, months: twelve(1000) }, { accountId: rent.id, months: twelve(300) }] });
    expect(budget).toMatchObject({ version: 1, status: "draft", totals: { income: "12000", expense: "3600", net: "8400" } });
    expect((await createBudget(w.owner, { clientRequestId: key, name: "again", fiscalYear: year, currency: "USD" })).replayed).toBe(true);
    await updateBudget(w.owner, budget.id, { lines: [{ accountId: sales.id, months: twelve(1000) }, { accountId: rent.id, months: twelve(250) }] });
    const approved = await approveBudget(w.owner, budget.id);
    expect(approved.status).toBe("approved");
    await expect(updateBudget(w.owner, budget.id, { name: "edit" })).rejects.toBeInstanceOf(ConflictError);
    await expect(prisma.budgetLine.updateMany({ where: { budgetId: budget.id }, data: { amount: 1 } })).rejects.toThrow(/locked/);

    // A new version supersedes the approved one on approval.
    const { budget: v2 } = await copyBudget(w.owner, budget.id, { clientRequestId: randomUUID() });
    expect(v2).toMatchObject({ version: 2, status: "draft", name: `Plan ${year} (v2)`, totals: { expense: "3000" } });
    await approveBudget(w.owner, v2.id);
    expect((await prisma.budget.findUnique({ where: { id: budget.id } }))!.status).toBe("superseded");
    const { budget: scratch } = await createBudget(w.owner, { clientRequestId: randomUUID(), name: "Scratch", fiscalYear: year, currency: "USD" });
    await expect(approveBudget(w.owner, scratch.id)).rejects.toThrow(/empty/);
    expect(await deleteBudget(w.owner, scratch.id)).toEqual({ deleted: true });

    // Actuals: an invoice of 100 (sales) and a 280 rent journal this month.
    await issuedInvoice(w, await shippedOrder(w, 5, 20, 5), { issueDate: isoDate(todayUtc()) });
    await createManualJournal(w.owner, { clientRequestId: randomUUID(), entryDate: isoDate(todayUtc()), currency: "USD", memo: "Rent", lines: [{ accountId: rent.id, debit: 280 }, { accountId: bank.id, credit: 280 }] });
    const bva = await getBudgetVsActual(w.owner, v2.id);
    expect(bva.throughMonth).toBe(month);
    const salesLine = bva.lines.find((l) => l.account.id === sales.id)!;
    const rentLine = bva.lines.find((l) => l.account.id === rent.id)!;
    expect(salesLine.months[month - 1]).toEqual({ month, budget: "1000", actual: "100" });
    expect(rentLine.months[month - 1]).toEqual({ month, budget: "250", actual: "280" });
    if (month < 12) expect(rentLine.months[month]!.actual).toBeNull(); // the future is unknown, not zero
    expect(rentLine.varianceToDate).toBe(String(250 * month - 280)); // favourable when spending less than budget
    // Cost of goods via purchases is unbudgeted but still shown.
    expect(bva.lines.some((l) => !l.budgeted)).toBe(bva.lines.length > 2);

    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "bud-ops", [w.org.branchId]);
    await expect(createBudget(ops, { clientRequestId: randomUUID(), name: "nope", fiscalYear: year, currency: "USD" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("cash-flow forecast", () => {
  it("expands planned items", () => {
    const d = (s: string) => new Date(`${s}T00:00:00Z`);
    expect(occurrences({ firstDate: d("2026-01-31"), recurrence: "monthly", endDate: null }, d("2026-01-01"), d("2026-04-30")).map(isoDate)).toEqual(["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30"]);
    expect(occurrences({ firstDate: d("2026-01-05"), recurrence: "weekly", endDate: d("2026-01-20") }, d("2026-01-10"), d("2026-02-28")).map(isoDate)).toEqual(["2026-01-12", "2026-01-19"]);
    expect(occurrences({ firstDate: d("2025-12-01"), recurrence: "none", endDate: null }, d("2026-01-01"), d("2026-02-01"))).toEqual([]);
  });

  it("projects weekly cash per currency from the ledger, open documents and planned items", async () => {
    const w = await world("cf");
    // Opening cash: a 60 USD receipt into the bank.
    const overdue = await issuedInvoice(w, await shippedOrder(w, 5, 20, 5), { issueDate: daysAgo(40), dueDate: daysAgo(10) }); // 100, overdue
    await pay(w, 60, { allocations: [{ invoiceId: overdue.id, amount: 60 }] });
    await issuedInvoice(w, await shippedOrder(w, 3, 10, 3), { issueDate: daysAgo(1), dueDate: daysAhead(15) }); // 30, week 3
    await issuedInvoice(w, await shippedOrder(w, 2, 10, 2), { issueDate: daysAgo(1), dueDate: daysAhead(200) }); // beyond horizon
    const supplier: any = await createSupplier(w.owner, { name: "Landlord" });
    const { bill } = await createBillDraft(w.owner, { clientRequestId: randomUUID(), supplierId: supplier.id, branchId: w.org.branchId, currency: "USD", supplierReference: "R-1", invoiceDate: daysAgo(2), dueDate: daysAhead(3), lines: [{ description: "Rent", quantity: 1, unitPrice: 500 }] });
    await postBill(w.owner, bill.id);
    const payroll = await createForecastItem(w.owner, { currency: "USD", direction: "out", description: "Payroll", amount: 200, firstDate: daysAhead(8), recurrence: "weekly", endDate: daysAhead(22) });
    await createForecastItem(w.owner, { currency: "ZAR", direction: "in", description: "Grant", amount: 1000, firstDate: daysAhead(1) });
    await confirmedOrder(w, [{ qty: 4, price: 25 }]); // committed, not invoiced: 100

    const f = await getCashForecast(w.owner);
    expect(f.weeks).toBe(13);
    expect(f.currencies.map((c) => c.currency)).toEqual(["USD", "ZAR"]);
    const usd = f.currencies[0]!;
    expect(usd.openingBalance).toBe("60");
    expect(usd.weeks[0]).toMatchObject({ receipts: "40", overdueReceipts: "40", payments: "500", plannedOut: "0", closing: "-400" });
    expect(usd.weeks[1]).toMatchObject({ plannedOut: "200", closing: "-600" });
    expect(usd.weeks[2]).toMatchObject({ receipts: "30", plannedOut: "200", closing: "-770" });
    expect(usd.weeks[3]).toMatchObject({ plannedOut: "200", closing: "-970" });
    expect(usd.weeks[4]).toMatchObject({ plannedOut: "0" }); // the payroll item ended
    expect(usd.lowest).toMatchObject({ balance: "-970", negative: true });
    expect(usd.outsideWeeks.uninvoicedSalesOrders).toEqual({ amount: "100", orders: 1 });
    expect(f.currencies[1]).toMatchObject({ currency: "ZAR", openingBalance: "0", closingBalance: "1000" });

    await updateForecastItem(w.owner, payroll.id, { isActive: false });
    expect((await getCashForecast(w.owner, { currency: "USD" })).currencies[0]!.weeks[1]!.plannedOut).toBe("0");
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "cf-ops", [w.org.branchId]);
    await expect(getCashForecast(ops)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
