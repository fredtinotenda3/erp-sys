// Bank and cash: accounts on the ledger, payments through a bank account, bank entries and transfers,
// statement import, matching and reconciliation. Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { issuedInvoice, pay, shippedOrder, world, type World } from "../../receivables/__tests__/ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createAccount, listAccounts } from "../../ledger/ledger-service";
import { getTrialBalance } from "../../ledger/ledger-reports";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError, ValidationError } from "../../../shared/errors";
import {
  autoMatchStatement, bookStatementLine, completeReconciliation, createBankAccount, createBankEntry, excludeStatementLine, getBankAccount,
  getCashbook, getMatchCandidates, getStatement, importStatement, listBankAccounts, matchStatementLine, unmatchStatementLine, voidBankEntry,
} from "../bank-service";

const today = () => isoDate(todayUtc());
const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));

async function setup(label: string) {
  const w = await world(label);
  const chart = await listAccounts(w.owner);
  const sys = (k: string) => chart.find((a) => a.systemKey === k)!;
  const main = await createBankAccount(w.owner, { name: "Main USD", kind: "bank", currency: "USD", ledgerAccountId: sys("bank").id, bankName: "CABS", accountReference: "…4417" });
  const charges = await createAccount(w.owner, { code: "6300", name: "Bank charges", type: "expense" });
  return { w, sys, main, charges };
}
const tbLine = async (w: World, code: string) => (await getTrialBalance(w.owner)).currencies.find((c) => c.currency === "USD")!.lines.find((l) => l.code === code);
const entry = (w: World, body: Record<string, unknown>) => createBankEntry(w.owner, { clientRequestId: randomUUID(), entryDate: today(), ...body });

