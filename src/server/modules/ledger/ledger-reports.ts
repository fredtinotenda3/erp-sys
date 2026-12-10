// Financial statements from the general ledger: trial balance, income statement, balance sheet, and
// one account's activity. Everything is summed from journal lines -- no stored balances.
//
//  - Per currency, always: each journal is in one currency and nothing converts, so each report is a
//    set of independent statements, one per currency (an organization trading in USD and ZiG gets two).
//  - Sign conventions: assets and expenses are debit-normal (balance = debit - credit); liabilities,
//    equity and income are credit-normal (balance = credit - debit).
//  - Year-end close (period-close-service.ts) moves a year's income and expenses to Retained earnings with a
//    'year_end' entry. The income statement leaves those entries out (it reports the year's trading); the
//    balance sheet includes them, so "Earnings to date" holds only what is not yet closed.
//  - Cost centres: the income statement can be filtered to one cost centre (lines tagged with it). A
//    cost-centre slice of a balanced ledger isn't itself balanced, so the other statements don't filter.
//  - Scope: OWNER_ADMIN sees all entries; other ledger users their branches plus organization-level
//    entries. Optional branch filter (that branch's entries only). Any subset of balanced entries is
//    itself balanced, so filtered reports still balance.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";

const D = (v: DecimalInput) => new Prisma.Decimal(v);
type AccountType = "asset" | "liability" | "equity" | "income" | "expense";
const DEBIT_NORMAL = new Set<AccountType>(["asset", "expense"]);

interface Agg {
  account_id: string;
  code: string;
  name: string;
  type: AccountType;
  currency: string;
  debit: Prisma.Decimal;
  credit: Prisma.Decimal;
}

interface Scope {
  branchFilter: string | null; // one requested branch
  branchIds: string[] | null; // null = every branch (owner)
}

function scopeOf(session: AuthenticatedSession, branchId?: string): Scope {
  if (branchId) {
    if (!z.string().uuid().safeParse(branchId).success) throw new ValidationError("Invalid branchId");
    assertBranchAccess(session, branchId);
    return { branchFilter: branchId, branchIds: null };
  }
  return { branchFilter: null, branchIds: session.role === "OWNER_ADMIN" ? null : [...session.branchIds] };
}

async function aggregate(orgId: string, scope: Scope, from: Date | null, to: Date, opts: { excludeYearEnd?: boolean; costCentreId?: string | null } = {}): Promise<Agg[]> {
  const cc = opts.costCentreId ?? null;
  const rows = await prisma.$queryRaw<Agg[]>`
    SELECT a.id AS account_id, a.code, a.name, a.type::text AS type, e.currency,
           COALESCE(sum(l.debit), 0) AS debit, COALESCE(sum(l.credit), 0) AS credit
      FROM journal_line l
      JOIN journal_entry e ON e.id = l.journal_entry_id
      JOIN ledger_account a ON a.id = l.account_id
     WHERE e.org_id = ${orgId}::uuid
       AND e.entry_date <= ${isoDate(to)}::date
       AND (${from === null} OR e.entry_date >= ${from ? isoDate(from) : null}::date)
       AND (${scope.branchFilter === null} OR e.branch_id = ${scope.branchFilter}::uuid)
       AND (${scope.branchIds === null} OR e.branch_id IS NULL OR e.branch_id = ANY(${scope.branchIds ?? []}::uuid[]))
       AND (${!opts.excludeYearEnd} OR e.source_type <> 'year_end')
       AND (${cc === null} OR l.cost_centre_id = ${cc}::uuid)
     GROUP BY a.id, a.code, a.name, a.type, e.currency
     ORDER BY e.currency, a.code`;
  return rows.map((r) => ({ ...r, currency: r.currency.trim(), debit: D(r.debit), credit: D(r.credit) }));
}

const natural = (r: Agg) => (DEBIT_NORMAL.has(r.type) ? r.debit.sub(r.credit) : r.credit.sub(r.debit));
const byCurrency = (rows: Agg[]) => {
  const m = new Map<string, Agg[]>();
  for (const r of rows) m.set(r.currency, [...(m.get(r.currency) ?? []), r]);
  return [...m.entries()].sort(([a], [b]) => a.localeCompare(b));
};
const sum = (xs: Prisma.Decimal[]) => xs.reduce((t, x) => t.add(x), ZERO);
const acctRow = (r: Agg, balance: Prisma.Decimal) => ({ accountId: r.account_id, code: r.code, name: r.name, type: r.type, balance: balance.toString() });

