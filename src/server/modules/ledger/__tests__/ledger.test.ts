// General ledger: automatic postings from receivables, statements per currency, manual journals and
// their reversal, the database's own guarantees, the backfill and the chart rules. Real PostgreSQL.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuedInvoice, pay, shippedOrder, world, type World } from "../../receivables/__tests__/ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createCreditNoteDraft, issueCreditNote } from "../../receivables/credit-note-service";
import { createRefundDraft, recordRefund } from "../../receivables/customer-credit-service";
import { createInvoiceDraft } from "../../receivables/invoice-service";
import { getArAging } from "../../receivables/ar-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError, ValidationError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import {
  countUnpostedDocuments, createAccount, createManualJournal, getJournal, listAccounts, listJournals, postMissingJournals, reverseJournal, updateAccount,
} from "../ledger-service";
import { getAccountActivity, getBalanceSheet, getIncomeStatement, getTrialBalance } from "../ledger-reports";

const today = () => isoDate(todayUtc());
const acct = async (w: World, key: string) => (await prisma.ledgerAccount.findFirst({ where: { orgId: w.org.organizationId, systemKey: key } }))!;
const usd = <T extends { currency: string }>(r: { currencies: T[] }) => r.currencies.find((c) => c.currency === "USD")!;

describe("automatic postings from receivables", () => {
  it("keeps the AR control account equal to the receivables sub-ledger, and the statements balanced", async () => {
    const w = await world("gl-ar");
    const a = await issuedInvoice(w, await shippedOrder(w, 10, 20, 10)); // 200
    await issuedInvoice(w, await shippedOrder(w, 5, 20, 5)); // 100, left open
    await pay(w, 150, { allocations: [{ invoiceId: a.id, amount: 150 }] });
    const { creditNote } = await createCreditNoteDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: a.id, reason: "three faulty units", lines: [{ invoiceLineId: a.lines[0].id, quantity: 3 }] });
    await issueCreditNote(w.owner, creditNote.id); // A: 200 - 60 - 150 = 10 in credit
    const { refund } = await createRefundDraft(w.owner, { clientRequestId: randomUUID(), invoiceId: a.id, amount: 10, method: "bank_transfer" });
    await recordRefund(w.owner, refund.id);

    const t = usd(await getTrialBalance(w.owner));
    const by = (code: string) => t.lines.find((l) => l.code === code);
    expect(by("1100")).toMatchObject({ debit: "100", credit: "0" }); // AR = invoice B still owed
    expect(by("1010")).toMatchObject({ debit: "140" }); // bank: 150 in, 10 refunded
    expect(by("4000")).toMatchObject({ credit: "240" }); // sales 300 - 60 credited
    expect(t).toMatchObject({ totalDebit: "240", totalCredit: "240", balanced: true });
    // The control account equals the AR aging.
    expect((await getArAging(w.owner)).totalsByCurrency[0]).toMatchObject({ outstanding: "100", unapplied: "0" });

    const is = usd(await getIncomeStatement(w.owner, { from: today(), to: today() }));
    expect(is).toMatchObject({ totalIncome: "240", totalExpenses: "0", netIncome: "240" });
    const bs = usd(await getBalanceSheet(w.owner));
    expect(bs).toMatchObject({ totalAssets: "240", totalLiabilities: "0", earningsToDate: "240", totalEquity: "240", balanced: true });

    const card = usd(await getAccountActivity(w.owner, (await acct(w, "accounts_receivable")).id, { from: today(), to: today() }));
    expect(card).toMatchObject({ openingBalance: "0", closingBalance: "100" });
    expect(card.lines.map((l: any) => l.sourceRef)).toEqual(expect.arrayContaining([a.invoiceNumber, "RF-000001"]));
    // Every automatic entry links back to its document.
    const journals = await listJournals(w.owner, { sourceType: "invoice" });
    expect(journals.rows.every((j) => j.sourceLink?.startsWith("/invoices/"))).toBe(true);
  });

  it("never adds currencies together: each currency gets its own statements", async () => {
    const w = await world("gl-fx");
    await issuedInvoice(w, await shippedOrder(w, 2, 50, 2)); // USD 100
    await issuedInvoice(w, await shippedOrder(w, 1, 300, 1, "ZAR")); // ZAR 300
    const t = await getTrialBalance(w.owner);
    expect(t.currencies.map((c) => [c.currency, c.totalDebit])).toEqual([["USD", "100"], ["ZAR", "300"]]);
    expect(t.currencies.every((c) => c.balanced)).toBe(true);
  });
});

