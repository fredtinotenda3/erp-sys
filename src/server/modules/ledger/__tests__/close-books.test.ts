// Closing Priority 1: period lock, year-end close / reopen, cost centres through bills, journals, reports and
// budgets, and supplier payment runs. Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createSupplier } from "../../suppliers/supplier-service";
import { createBillDraft, postBill } from "../../payables/supplier-invoice-service";
import { approvePaymentRun, createPaymentRun, executePaymentRun, proposePaymentRun, reviseOrCancelPaymentRun } from "../../payables/payment-run-service";
import { createAccount, createManualJournal, listAccounts } from "../ledger-service";
import { getBalanceSheet, getIncomeStatement, getTrialBalance } from "../ledger-reports";
import { closeYear, getBooksStatus, reopenYear, setBooksClosedThrough } from "../period-close-service";
import { createCostCentre, listCostCentres, updateCostCentre } from "../cost-centre-service";
import { approveBudget, createBudget, getBudgetVsActual } from "../../planning-finance/budget-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";

const lastYear = todayUtc().getUTCFullYear() - 1;
const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const finance = await sessionWithRole(owner, org.organizationId, "FINANCE_MANAGER", `${label}-fin`, [org.branchId]);
  const chart = await listAccounts(owner);
  const sys = (k: string) => chart.find((a) => a.systemKey === k)!;
  return { org, owner, finance, sys };
}
const journal = (s: Parameters<typeof createManualJournal>[0], date: string, lines: { accountId: string; debit?: number; credit?: number; costCentreId?: string }[], memo = "Test journal") =>
  createManualJournal(s, { clientRequestId: randomUUID(), entryDate: date, currency: "USD", memo, lines });