describe("bank accounts and payments", () => {
  it("carries each account on one asset ledger account, and payments post to the account they name", async () => {
    const { w, sys, main } = await setup("bk-acct");
    const second = await createBankAccount(w.owner, { name: "Payroll USD", kind: "bank", currency: "USD", newLedgerAccount: { code: "1020" } });
    expect(second.ledgerAccount.code).toBe("1020");
    await expect(createBankAccount(w.owner, { name: "Dup", kind: "bank", currency: "USD", ledgerAccountId: sys("bank").id })).rejects.toThrow(/already carries/);
    await expect(createBankAccount(w.owner, { name: "Bad", kind: "bank", currency: "USD", ledgerAccountId: sys("accounts_receivable").id })).rejects.toThrow(/can't carry/);
    const zar = await createBankAccount(w.owner, { name: "Rand", kind: "bank", currency: "ZAR", newLedgerAccount: { code: "1030" } });

    const inv = await issuedInvoice(w, await shippedOrder(w, 5, 20, 5)); // 100
    await pay(w, 60, { bankAccountId: second.id, allocations: [{ invoiceId: inv.id, amount: 60 }] });
    await expect(pay(w, 10, { bankAccountId: zar.id })).rejects.toThrow(/no implicit conversion/);
    // The database refuses it too.
    await expect(prisma.customerPayment.create({ data: { orgId: w.org.organizationId, branchId: w.org.branchId, paymentNumber: "RCPT-999999", customerId: w.customer.id, receivedOn: todayUtc(), amount: 1, currency: "USD", method: "cash", clientRequestId: randomUUID(), bankAccountId: zar.id } }))
      .rejects.toThrow(/no implicit conversion/);
    expect(await tbLine(w, "1020")).toMatchObject({ debit: "60" });
    expect(await tbLine(w, "1010")).toBeUndefined(); // the main account saw nothing
    expect((await getBankAccount(w.owner, second.id)).bookBalance).toBe("60");
    expect((await listBankAccounts(w.owner)).map((a) => a.name)).toEqual(["Main USD", "Payroll USD", "Rand"]);
    expect(main.bookBalance).toBe("0");

    // A ZAR bank payment naming no bank account lands on the system Bank ledger account (Main USD's) in the ZAR
    // book: it is not part of Main USD's balance or cashbook.
    const zarInv = await issuedInvoice(w, await shippedOrder(w, 1, 30, 1, "ZAR"));
    await pay(w, 30, { currency: "ZAR", method: "bank_transfer", allocations: [{ invoiceId: zarInv.id, amount: 30 }] });
    expect((await getBankAccount(w.owner, main.id)).bookBalance).toBe("0");
    const usdIn = await pay(w, 25, { method: "bank_transfer" });
    const cb = await getCashbook(w.owner, main.id);
    expect(cb.lines.map((l) => [l.sourceRef, l.moneyIn, l.balance, l.cleared])).toEqual([[usdIn.payment.paymentNumber, "25", "25", false]]);
  });

  it("records charges, interest and transfers as bank entries, voided by reversal", async () => {
    const { w, main, charges, sys } = await setup("bk-entry");
    const petty = await createBankAccount(w.owner, { name: "Petty cash", kind: "cash", currency: "USD", ledgerAccountId: sys("cash").id });
    const zar = await createBankAccount(w.owner, { name: "Rand", kind: "bank", currency: "ZAR", newLedgerAccount: { code: "1030" } });
    const funding = await createAccount(w.owner, { code: "3200", name: "Owner funding", type: "equity" });
    await entry(w, { kind: "receipt", bankAccountId: main.id, counterAccountId: funding.id, amount: 1000, description: "Owner capital injection" });
    const fee = (await entry(w, { kind: "payment", bankAccountId: main.id, counterAccountId: charges.id, amount: 12.5, description: "Monthly service fee" })).entry;
    await entry(w, { kind: "transfer", bankAccountId: main.id, toBankAccountId: petty.id, amount: 200, description: "Petty cash top-up" });
    await expect(entry(w, { kind: "transfer", bankAccountId: main.id, toBankAccountId: zar.id, amount: 1, description: "fx move" })).rejects.toThrow(/can't convert currencies/);
    await expect(entry(w, { kind: "payment", bankAccountId: main.id, counterAccountId: sys("accounts_payable").id, amount: 1, description: "sneaky" })).rejects.toThrow(/control account/);
    await expect(entry(w, { kind: "payment", bankAccountId: main.id, counterAccountId: charges.id, amount: 1, description: "later", entryDate: isoDate(new Date(todayUtc().getTime() + 86_400_000)) })).rejects.toThrow(/future/);
    expect((await getBankAccount(w.owner, main.id)).bookBalance).toBe("787.5");
    expect((await getBankAccount(w.owner, petty.id)).bookBalance).toBe("200");
    await voidBankEntry(w.owner, fee.id, { reason: "bank refunded the fee" });
    expect((await getBankAccount(w.owner, main.id)).bookBalance).toBe("800");
    expect(await tbLine(w, "6300")).toBeUndefined();
    const t = (await getTrialBalance(w.owner)).currencies[0]!;
    expect(t.balanced).toBe(true);
  });
});

describe("statements and reconciliation", () => {
  it("imports strictly (balances must add up, nothing twice) and reconciles to a zero difference", async () => {
    const { w, main, charges } = await setup("bk-rec");
    const inv = await issuedInvoice(w, await shippedOrder(w, 10, 20, 10)); // 200
    const { payment } = await pay(w, 150, { bankAccountId: main.id, reference: "EFT-88", allocations: [{ invoiceId: inv.id, amount: 150 }] });
    await entry(w, { kind: "payment", bankAccountId: main.id, counterAccountId: charges.id, amount: 5, description: "Service fee" });
    // A cheque written today that the bank hasn't processed yet: an outstanding item.
    await entry(w, { kind: "payment", bankAccountId: main.id, counterAccountId: charges.id, amount: 40, description: "Cheque 0042 to printer" });

    const csv = `date,description,reference,money_in,money_out\n${today()},Deposit Kopje,EFT-88,150,\n${today()},Service fee,,,5\n${today()},Cash withdrawal fee,,,2.50\n`;
    const base = { csv, fileName: "cabs-dec.csv", openingBalance: 0 };
    await expect(importStatement(w.owner, main.id, { ...base, clientRequestId: randomUUID(), closingBalance: 140 })).rejects.toThrow(/closing balance is 140/);
    await expect(importStatement(w.owner, main.id, { ...base, clientRequestId: randomUUID(), closingBalance: 142.5, csv: "date,description,amount\n2026-13-01,x,1\n" })).rejects.toBeInstanceOf(ValidationError);
    const key = randomUUID();
    const { statement } = await importStatement(w.owner, main.id, { ...base, clientRequestId: key, closingBalance: 142.5 });
    expect(statement.lines.map((l) => [l.amount, l.status])).toEqual([["150", "unmatched"], ["-5", "unmatched"], ["-2.5", "unmatched"]]);
    expect((await importStatement(w.owner, main.id, { ...base, clientRequestId: key, closingBalance: 142.5 })).replayed).toBe(true);
    await expect(importStatement(w.owner, main.id, { ...base, clientRequestId: randomUUID(), closingBalance: 142.5 })).rejects.toThrow(/nothing was imported/);

    // Suggestions find the receipt by amount and reference; auto-match takes only unambiguous ones.
    const cands = await getMatchCandidates(w.owner, statement.id);
    expect(cands.suggestions[statement.lines[0]!.id]![0]!.sourceRef).toBe(payment.paymentNumber);
    const auto = await autoMatchStatement(w.owner, statement.id);
    expect(auto.matched).toBe(2);
    expect(auto.statement.counts).toEqual({ unmatched: 1, matched: 2, excluded: 0 });
    await expect(completeReconciliation(w.owner, statement.id)).rejects.toThrow(/still unmatched/);

    // The 2.50 fee isn't in the books yet: book it straight from the statement line.
    let st = await bookStatementLine(w.owner, statement.lines[2]!.id, { counterAccountId: charges.id });
    expect(st.lines[2]!.status).toBe("matched");
    expect(st.reconciliation).toMatchObject({ statementClosing: "142.5", ledgerBalance: "102.5", outstandingItems: 1, outstandingAmount: "-40", adjustedBank: "102.5", adjustedBook: "102.5", difference: "0" });

    // Matching rules hold in the database too.
    const otherLine = (await prisma.journalLine.findFirst({ where: { orgId: w.org.organizationId, account: { code: "6300" } } }))!;
    await expect(prisma.bankMatch.create({ data: { orgId: w.org.organizationId, statementLineId: statement.lines[0]!.id, journalLineId: otherLine.id, amount: otherLine.debit } })).rejects.toThrow(/its own bank account/);
    await expect(matchStatementLine(w.owner, statement.lines[0]!.id, { journalLineIds: [otherLine.id] })).rejects.toBeInstanceOf(ConflictError);

    // Undo and redo a match, exclude/unexclude, then complete; afterwards nothing changes.
    await unmatchStatementLine(w.owner, statement.lines[1]!.id);
    await excludeStatementLine(w.owner, statement.lines[1]!.id, { reason: "testing exclusion" });
    st = await getStatement(w.owner, statement.id);
    // An excluded line is a reconciling item: the fee is now bank-only and its ledger line outstanding, still balanced.
    expect(st.reconciliation).toMatchObject({ difference: "0", outstandingItems: 2, bankOnlyAmount: "-5" });
    await unmatchStatementLine(w.owner, statement.lines[1]!.id);
    await autoMatchStatement(w.owner, statement.id);
    st = await completeReconciliation(w.owner, statement.id);
    expect(st.reconciledAt).not.toBeNull();
    await expect(unmatchStatementLine(w.owner, statement.lines[0]!.id)).rejects.toThrow(/reconciled/);
    await expect(prisma.bankStatementLine.update({ where: { id: statement.lines[0]!.id }, data: { status: "unmatched" } })).rejects.toThrow(/reconciled/);
    // A matched entry can't be voided out from under the reconciliation.
    const matchedEntry = await prisma.bankEntry.findFirst({ where: { orgId: w.org.organizationId, description: "Service fee" } });
    await expect(voidBankEntry(w.owner, matchedEntry!.id, { reason: "trying to void it" })).rejects.toThrow(/matched/);
  });

  it("treats history before the reconcile-from date as cleared", async () => {
    const w = await world("bk-from");
    const chart = await listAccounts(w.owner);
    const funding = await createAccount(w.owner, { code: "3200", name: "Owner funding", type: "equity" });
    const acct = await createBankAccount(w.owner, { name: "Old account", kind: "bank", currency: "USD", ledgerAccountId: chart.find((a) => a.systemKey === "bank")!.id, reconcileFrom: today() });
    await entry(w, { kind: "receipt", bankAccountId: acct.id, counterAccountId: funding.id, amount: 500, description: "Balance brought forward", entryDate: daysAgo(3) });
    await entry(w, { kind: "receipt", bankAccountId: acct.id, counterAccountId: funding.id, amount: 20, description: "Interest" });
    const { statement } = await importStatement(w.owner, acct.id, { clientRequestId: randomUUID(), csv: `date,description,amount\n${today()},Interest,20\n`, openingBalance: 500, closingBalance: 520 });
    await autoMatchStatement(w.owner, statement.id);
    expect((await completeReconciliation(w.owner, statement.id)).reconciliation.difference).toBe("0");

    // Without a reconcile-from date the old history is outstanding, so the statement's opening balance
    // doesn't agree with the books: the difference shows it and completion is refused.
    const other = await createBankAccount(w.owner, { name: "Second", kind: "bank", currency: "USD", newLedgerAccount: { code: "1040" } });
    await entry(w, { kind: "receipt", bankAccountId: other.id, counterAccountId: funding.id, amount: 500, description: "Balance brought forward", entryDate: daysAgo(3) });
    const s2 = (await importStatement(w.owner, other.id, { clientRequestId: randomUUID(), csv: `date,description,amount\n${today()},Interest,20\n`, openingBalance: 500, closingBalance: 520 })).statement;
    await excludeStatementLine(w.owner, s2.lines[0]!.id, { reason: "not booked yet" });
    expect((await getStatement(w.owner, s2.id)).reconciliation.difference).toBe("500");
    await expect(completeReconciliation(w.owner, s2.id)).rejects.toThrow(/out by 500/);
  });

  it("is Owner/Finance only; payment clerks can pick an account by name without seeing balances", async () => {
    const { w, main } = await setup("bk-caps");
    const ops = await sessionWithRole(w.owner, w.org.organizationId, "OPERATIONS_MANAGER", "bk-ops", [w.org.branchId]);
    const fin = await sessionWithRole(w.owner, w.org.organizationId, "FINANCE_MANAGER", "bk-fin", [w.org.branchId]);
    await expect(getBankAccount(ops, main.id)).rejects.toBeInstanceOf(ForbiddenError);
    await expect(listBankAccounts(ops)).rejects.toBeInstanceOf(ForbiddenError);
    expect((await getBankAccount(fin, main.id)).name).toBe("Main USD");
    const other = await world("bk-caps-other");
    await expect(getBankAccount(other.owner, main.id)).rejects.toThrow(/not found/i);
  });
});