describe("manual journals", () => {
  it("must balance, keep off the control accounts, and are corrected by one reversal", async () => {
    const w = await world("gl-manual");
    const rent = await createAccount(w.owner, { code: "6200", name: "Rent", type: "expense" });
    const bank = await acct(w, "bank");
    const base = { currency: "USD", entryDate: today(), memo: "December rent" };
    await expect(createManualJournal(w.owner, { ...base, clientRequestId: randomUUID(), lines: [{ accountId: rent.id, debit: 500 }, { accountId: bank.id, credit: 499 }] })).rejects.toThrow(/doesn't balance/);
    await expect(createManualJournal(w.owner, { ...base, clientRequestId: randomUUID(), lines: [{ accountId: rent.id, debit: 500, credit: 500 }, { accountId: bank.id, credit: 500 }] })).rejects.toBeInstanceOf(ValidationError);
    await expect(createManualJournal(w.owner, { ...base, clientRequestId: randomUUID(), entryDate: isoDate(new Date(todayUtc().getTime() + 86_400_000)), lines: [{ accountId: rent.id, debit: 1 }, { accountId: bank.id, credit: 1 }] })).rejects.toThrow(/future/);
    await expect(createManualJournal(w.owner, { ...base, clientRequestId: randomUUID(), lines: [{ accountId: rent.id, debit: 1.005 }, { accountId: bank.id, credit: 1.005 }] })).rejects.toThrow(/decimal places/);
    const ar = await acct(w, "accounts_receivable");
    await expect(createManualJournal(w.owner, { ...base, clientRequestId: randomUUID(), lines: [{ accountId: ar.id, debit: 5 }, { accountId: bank.id, credit: 5 }] })).rejects.toThrow(/control account/);

    const key = randomUUID();
    const { journal } = await createManualJournal(w.owner, { ...base, clientRequestId: key, lines: [{ accountId: rent.id, debit: 500, memo: "Unit 4" }, { accountId: bank.id, credit: 500 }] });
    expect(journal).toMatchObject({ entryNumber: "JE-000001", sourceType: "manual", total: "500", reversedBy: null });
    expect((await createManualJournal(w.owner, { ...base, clientRequestId: key, lines: [{ accountId: rent.id, debit: 500 }, { accountId: bank.id, credit: 500 }] })).replayed).toBe(true);
    expect(usd(await getIncomeStatement(w.owner, { from: today(), to: today() }))).toMatchObject({ totalExpenses: "500", netIncome: "-500" });

    await expect(reverseJournal(w.owner, journal.id, { reason: "no" })).rejects.toBeInstanceOf(ValidationError);
    const rev = await reverseJournal(w.owner, journal.id, { reason: "posted to the wrong month" });
    expect(rev).toMatchObject({ entryNumber: "JE-000002", reverses: { id: journal.id } });
    expect((await reverseJournal(w.owner, journal.id, { reason: "posted to the wrong month" })).id).toBe(rev.id); // idempotent
    await expect(reverseJournal(w.owner, rev.id, { reason: "undo the undo" })).rejects.toBeInstanceOf(ConflictError);
    expect(await getJournal(w.owner, journal.id)).toMatchObject({ reversedBy: { id: rev.id } });
    expect(usd(await getTrialBalance(w.owner)).lines).toEqual([]);

    // Automatic entries are reversed by voiding their document, never by hand.
    const inv = await issuedInvoice(w, await shippedOrder(w, 1, 10, 1));
    const auto = (await listJournals(w.owner, { sourceType: "invoice" })).rows[0]!;
    expect(auto.sourceRef).toBe(inv.invoiceNumber);
    await expect(reverseJournal(w.owner, auto.id, { reason: "trying it anyway" })).rejects.toThrow(/voiding its document/);
  });

  it("the database itself refuses unbalanced, edited, deleted or control-account entries", async () => {
    const w = await world("gl-db");
    await listAccounts(w.owner); // creates the system accounts
    const bank = await acct(w, "bank");
    const cash = await acct(w, "cash");
    const ar = await acct(w, "accounts_receivable");
    const org = w.org.organizationId;
    const entry = (n: string) => ({ orgId: org, entryNumber: n, entryDate: todayUtc(), currency: "USD", sourceType: "manual", memo: "direct" });
    await expect(prisma.$transaction(async (tx) => {
      const e = await tx.journalEntry.create({ data: entry("JE-900001") });
      await tx.journalLine.createMany({ data: [{ orgId: org, journalEntryId: e.id, lineNo: 1, accountId: bank.id, debit: 10 }, { orgId: org, journalEntryId: e.id, lineNo: 2, accountId: cash.id, credit: 9 }] });
    })).rejects.toThrow(/not balanced/);
    await expect(prisma.$transaction(async (tx) => {
      const e = await tx.journalEntry.create({ data: entry("JE-900002") });
      await tx.journalLine.createMany({ data: [{ orgId: org, journalEntryId: e.id, lineNo: 1, accountId: ar.id, debit: 10 }, { orgId: org, journalEntryId: e.id, lineNo: 2, accountId: cash.id, credit: 10 }] });
    })).rejects.toThrow(/control account/);
    const ok = await prisma.$transaction(async (tx) => {
      const e = await tx.journalEntry.create({ data: entry("JE-900003") });
      await tx.journalLine.createMany({ data: [{ orgId: org, journalEntryId: e.id, lineNo: 1, accountId: bank.id, debit: 10 }, { orgId: org, journalEntryId: e.id, lineNo: 2, accountId: cash.id, credit: 10 }] });
      return e;
    });
    await expect(prisma.journalEntry.update({ where: { id: ok.id }, data: { memo: "edited" } })).rejects.toThrow();
    await expect(prisma.journalLine.updateMany({ where: { journalEntryId: ok.id }, data: { debit: 11 } })).rejects.toThrow();
    await expect(prisma.journalEntry.delete({ where: { id: ok.id } })).rejects.toThrow();
  });

  it("is Owner/Finance only, organization- and branch-scoped", async () => {
    const w = await world("gl-caps");
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "gl-ops", [w.org.branchId]);
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "gl-fin", [w.org.branchId]);
    await expect(getTrialBalance(ops)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(createManualJournal(ops, {})).rejects.toBeInstanceOf(ForbiddenError);
    await issuedInvoice(w, await shippedOrder(w, 1, 10, 1));
    expect(usd(await getTrialBalance(fin)).totalDebit).toBe("10");
    const other = await world("gl-caps-other");
    expect((await getTrialBalance(other.owner)).currencies).toEqual([]);
  });
});