describe("period lock and year-end close", () => {
  it("refuses postings into a closed period, closes a year into retained earnings, and reopens it", async () => {
    const c = await setup("close");
    const rent = await createAccount(c.owner, { code: "6100", name: "Rent", type: "expense" });
    await journal(c.owner, `${lastYear}-03-15`, [{ accountId: c.sys("bank").id, debit: 1000 }, { accountId: c.sys("sales_revenue").id, credit: 1000 }], "Cash sale");
    await journal(c.owner, `${lastYear}-06-30`, [{ accountId: rent.id, debit: 300 }, { accountId: c.sys("bank").id, credit: 300 }], "Rent");

    // Lock part of last year: anything dated on or before is refused, by the database as well.
    await setBooksClosedThrough(c.finance, { closedThrough: `${lastYear}-04-30`, reason: "Q1 reviewed" });
    await expect(journal(c.owner, `${lastYear}-04-01`, [{ accountId: rent.id, debit: 1 }, { accountId: c.sys("bank").id, credit: 1 }])).rejects.toThrow(/closed through/);
    await expect(setBooksClosedThrough(c.finance, { closedThrough: `${lastYear}-01-31`, reason: "oops" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(setBooksClosedThrough(c.finance, { closedThrough: isoDate(todayUtc()), reason: "too far" })).rejects.toThrow(/past date/);
    await expect(prisma.ledgerLock.deleteMany({ where: { orgId: c.org.organizationId } })).rejects.toThrow();

    // Close the year: income and expense move to retained earnings, books locked through 31 December.
    const status = await closeYear(c.finance, { fiscalYear: lastYear });
    expect(status.closedThrough).toBe(`${lastYear}-12-31`);
    expect(status.yearCloses[0]).toMatchObject({ fiscalYear: lastYear, currency: "USD", status: "closed", netIncome: "700" });
    const bs = (await getBalanceSheet(c.owner, { asOf: `${lastYear}-12-31` })).currencies[0]!;
    expect(bs.earningsToDate).toBe("0");
    expect(bs.equity.find((e) => e.code === "3100")).toMatchObject({ balance: "700" });
    expect(bs.balanced).toBe(true);
    // The income statement still reports the year's trading.
    const is = (await getIncomeStatement(c.owner, { from: `${lastYear}-01-01`, to: `${lastYear}-12-31` })).currencies[0]!;
    expect(is.netIncome).toBe("700");
    await expect(closeYear(c.finance, { fiscalYear: lastYear })).rejects.toBeInstanceOf(ConflictError);
    await expect(closeYear(c.finance, { fiscalYear: lastYear + 1 })).rejects.toThrow(/hasn't ended/);

    // Reopen: owner only, lock moved back first; the closing entry is reversed.
    await expect(reopenYear(c.finance, { fiscalYear: lastYear, reason: "late supplier bill" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(reopenYear(c.owner, { fiscalYear: lastYear, reason: "late supplier bill" })).rejects.toThrow(/lock back/);
    await setBooksClosedThrough(c.owner, { closedThrough: `${lastYear}-11-30`, reason: "Reopen December" });
    const reopened = await reopenYear(c.owner, { fiscalYear: lastYear, reason: "late supplier bill" });
    expect(reopened.yearCloses[0]).toMatchObject({ status: "reopened" });
    expect(reopened.yearCloses[0]!.reopeningEntry).not.toBeNull();
    expect((await getBalanceSheet(c.owner, { asOf: `${lastYear}-12-31` })).currencies[0]!.earningsToDate).toBe("700");
    // A December journal now posts, and the year can be closed again with the new result.
    await journal(c.owner, `${lastYear}-12-20`, [{ accountId: rent.id, debit: 50 }, { accountId: c.sys("bank").id, credit: 50 }]);
    const again = await closeYear(c.finance, { fiscalYear: lastYear });
    expect(again.yearCloses.find((y) => y.status === "closed")!.netIncome).toBe("650");
    expect((await getTrialBalance(c.owner)).currencies[0]!.balanced).toBe(true);
    expect((await getBooksStatus(c.owner)).history.length).toBe(4);
  });
});

describe("cost centres", () => {
  it("tags bill lines and journals, filters the income statement, and drives department budgets", async () => {
    const c = await setup("cc");
    const prod = await createCostCentre(c.finance, { code: "PROD", name: "Production" });
    const admin = await createCostCentre(c.finance, { code: "ADM", name: "Administration" });
    await expect(createCostCentre(c.finance, { code: "prod", name: "dup" })).rejects.toBeInstanceOf(ConflictError);
    const supplier = await createSupplier(c.owner, { name: "Utility Co" });
    const { bill } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: (supplier as { id: string }).id, branchId: c.org.branchId, currency: "USD", supplierReference: "E-1", invoiceDate: daysAgo(1), dueDate: daysAgo(-30), lines: [
      { description: "Power — factory", quantity: 1, unitPrice: 400, costCentreId: prod.id },
      { description: "Power — office", quantity: 1, unitPrice: 100, costCentreId: admin.id },
    ] });
    await postBill(c.owner, bill.id);
    await journal(c.owner, daysAgo(1), [{ accountId: c.sys("purchases").id, debit: 25, costCentreId: prod.id }, { accountId: c.sys("bank").id, credit: 25 }]);
    const isProd = (await getIncomeStatement(c.owner, { costCentreId: prod.id })).currencies[0]!;
    expect(isProd.totalExpenses).toBe("425");
    expect((await getIncomeStatement(c.owner, { costCentreId: admin.id })).currencies[0]!.totalExpenses).toBe("100");
    expect((await getIncomeStatement(c.owner)).currencies[0]!.totalExpenses).toBe("525");

    // A department budget compares with that cost centre only.
    const months = Array.from({ length: 12 }, () => 0);
    months[todayUtc().getUTCMonth()] = 400;
    const { budget } = await createBudget(c.finance, { clientRequestId: randomUUID(), name: "Production budget", fiscalYear: todayUtc().getUTCFullYear(), currency: "USD", costCentreId: prod.id, lines: [{ accountId: c.sys("purchases").id, months }] });
    await approveBudget(c.finance, budget.id);
    const bva = await getBudgetVsActual(c.finance, budget.id);
    const line = bva.lines.find((l) => l.account.id === c.sys("purchases").id)!;
    expect(line.months[todayUtc().getUTCMonth()]).toEqual({ month: todayUtc().getUTCMonth() + 1, budget: "400", actual: "425" });
    // An organization-wide budget for the same year and currency can be approved alongside it.
    const { budget: whole } = await createBudget(c.finance, { clientRequestId: randomUUID(), name: "Company", fiscalYear: todayUtc().getUTCFullYear(), currency: "USD", lines: [{ accountId: c.sys("purchases").id, months }] });
    expect((await approveBudget(c.finance, whole.id)).status).toBe("approved");

    await updateCostCentre(c.finance, admin.id, { isActive: false });
    expect((await listCostCentres(c.owner)).map((x) => x.code)).toEqual(["PROD"]);
    await expect(journal(c.owner, daysAgo(1), [{ accountId: c.sys("purchases").id, debit: 1, costCentreId: admin.id }, { accountId: c.sys("bank").id, credit: 1 }])).rejects.toThrow(/inactive/);
    const ops = await sessionWithRole(c.owner, c.org.organizationId, "OPERATIONS_MANAGER", "cc-ops", [c.org.branchId]);
    await expect(createCostCentre(ops, { code: "X", name: "x" })).rejects.toBeInstanceOf(ForbiddenError);
  });
});

describe("payment runs", () => {
  it("prepares, approves (not by the preparer) and executes one payment per supplier, never overpaying", async () => {
    const c = await setup("run");
    const s1 = (await createSupplier(c.owner, { name: "Resin Ltd" })) as { id: string };
    const s2 = (await createSupplier(c.owner, { name: "Freight Co" })) as { id: string };
    const bill = async (supplierId: string, ref: string, amount: number, due: string) => {
      const { bill: b } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId, branchId: c.org.branchId, currency: "USD", supplierReference: ref, invoiceDate: daysAgo(20), dueDate: due, lines: [{ description: ref, quantity: 1, unitPrice: amount }] });
      return postBill(c.owner, b.id) as Promise<{ id: string }>;
    };
    const b1 = await bill(s1.id, "R-1", 500, daysAgo(2));
    const b2 = await bill(s1.id, "R-2", 200, daysAgo(-3));
    const b3 = await bill(s2.id, "F-1", 80, daysAgo(1));
    await bill(s2.id, "F-2", 999, daysAgo(-90)); // not due yet

    const proposal = await proposePaymentRun(c.finance, { branchId: c.org.branchId, currency: "USD", dueBy: daysAgo(-7) });
    expect(proposal.map((p) => p.supplierReference)).toEqual(["R-1", "F-1", "R-2"]);
    const lines = [{ supplierInvoiceId: b1.id, amount: 500 }, { supplierInvoiceId: b2.id, amount: 150 }, { supplierInvoiceId: b3.id, amount: 80 }];
    const key = randomUUID();
    const { run } = await createPaymentRun(c.finance, { clientRequestId: key, branchId: c.org.branchId, currency: "USD", method: "bank_transfer", payDate: isoDate(todayUtc()), lines });
    expect(run).toMatchObject({ runNumber: "RUN-00001", status: "draft", total: "730", supplierCount: 2 });
    expect((await createPaymentRun(c.finance, { clientRequestId: key, branchId: c.org.branchId, currency: "USD", method: "bank_transfer", payDate: isoDate(todayUtc()), lines })).replayed).toBe(true);
    // The same balance can't be scheduled twice.
    await expect(createPaymentRun(c.finance, { clientRequestId: randomUUID(), branchId: c.org.branchId, currency: "USD", method: "bank_transfer", payDate: isoDate(todayUtc()), lines: [{ supplierInvoiceId: b2.id, amount: 60 }] })).rejects.toThrow(/only 50 USD/);

    await expect(approvePaymentRun(c.finance, run.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(prisma.supplierPaymentRun.update({ where: { id: run.id }, data: { status: "approved", approvedById: c.finance.userId, approvedAt: new Date() } })).rejects.toThrow(/can't approve/);
    await approvePaymentRun(c.owner, run.id);

    const done = await executePaymentRun(c.owner, run.id);
    expect(done.status).toBe("executed");
    expect(done.lines.every((l) => l.outcome === "paid")).toBe(true);
    expect(new Set(done.lines.map((l) => l.payment?.paymentNumber)).size).toBe(2); // one payment per supplier
    expect(done.lines.find((l) => l.supplierInvoiceId === b2.id)!.openBalance).toBe("50");
    expect(done.lines.find((l) => l.supplierInvoiceId === b1.id)!.openBalance).toBe("0");
    expect((await executePaymentRun(c.owner, run.id)).status).toBe("executed"); // idempotent
    await expect(reviseOrCancelPaymentRun(c.finance, run.id, { action: "cancel", reason: "too late" })).rejects.toBeInstanceOf(ConflictError);
    const ap = (await getTrialBalance(c.owner)).currencies[0]!.lines.find((l) => l.code === "2000")!;
    expect(ap).toMatchObject({ credit: "1049" }); // 1779 billed - 730 paid
  });
});