function parseDate(s: string | undefined, name: string, fallback: Date | null): Date | null {
  if (s === undefined || s === "") return fallback;
  const d = parseIsoDate(s);
  if (!d) throw new ValidationError(`${name} must be a real date in the format YYYY-MM-DD`);
  return d;
}

/** Every account's debits, credits and balance as of a date, per currency (debits = credits). */
export async function getTrialBalance(session: AuthenticatedSession, filter: { asOf?: string; branchId?: string } = {}) {
  assertCapability(session.role, "gl:read");
  const asOf = parseDate(filter.asOf, "asOf", todayUtc())!;
  const rows = await aggregate(session.orgId, scopeOf(session, filter.branchId), null, asOf);
  return {
    asOf: isoDate(asOf),
    currencies: byCurrency(rows).map(([currency, rs]) => {
      // Classic trial balance columns: each account's NET balance on its debit or credit side.
      const lines = rs.map((r) => {
        const net = r.debit.sub(r.credit);
        return { accountId: r.account_id, code: r.code, name: r.name, type: r.type, debit: (net.greaterThan(0) ? net : ZERO).toString(), credit: (net.lessThan(0) ? net.neg() : ZERO).toString() };
      }).filter((l) => !D(l.debit).isZero() || !D(l.credit).isZero());
      const totalDebit = sum(lines.map((l) => D(l.debit)));
      const totalCredit = sum(lines.map((l) => D(l.credit)));
      return { currency, lines, totalDebit: totalDebit.toString(), totalCredit: totalCredit.toString(), balanced: totalDebit.equals(totalCredit) };
    }),
  };
}

/** Income and expenses for a period, per currency. */
export async function getIncomeStatement(session: AuthenticatedSession, filter: { from?: string; to?: string; branchId?: string; costCentreId?: string } = {}) {
  assertCapability(session.role, "gl:read");
  const to = parseDate(filter.to, "to", todayUtc())!;
  const from = parseDate(filter.from, "from", new Date(Date.UTC(to.getUTCFullYear(), 0, 1)))!;
  if (from.getTime() > to.getTime()) throw new ValidationError("from can't be after to");
  if (filter.costCentreId && !z.string().uuid().safeParse(filter.costCentreId).success) throw new ValidationError("Invalid costCentreId");
  const rows = await aggregate(session.orgId, scopeOf(session, filter.branchId), from, to, { excludeYearEnd: true, costCentreId: filter.costCentreId ?? null });
  return {
    from: isoDate(from),
    to: isoDate(to),
    costCentreId: filter.costCentreId ?? null,
    currencies: byCurrency(rows.filter((r) => r.type === "income" || r.type === "expense")).map(([currency, rs]) => {
      const income = rs.filter((r) => r.type === "income").map((r) => ({ r, v: natural(r) })).filter((x) => !x.v.isZero());
      const expenses = rs.filter((r) => r.type === "expense").map((r) => ({ r, v: natural(r) })).filter((x) => !x.v.isZero());
      const totalIncome = sum(income.map((x) => x.v));
      const totalExpenses = sum(expenses.map((x) => x.v));
      return {
        currency,
        income: income.map((x) => acctRow(x.r, x.v)),
        expenses: expenses.map((x) => acctRow(x.r, x.v)),
        totalIncome: totalIncome.toString(),
        totalExpenses: totalExpenses.toString(),
        netIncome: totalIncome.sub(totalExpenses).toString(),
      };
    }),
  };
}

/** Assets, liabilities and equity as of a date, per currency; assets = liabilities + equity. */
export async function getBalanceSheet(session: AuthenticatedSession, filter: { asOf?: string; branchId?: string } = {}) {
  assertCapability(session.role, "gl:read");
  const asOf = parseDate(filter.asOf, "asOf", todayUtc())!;
  const rows = await aggregate(session.orgId, scopeOf(session, filter.branchId), null, asOf);
  return {
    asOf: isoDate(asOf),
    currencies: byCurrency(rows).map(([currency, rs]) => {
      const pick = (t: AccountType) => rs.filter((r) => r.type === t).map((r) => ({ r, v: natural(r) })).filter((x) => !x.v.isZero());
      const assets = pick("asset");
      const liabilities = pick("liability");
      const equity = pick("equity");
      const earnings = sum(rs.filter((r) => r.type === "income").map(natural)).sub(sum(rs.filter((r) => r.type === "expense").map(natural)));
      const totalAssets = sum(assets.map((x) => x.v));
      const totalLiabilities = sum(liabilities.map((x) => x.v));
      const totalEquity = sum(equity.map((x) => x.v)).add(earnings);
      return {
        currency,
        assets: assets.map((x) => acctRow(x.r, x.v)),
        liabilities: liabilities.map((x) => acctRow(x.r, x.v)),
        equity: equity.map((x) => acctRow(x.r, x.v)),
        earningsToDate: earnings.toString(),
        totalAssets: totalAssets.toString(),
        totalLiabilities: totalLiabilities.toString(),
        totalEquity: totalEquity.toString(),
        balanced: totalAssets.equals(totalLiabilities.add(totalEquity)),
      };
    }),
  };
}