describe("chart of accounts and backfill", () => {
  it("creates the system accounts once, protects them, and keeps an account's meaning once used", async () => {
    const w = await world("gl-chart");
    const [a1, a2] = await Promise.all([listAccounts(w.owner), listAccounts(w.owner)]);
    expect(a1.filter((a) => a.systemKey)).toHaveLength(10);
    expect(a2.filter((a) => a.systemKey)).toHaveLength(10);
    await expect(createAccount(w.owner, { code: "1000", name: "Petty cash", type: "asset" })).rejects.toThrow(/already used/);
    const bank = await acct(w, "bank");
    await expect(updateAccount(w.owner, bank.id, { isActive: false })).rejects.toThrow(/can't be deactivated/);
    await expect(updateAccount(w.owner, bank.id, { type: "expense" })).rejects.toBeInstanceOf(ConflictError);
    expect(await updateAccount(w.owner, bank.id, { code: "1011", name: "Bank — main account" })).toMatchObject({ code: "1011", systemKey: "bank" });
    const misc = await createAccount(w.owner, { code: "6900", name: "Sundry", type: "expense" });
    await createManualJournal(w.owner, { clientRequestId: randomUUID(), entryDate: today(), currency: "USD", memo: "sundry", lines: [{ accountId: misc.id, debit: 1 }, { accountId: bank.id, credit: 1 }] });
    await expect(updateAccount(w.owner, misc.id, { type: "asset" })).rejects.toThrow(/has postings/);
    await updateAccount(w.owner, misc.id, { isActive: false });
    await expect(createManualJournal(w.owner, { clientRequestId: randomUUID(), entryDate: today(), currency: "USD", memo: "sundry", lines: [{ accountId: misc.id, debit: 1 }, { accountId: bank.id, credit: 1 }] })).rejects.toThrow(/inactive/);
  });

  it("posts documents committed before the ledger existed, oldest first, exactly once", async () => {
    const w = await world("gl-backfill");
    // An invoice issued without the ledger (as on a database upgraded from before it): bypass the service.
    const order = await shippedOrder(w, 4, 25, 4);
    const { invoice } = await createInvoiceDraft(w.owner, { clientRequestId: randomUUID(), salesOrderId: order.id });
    await prisma.invoice.update({ where: { id: invoice.id }, data: { status: "issued", invoiceNumber: "INV-000001", issueDate: todayUtc(), dueDate: todayUtc(), issuedAt: new Date() } });
    expect(await countUnpostedDocuments(w.owner)).toEqual({ pending: 1 });
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "gl-bf-fin", [w.org.branchId]);
    const first = await postMissingJournals(fin);
    expect(first).toMatchObject({ documents: 1, entries: 1, remaining: 0 });
    expect(await postMissingJournals(fin)).toMatchObject({ documents: 0, entries: 0, remaining: 0 });
    expect(usd(await getTrialBalance(w.owner))).toMatchObject({ totalDebit: "100", balanced: true });
  });
});
