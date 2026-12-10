// Closing the books (migration 20261214090000). See docs/GENERAL_LEDGER.md "Periods and year-end close".
//
//  - Period lock: "the books are closed through <date>". The database refuses ANY journal entry dated on or
//    before it, so every document, payment, depreciation run or manual journal that would post into a closed
//    period fails in its own transaction with a clear message. Moving the lock forward needs gl:close; moving
//    it back (reopening) is Owner-only and needs a reason. Every change is an append-only row.
//  - Year-end close (calendar year, every currency at once): for each currency, the year's income and expense
//    balances (per account and cost centre) are moved to Retained earnings by one 'year_end' entry dated
//    31 December; then the books are locked through that date. The income statement leaves 'year_end'
//    entries out, so a closed year still reports its trading; the balance sheet shows the result inside
//    Retained earnings instead of "Earnings to date".
//  - Reopening a year: Owner-only, after moving the lock back before 31 December; posts the exact reversal
//    of each closing entry (event 'reopen') and marks the close reopened. The year can then be closed again.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, ForbiddenError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";
import { ensureDefaultChart } from "./chart";
import { postSourcedEntry } from "./posting";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");

async function currentLock(db: Prisma.TransactionClient | typeof prisma, orgId: string) {
  return db.ledgerLock.findFirst({ where: { orgId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
}

export async function getBooksStatus(session: AuthenticatedSession) {
  if (!hasCapability(session.role, "gl:read") && !hasCapability(session.role, "gl:close")) assertCapability(session.role, "gl:read");
  const [lock, history, closes] = await Promise.all([
    currentLock(prisma, session.orgId),
    prisma.ledgerLock.findMany({ where: { orgId: session.orgId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 50 }),
    prisma.fiscalYearClose.findMany({ where: { orgId: session.orgId }, orderBy: [{ fiscalYear: "desc" }, { currency: "asc" }, { createdAt: "desc" }] }),
  ]);
  const users = await prisma.user.findMany({ where: { id: { in: [...history.map((h) => h.createdById), ...closes.map((c) => c.createdById)].filter((x): x is string => !!x) } }, select: { id: true, fullName: true } });
  const name = new Map(users.map((u) => [u.id, u.fullName]));
  const entries = closes.length
    ? await prisma.journalEntry.findMany({ where: { orgId: session.orgId, sourceType: "year_end", sourceId: { in: closes.map((c) => c.id) } }, select: { id: true, entryNumber: true, sourceId: true, sourceEvent: true } })
    : [];
  return {
    closedThrough: lock?.closedThrough ? isoDate(lock.closedThrough) : null,
    history: history.map((h) => ({ id: h.id, closedThrough: h.closedThrough ? isoDate(h.closedThrough) : null, reason: h.reason, by: h.createdById ? name.get(h.createdById) ?? null : null, at: h.createdAt })),
    yearCloses: closes.map((c) => ({
      id: c.id, fiscalYear: c.fiscalYear, currency: c.currency.trim(), status: c.status, netIncome: c.netIncome.toString(), closedBy: c.createdById ? name.get(c.createdById) ?? null : null, closedAt: c.createdAt,
      reopenedAt: c.reopenedAt, reopenReason: c.reopenReason,
      closingEntry: entries.find((e) => e.sourceId === c.id && e.sourceEvent === "close") ?? null,
      reopeningEntry: entries.find((e) => e.sourceId === c.id && e.sourceEvent === "reopen") ?? null,
    })),
  };
}
export type BooksStatus = Awaited<ReturnType<typeof getBooksStatus>>;

/** Locks the books through a date (or, Owner only, moves the lock back / removes it). */
export async function setBooksClosedThrough(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "gl:close");
  const parsed = z.object({ closedThrough: dateSchema.nullable(), reason: z.string().trim().min(3, "Give a reason").max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid lock", parsed.error.issues);
  const target = parsed.data.closedThrough ? parseIsoDate(parsed.data.closedThrough)! : null;
  if (target && target.getTime() >= todayUtc().getTime()) throw new ValidationError("The books can only be closed through a past date");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"ledger_lock:" + session.orgId}))`;
    const lock = await currentLock(tx, session.orgId);
    const now = lock?.closedThrough ?? null;
    const sameAsNow = (now === null && target === null) || (now !== null && target !== null && now.getTime() === target.getTime());
    if (sameAsNow) return;
    const backwards = now !== null && (target === null || target < now);
    if (backwards && session.role !== "OWNER_ADMIN") throw new ForbiddenError("Only the owner can reopen a closed period");
    await tx.ledgerLock.create({ data: { orgId: session.orgId, closedThrough: target, reason: parsed.data.reason, createdById: session.userId } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "ledger_lock", entityId: session.orgId, action: "update", beforeValue: { closedThrough: now ? isoDate(now) : null }, afterValue: { closedThrough: target ? isoDate(target) : null }, reason: parsed.data.reason });
  });
  return getBooksStatus(session);
}

/** Preview: what closing a year would move, per currency. */
export async function previewYearEnd(session: AuthenticatedSession, filter: { fiscalYear?: number } = {}) {
  assertCapability(session.role, "gl:close");
  return yearBalances(prisma, session.orgId, checkYear(filter.fiscalYear ?? NaN));
}

function checkYear(y: number) {
  if (!Number.isInteger(y) || y < 2000 || y > 2200) throw new ValidationError("Invalid year");
  if (Date.UTC(y, 11, 31) >= todayUtc().getTime()) throw new ValidationError(`${y} hasn't ended yet`);
  return y;
}

async function yearBalances(db: Prisma.TransactionClient | typeof prisma, orgId: string, year: number) {
  const rows = await db.$queryRaw<{ currency: string; account_id: string; code: string; name: string; type: string; cost_centre_id: string | null; net: Prisma.Decimal }[]>`
    SELECT e.currency, a.id AS account_id, a.code, a.name, a.type::text AS type, l.cost_centre_id, sum(l.credit - l.debit) AS net
      FROM journal_line l JOIN journal_entry e ON e.id = l.journal_entry_id JOIN ledger_account a ON a.id = l.account_id
     WHERE e.org_id = ${orgId}::uuid AND a.type::text IN ('income', 'expense')
       AND e.entry_date BETWEEN make_date(${year}, 1, 1) AND make_date(${year}, 12, 31)
     GROUP BY e.currency, a.id, a.code, a.name, a.type, l.cost_centre_id
    HAVING sum(l.credit - l.debit) <> 0
     ORDER BY e.currency, a.code`;
  const byCur = new Map<string, typeof rows>();
  for (const r of rows) byCur.set(r.currency.trim(), [...(byCur.get(r.currency.trim()) ?? []), r]);
  return [...byCur].map(([currency, rs]) => {
    const net = rs.reduce((t, r) => t.add(D(r.net)), ZERO); // credit-normal: income positive, expense negative
    return { currency, netIncome: net.toString(), accounts: rs.map((r) => ({ accountId: r.account_id, code: r.code, name: r.name, type: r.type, costCentreId: r.cost_centre_id, balance: D(r.net).toString() })) };
  });
}

/** Closes a calendar year for every currency with activity, then locks the books through 31 December. */
export async function closeYear(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "gl:close");
  const parsed = z.object({ fiscalYear: z.number().int(), reason: z.string().trim().min(3).max(500).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid year-end request", parsed.error.issues);
  const year = checkYear(parsed.data.fiscalYear);
  const yearEnd = new Date(Date.UTC(year, 11, 31));
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"ledger_lock:" + session.orgId}))`;
    const lock = await currentLock(tx, session.orgId);
    if (lock?.closedThrough && lock.closedThrough >= yearEnd) {
      const open = await tx.fiscalYearClose.count({ where: { orgId: session.orgId, fiscalYear: year, status: "closed" } });
      if (open) throw new ConflictError(`${year} is already closed`);
      throw new ConflictError(`The books are locked through ${isoDate(lock.closedThrough)}; move the lock back before closing ${year}`);
    }
    if (await tx.fiscalYearClose.count({ where: { orgId: session.orgId, fiscalYear: { gt: year }, status: "closed" } })) throw new ConflictError("A later year is already closed");
    const sys = await ensureDefaultChart(tx, session.orgId);
    const balances = await yearBalances(tx, session.orgId, year);
    for (const b of balances) {
      if (await tx.fiscalYearClose.count({ where: { orgId: session.orgId, fiscalYear: year, currency: b.currency, status: "closed" } })) throw new ConflictError(`${year} ${b.currency} is already closed`);
      const c = await tx.fiscalYearClose.create({ data: { orgId: session.orgId, fiscalYear: year, currency: b.currency, netIncome: D(b.netIncome), createdById: session.userId } });
      // Zero every income/expense balance (per cost centre); the net goes to Retained earnings.
      const lines = b.accounts.map((a) => {
        const v = D(a.balance);
        return v.greaterThan(0) ? { accountId: a.accountId, debit: v, costCentreId: a.costCentreId } : { accountId: a.accountId, credit: v.neg(), costCentreId: a.costCentreId };
      });
      const net = D(b.netIncome);
      if (!net.isZero()) lines.push(net.greaterThan(0) ? { accountId: sys.retained_earnings, credit: net, costCentreId: null } : { accountId: sys.retained_earnings, debit: net.neg(), costCentreId: null });
      await postSourcedEntry(tx, session.orgId, session.userId, { branchId: null, date: yearEnd, currency: b.currency, ref: `FY${year}`, memo: `Year-end close ${year} (${b.currency})`, lines }, { type: "year_end", id: c.id, event: "close" });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "fiscal_year_close", entityId: c.id, action: "create", afterValue: { fiscalYear: year, currency: b.currency, netIncome: b.netIncome } });
    }
    await tx.ledgerLock.create({ data: { orgId: session.orgId, closedThrough: yearEnd, reason: parsed.data.reason ?? `Year-end close ${year}`, createdById: session.userId } });
  });
  return getBooksStatus(session);
}

/** Owner only: reverses a year's closing entries (the lock must already be before 31 December). */
export async function reopenYear(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "gl:close");
  if (session.role !== "OWNER_ADMIN") throw new ForbiddenError("Only the owner can reopen a closed year");
  const parsed = z.object({ fiscalYear: z.number().int(), reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid request", parsed.error.issues);
  const year = parsed.data.fiscalYear;
  const yearEnd = new Date(Date.UTC(year, 11, 31));
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"ledger_lock:" + session.orgId}))`;
    const closes = await tx.fiscalYearClose.findMany({ where: { orgId: session.orgId, fiscalYear: year, status: "closed" } });
    if (!closes.length) throw new ConflictError(`${year} is not closed`);
    if (await tx.fiscalYearClose.count({ where: { orgId: session.orgId, fiscalYear: { gt: year }, status: "closed" } })) throw new ConflictError("Reopen the later years first");
    const lock = await currentLock(tx, session.orgId);
    if (lock?.closedThrough && lock.closedThrough >= yearEnd) throw new ConflictError(`Move the books lock back before 31 December ${year} first`);
    for (const c of closes) {
      const e = await tx.journalEntry.findFirst({ where: { orgId: session.orgId, sourceType: "year_end", sourceId: c.id, sourceEvent: "close" }, include: { lines: { orderBy: { lineNo: "asc" } } } });
      if (e) {
        await postSourcedEntry(tx, session.orgId, session.userId, {
          branchId: null, date: yearEnd, currency: c.currency.trim(), ref: `FY${year}`, memo: `Reopening ${year} (${c.currency.trim()}): ${parsed.data.reason}`,
          lines: e.lines.map((l) => ({ accountId: l.accountId, debit: l.credit, credit: l.debit, costCentreId: l.costCentreId })),
        }, { type: "year_end", id: c.id, event: "reopen" });
      }
      await tx.fiscalYearClose.update({ where: { id: c.id }, data: { status: "reopened", reopenedById: session.userId, reopenedAt: new Date(), reopenReason: parsed.data.reason } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "fiscal_year_close", entityId: c.id, action: "transition", beforeValue: { status: "closed" }, afterValue: { status: "reopened" }, reason: parsed.data.reason });
    }
  });
  return getBooksStatus(session);
}