/** One account's postings in a period with a running balance, per currency (the "ledger card"). */
export async function getAccountActivity(session: AuthenticatedSession, accountId: string, filter: { from?: string; to?: string; branchId?: string } = {}) {
  assertCapability(session.role, "gl:read");
  if (!z.string().uuid().safeParse(accountId).success) throw new NotFoundError("Account");
  const account = await prisma.ledgerAccount.findFirst({ where: { orgId: session.orgId, id: accountId } });
  if (!account) throw new NotFoundError("Account");
  const to = parseDate(filter.to, "to", todayUtc())!;
  const from = parseDate(filter.from, "from", new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1)))!;
  if (from.getTime() > to.getTime()) throw new ValidationError("from can't be after to");
  const scope = scopeOf(session, filter.branchId);
  const scopeSql = Prisma.sql`AND (${scope.branchFilter === null} OR e.branch_id = ${scope.branchFilter}::uuid)
       AND (${scope.branchIds === null} OR e.branch_id IS NULL OR e.branch_id = ANY(${scope.branchIds ?? []}::uuid[]))`;
  const opening = await prisma.$queryRaw<{ currency: string; debit: Prisma.Decimal; credit: Prisma.Decimal }[]>`
    SELECT e.currency, COALESCE(sum(l.debit), 0) AS debit, COALESCE(sum(l.credit), 0) AS credit
      FROM journal_line l JOIN journal_entry e ON e.id = l.journal_entry_id
     WHERE l.account_id = ${accountId}::uuid AND e.entry_date < ${isoDate(from)}::date ${scopeSql}
     GROUP BY e.currency`;
  const moves = await prisma.$queryRaw<{ entry_id: string; entry_number: string; entry_date: Date; currency: string; memo: string | null; source_ref: string | null; debit: Prisma.Decimal; credit: Prisma.Decimal }[]>`
    SELECT e.id AS entry_id, e.entry_number, e.entry_date, e.currency, COALESCE(l.memo, e.memo) AS memo, e.source_ref, l.debit, l.credit
      FROM journal_line l JOIN journal_entry e ON e.id = l.journal_entry_id
     WHERE l.account_id = ${accountId}::uuid AND e.entry_date BETWEEN ${isoDate(from)}::date AND ${isoDate(to)}::date ${scopeSql}
     ORDER BY e.entry_date, e.entry_number, l.line_no`;
  const debitNormal = DEBIT_NORMAL.has(account.type as AccountType);
  const signed = (dr: Prisma.Decimal, cr: Prisma.Decimal) => (debitNormal ? dr.sub(cr) : cr.sub(dr));
  const currencies = [...new Set([...opening.map((o) => o.currency.trim()), ...moves.map((m) => m.currency.trim())])].sort();
  return {
    account: { id: account.id, code: account.code, name: account.name, type: account.type, systemKey: account.systemKey },
    from: isoDate(from),
    to: isoDate(to),
    currencies: currencies.map((currency) => {
      const o = opening.find((x) => x.currency.trim() === currency);
      let running = o ? signed(D(o.debit), D(o.credit)) : ZERO;
      const openingBalance = running;
      const lines = moves.filter((m) => m.currency.trim() === currency).map((m) => {
        running = running.add(signed(D(m.debit), D(m.credit)));
        return { entryId: m.entry_id, entryNumber: m.entry_number, entryDate: isoDate(m.entry_date), memo: m.memo, sourceRef: m.source_ref, debit: D(m.debit).toString(), credit: D(m.credit).toString(), balance: running.toString() };
      });
      return { currency, openingBalance: openingBalance.toString(), lines, closingBalance: running.toString() };
    }),
  };
}
