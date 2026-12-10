// Bank and cash management (core, industry-agnostic; migration 20261213090000). See docs/BANK_AND_CASH.md.
//
//  - A bank account (or cash box) is carried on ONE asset ledger account; its book balance IS that ledger
//    account's balance, and its cashbook is that account's postings. Nothing is stored twice.
//  - Bank entries record money in/out that no other document records, and transfers between accounts of
//    the same currency; each posts to the ledger in its own transaction and is voided by reversal.
//  - Statements are imported (CSV) with their opening and closing balances; opening + lines must equal
//    closing, and a transaction already imported into the account is refused, never silently skipped.
//  - Reconciliation matches each statement line to ledger lines of the bank's ledger account for exactly
//    its amount (one line to one or several ledger lines), or excludes it with a reason, or books it as a
//    bank entry. A statement is reconciled when every line is matched or excluded and
//        adjusted bank (closing + outstanding ledger items)  =  adjusted book (ledger balance + bank-only items)
//    where outstanding = ledger items up to the statement end not yet cleared by any statement (items before
//    the account's reconcile-from date count as cleared). Statements are reconciled in date order; a
//    reconciled statement and its matches never change.
//  - Money is per currency; nothing converts. Visibility: bank users (Owner, Finance) see accounts with no
//    branch or in their branches.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";
import { ensureDefaultChart } from "../ledger/chart";
import { postLedgerForDocument } from "../ledger/posting";
import { CsvError, parseCsv } from "../import/csv-parse";

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");
const MATCH_WINDOW_DAYS = 10;

function scope(session: AuthenticatedSession): Prisma.BankAccountWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { OR: [{ branchId: null }, { branchId: { in: [...session.branchIds] } }] };
}
async function findAccount(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.bankAccount.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: { ledgerAccount: { select: { id: true, code: true, name: true } } } });
}
type AccountRow = NonNullable<Awaited<ReturnType<typeof findAccount>>>;

/**
 * Book balance per bank account: its ledger account's postings in the account's currency only. (A ledger account
 * such as the system Bank account can also carry other currencies' payments that named no bank account; those
 * are separate per-currency books and never part of this account.)
 */
async function bookBalances(accounts: { id: string; ledgerAccountId: string; currency: string }[]) {
  if (!accounts.length) return new Map<string, Prisma.Decimal>();
  const rows = await prisma.$queryRaw<{ account_id: string; currency: string; bal: Prisma.Decimal }[]>`
    SELECT jl.account_id, je.currency, COALESCE(sum(jl.debit - jl.credit), 0) AS bal
      FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ANY(${accounts.map((a) => a.ledgerAccountId)}::uuid[]) GROUP BY jl.account_id, je.currency`;
  return new Map(accounts.map((a) => [a.id, D(rows.find((r) => r.account_id === a.ledgerAccountId && r.currency.trim() === a.currency.trim())?.bal ?? 0)]));
}

function accountView(a: AccountRow, balance: Prisma.Decimal | undefined) {
  return {
    id: a.id, name: a.name, kind: a.kind, currency: a.currency.trim(), ledgerAccount: a.ledgerAccount, bankName: a.bankName,
    accountReference: a.accountReference, branchId: a.branchId, reconcileFrom: a.reconcileFrom ? isoDate(a.reconcileFrom) : null,
    isActive: a.isActive, bookBalance: (balance ?? ZERO).toString(), createdAt: a.createdAt,
  };
}
export type BankAccountView = ReturnType<typeof accountView>;

/** Bank and cash accounts with their book balance (the ledger balance). Payment forms read the active ones. */
export async function listBankAccounts(session: AuthenticatedSession, filter: { includeInactive?: boolean; currency?: string } = {}) {
  // Payment clerks pick an account by name; balances are bank data (bank:read only).
  if (!(["bank:read", "payment:record", "supplier_payment:record", "refund:record"] as const).some((c) => hasCapability(session.role, c))) assertCapability(session.role, "bank:read");
  const rows = await prisma.bankAccount.findMany({
    where: { orgId: session.orgId, ...scope(session), ...(filter.includeInactive ? {} : { isActive: true }), ...(filter.currency ? { currency: filter.currency.trim().toUpperCase() } : {}) },
    include: { ledgerAccount: { select: { id: true, code: true, name: true } } },
    orderBy: [{ kind: "asc" }, { name: "asc" }],
  });
  const canSee = hasCapability(session.role, "bank:read");
  const bal = canSee ? await bookBalances(rows) : new Map<string, Prisma.Decimal>();
  return rows.map((r) => ({ ...accountView(r, bal.get(r.id)), bookBalance: canSee ? (bal.get(r.id) ?? ZERO).toString() : null }));
}

export async function getBankAccount(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "bank:read");
  const a = await findAccount(session, id);
  if (!a) throw new NotFoundError("Bank account");
  return accountView(a, (await bookBalances([a])).get(a.id));
}

const createAccountSchema = z.object({
  name: z.string().trim().min(1).max(100),
  kind: z.enum(["bank", "cash"]),
  currency: z.string().trim().length(3),
  // Carry it on an existing asset account (e.g. the system Bank account) ...
  ledgerAccountId: z.string().uuid().optional(),
  // ... or on a new one created for it.
  newLedgerAccount: z.object({ code: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/), name: z.string().trim().min(1).max(120).optional() }).strict().optional(),
  bankName: z.string().trim().min(1).max(100).optional(),
  accountReference: z.string().trim().min(1).max(40).optional(),
  branchId: z.string().uuid().nullable().optional(),
  reconcileFrom: dateSchema.optional(),
}).strict().refine((d) => (d.ledgerAccountId === undefined) !== (d.newLedgerAccount === undefined), "Give ledgerAccountId or newLedgerAccount");

export async function createBankAccount(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "bank:manage");
  const parsed = createAccountSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid bank account", parsed.error.issues);
  const d = parsed.data;
  const currency = d.currency.toUpperCase();
  if (!(await prisma.currency.findUnique({ where: { code: currency } }))) throw new ValidationError(`Unknown currency "${currency}"`);
  if (d.branchId) assertBranchAccess(session, d.branchId);
  const reconcileFrom = d.reconcileFrom ? parseIsoDate(d.reconcileFrom) : null;
  if (d.reconcileFrom && !reconcileFrom) throw new ValidationError("reconcileFrom must be a real date");
  try {
    const id = await prisma.$transaction(async (tx) => {
      await ensureDefaultChart(tx, session.orgId);
      let ledgerAccountId = d.ledgerAccountId;
      if (ledgerAccountId) {
        const la = await tx.ledgerAccount.findFirst({ where: { orgId: session.orgId, id: ledgerAccountId } });
        if (!la) throw new ValidationError("ledgerAccountId is not an account of this organization");
        if (la.type !== "asset" || ["accounts_receivable", "accounts_payable", "tax_input", "tax_output"].includes(la.systemKey ?? "")) throw new ValidationError(`${la.code} can't carry a bank account (an asset account that is not a control or tax account is needed)`);
        if (await tx.bankAccount.findFirst({ where: { orgId: session.orgId, ledgerAccountId } })) throw new ConflictError(`${la.code} already carries another bank account`);
      } else {
        const la = await tx.ledgerAccount.create({ data: { orgId: session.orgId, code: d.newLedgerAccount!.code, name: d.newLedgerAccount!.name ?? d.name, type: "asset", createdById: session.userId } });
        ledgerAccountId = la.id;
      }
      const a = await tx.bankAccount.create({
        data: {
          orgId: session.orgId, name: d.name, kind: d.kind, currency, ledgerAccountId, bankName: d.bankName ?? null, accountReference: d.accountReference ?? null,
          branchId: d.branchId ?? null, reconcileFrom, createdById: session.userId,
        },
      });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "bank_account", entityId: a.id, action: "create", afterValue: { name: d.name, kind: d.kind, currency, ledgerAccountId } });
      return a.id;
    });
    return getBankAccount(session, id);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("That name or ledger account code is already used");
    throw err;
  }
}

const updateAccountSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  bankName: z.string().trim().min(1).max(100).nullable().optional(),
  accountReference: z.string().trim().min(1).max(40).nullable().optional(),
  branchId: z.string().uuid().nullable().optional(),
  reconcileFrom: dateSchema.nullable().optional(),
  isActive: z.boolean().optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

export async function updateBankAccount(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "bank:manage");
  const parsed = updateAccountSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid bank account update", parsed.error.issues);
  const a = await findAccount(session, id);
  if (!a) throw new NotFoundError("Bank account");
  const d = parsed.data;
  if (d.branchId) assertBranchAccess(session, d.branchId);
  const reconcileFrom = d.reconcileFrom === undefined ? undefined : d.reconcileFrom === null ? null : parseIsoDate(d.reconcileFrom);
  if (d.reconcileFrom && !reconcileFrom) throw new ValidationError("reconcileFrom must be a real date");
  if (reconcileFrom !== undefined && (await prisma.bankStatement.count({ where: { bankAccountId: a.id, reconciledAt: { not: null } } }))) {
    throw new ConflictError("The reconcile-from date can't change once a statement has been reconciled");
  }
  try {
    await prisma.$transaction(async (tx) => {
      await tx.bankAccount.update({ where: { id: a.id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.bankName !== undefined ? { bankName: d.bankName } : {}), ...(d.accountReference !== undefined ? { accountReference: d.accountReference } : {}), ...(d.branchId !== undefined ? { branchId: d.branchId } : {}), ...(reconcileFrom !== undefined ? { reconcileFrom } : {}), ...(d.isActive !== undefined ? { isActive: d.isActive } : {}) } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "bank_account", entityId: a.id, action: "update", beforeValue: { name: a.name, isActive: a.isActive }, afterValue: d });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("Another bank account has that name");
    throw err;
  }
  return getBankAccount(session, a.id);
}

/** Validates a payment's bank account (exists, visible, active, same currency). Used by the payment services. */
export async function assertUsableBankAccount(db: Db, session: AuthenticatedSession, bankAccountId: string, currency: string) {
  const a = await findAccount(session, bankAccountId, db);
  if (!a) throw new NotFoundError("Bank account");
  if (!a.isActive) throw new ValidationError(`Bank account ${a.name} is inactive`);
  if (a.currency.trim() !== currency) throw new ValidationError(`Bank account ${a.name} is in ${a.currency.trim()}, the payment in ${currency} -- no implicit conversion`);
  return a;
}

/**
 * The cashbook: every posting to the account's ledger account in its currency between from and to (default:
 * this month), with the opening balance, running balance, and whether each line has cleared a statement.
 */
export async function getCashbook(session: AuthenticatedSession, id: string, filter: { from?: string; to?: string } = {}) {
  assertCapability(session.role, "bank:read");
  const a = await findAccount(session, id);
  if (!a) throw new NotFoundError("Bank account");
  const to = filter.to ? parseIsoDate(filter.to) : todayUtc();
  if (!to) throw new ValidationError("to must be a date (YYYY-MM-DD)");
  const from = filter.from ? parseIsoDate(filter.from) : new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1));
  if (!from) throw new ValidationError("from must be a date (YYYY-MM-DD)");
  if (from > to) throw new ValidationError("from can't be after to");
  const C = a.currency.trim();
  const [opening] = await prisma.$queryRaw<{ v: Prisma.Decimal }[]>`
    SELECT COALESCE(sum(jl.debit - jl.credit), 0) AS v FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ${a.ledgerAccountId}::uuid AND je.currency = ${C} AND je.entry_date < ${isoDate(from)}::date`;
  const moves = await prisma.$queryRaw<{ id: string; entry_id: string; entry_number: string; entry_date: Date; memo: string | null; source_type: string; source_id: string | null; source_ref: string | null; amount: Prisma.Decimal; cleared: boolean }[]>`
    SELECT jl.id, je.id AS entry_id, je.entry_number, je.entry_date, COALESCE(jl.memo, je.memo) AS memo, je.source_type, je.source_id, je.source_ref, (jl.debit - jl.credit) AS amount,
           EXISTS (SELECT 1 FROM bank_match m WHERE m.journal_line_id = jl.id AND m.unmatched_at IS NULL) AS cleared
      FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ${a.ledgerAccountId}::uuid AND je.currency = ${C} AND je.entry_date BETWEEN ${isoDate(from)}::date AND ${isoDate(to)}::date
     ORDER BY je.entry_date, je.entry_number, jl.line_no`;
  let running = D(opening!.v);
  const openingBalance = running.toString();
  const lines = moves.map((m) => {
    running = running.add(D(m.amount));
    const amt = D(m.amount);
    return {
      journalLineId: m.id, entryId: m.entry_id, entryNumber: m.entry_number, entryDate: isoDate(m.entry_date), memo: m.memo, sourceType: m.source_type, sourceId: m.source_id, sourceRef: m.source_ref,
      moneyIn: amt.greaterThan(0) ? amt.toString() : null, moneyOut: amt.lessThan(0) ? amt.neg().toString() : null, balance: running.toString(), cleared: m.cleared,
    };
  });
  return { account: accountView(a, undefined), from: isoDate(from), to: isoDate(to), openingBalance, closingBalance: running.toString(), lines };
}
export type CashbookView = Awaited<ReturnType<typeof getCashbook>>;

// ---------------------------------------------------------------------------
// Bank entries
// ---------------------------------------------------------------------------

const entrySchema = z.object({
  clientRequestId: z.string().uuid(),
  kind: z.enum(["receipt", "payment", "transfer"]),
  bankAccountId: z.string().uuid(),
  toBankAccountId: z.string().uuid().optional(),
  counterAccountId: z.string().uuid().optional(),
  // Optional cost centre for the counter line (migration 20261214090000).
  costCentreId: z.string().uuid().optional(),
  entryDate: dateSchema,
  amount: z.number().finite().positive().max(1e10).refine(hasAtMost4dp, "At most 4 decimal places"),
  description: z.string().trim().min(3).max(300),
  reference: z.string().trim().min(1).max(100).optional(),
}).strict()
  .refine((d) => d.kind !== "transfer" || (d.toBankAccountId && !d.counterAccountId), "A transfer names toBankAccountId (and no counter account)")
  .refine((d) => d.kind === "transfer" || (d.counterAccountId && !d.toBankAccountId), "A receipt or payment names counterAccountId");

const ENTRY_INCLUDE = { bankAccount: { select: { id: true, name: true } }, toBankAccount: { select: { id: true, name: true } }, counterAccount: { select: { id: true, code: true, name: true } } } satisfies Prisma.BankEntryInclude;
function entryView(e: Prisma.BankEntryGetPayload<{ include: typeof ENTRY_INCLUDE }>) {
  return {
    id: e.id, entryNumber: e.entryNumber, kind: e.kind, bankAccount: e.bankAccount, toBankAccount: e.toBankAccount, counterAccount: e.counterAccount,
    entryDate: isoDate(e.entryDate), amount: e.amount.toString(), currency: e.currency.trim(), description: e.description, reference: e.reference,
    status: e.status, voidReason: e.voidReason, createdAt: e.createdAt,
  };
}
export type BankEntryView = ReturnType<typeof entryView>;

async function findEntry(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.bankEntry.findFirst({ where: { orgId: session.orgId, id, bankAccount: scope(session) }, include: ENTRY_INCLUDE });
}

export async function getBankEntry(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "bank:read");
  const e = await findEntry(session, id);
  if (!e) throw new NotFoundError("Bank entry");
  return entryView(e);
}

export async function listBankEntries(session: AuthenticatedSession, filter: { bankAccountId?: string; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "bank:read");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
  const where: Prisma.BankEntryWhereInput = { orgId: session.orgId, bankAccount: scope(session), ...(filter.bankAccountId ? { OR: [{ bankAccountId: filter.bankAccountId }, { toBankAccountId: filter.bankAccountId }] } : {}) };
  const [total, rows] = await Promise.all([prisma.bankEntry.count({ where }), prisma.bankEntry.findMany({ where, include: ENTRY_INCLUDE, orderBy: [{ entryDate: "desc" }, { entryNumber: "desc" }], take: limit, skip: Math.max(filter.offset ?? 0, 0) })]);
  return { total, rows: rows.map(entryView) };
}

/** Inside a transaction: writes and posts one bank entry. Shared by createBankEntry and statement "book it". */
async function writeEntry(tx: Prisma.TransactionClient, session: AuthenticatedSession, d: z.infer<typeof entrySchema>, from: AccountRow) {
  const entryDate = parseIsoDate(d.entryDate)!;
  let to: AccountRow | null = null;
  if (d.kind === "transfer") {
    to = await findAccount(session, d.toBankAccountId!, tx);
    if (!to) throw new NotFoundError("Destination bank account");
    if (!to.isActive) throw new ValidationError(`Bank account ${to.name} is inactive`);
    if (to.id === from.id) throw new ValidationError("A transfer goes to a different account");
    if (to.currency.trim() !== from.currency.trim()) throw new ValidationError(`${from.name} is in ${from.currency.trim()} and ${to.name} in ${to.currency.trim()}: a transfer can't convert currencies`);
  } else {
    const c = await tx.ledgerAccount.findFirst({ where: { orgId: session.orgId, id: d.counterAccountId! } });
    if (!c) throw new ValidationError("counterAccountId is not an account of this organization");
    if (!c.isActive) throw new ValidationError(`Account ${c.code} is inactive`);
    if (c.systemKey === "accounts_receivable" || c.systemKey === "accounts_payable") throw new ValidationError(`${c.code} is a control account: record a customer or supplier payment instead`);
    if (c.id === from.ledgerAccountId) throw new ValidationError("The other side can't be the bank account itself");
  }
  if (d.costCentreId) {
    if (d.kind === "transfer") throw new ValidationError("A transfer has no cost centre");
    const cc = await tx.costCentre.findFirst({ where: { orgId: session.orgId, id: d.costCentreId } });
    if (!cc?.isActive) throw new ValidationError("costCentreId is not an active cost centre of this organization");
  }
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bank_entry_number:" + session.orgId}))`;
  const last = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring(entry_number from '^BE-([0-9]+)$')::int) AS n FROM bank_entry WHERE org_id = ${session.orgId}::uuid`;
  const entryNumber = `BE-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
  const e = await tx.bankEntry.create({
    data: {
      orgId: session.orgId, entryNumber, kind: d.kind, bankAccountId: from.id, toBankAccountId: to?.id ?? null, counterAccountId: d.counterAccountId ?? null, costCentreId: d.costCentreId ?? null,
      entryDate, amount: D(d.amount), currency: from.currency.trim(), description: d.description, reference: d.reference ?? null, clientRequestId: d.clientRequestId, createdById: session.userId,
    },
  });
  await recordAudit(tx, { orgId: session.orgId, branchId: from.branchId, actorUserId: session.userId, entityType: "bank_entry", entityId: e.id, action: "create", afterValue: { entryNumber, kind: d.kind, amount: String(d.amount), currency: from.currency.trim(), entryDate: d.entryDate } });
  const je = await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "bank_entry", id: e.id, event: "post" });
  return { entry: e, journalEntryId: je?.id ?? null };
}

function checkEntryInput(d: z.infer<typeof entrySchema>, from: AccountRow) {
  const date = parseIsoDate(d.entryDate);
  if (!date) throw new ValidationError("entryDate must be a real date");
  if (date.getTime() > todayUtc().getTime()) throw new ValidationError("A bank entry can't be dated in the future");
  if (!from.isActive) throw new ValidationError(`Bank account ${from.name} is inactive`);
}

/** 201 new, 200 + replayed for a retry of the same clientRequestId. */
export async function createBankEntry(session: AuthenticatedSession, input: unknown): Promise<{ entry: BankEntryView; replayed: boolean }> {
  assertCapability(session.role, "bank:entry");
  const parsed = entrySchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid bank entry", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.bankEntry.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.bankAccountId !== d.bankAccountId || !prior.amount.equals(D(d.amount))) throw new ConflictError("clientRequestId was already used for a different bank entry");
    return { entry: await getBankEntry(session, prior.id), replayed: true };
  }
  const from = await findAccount(session, d.bankAccountId);
  if (!from) throw new NotFoundError("Bank account");
  checkEntryInput(d, from);
  if (!fitsCurrency(d.amount, (await prisma.currency.findUnique({ where: { code: from.currency.trim() } }))!.decimals)) throw new ValidationError("Too many decimal places for the currency");
  const { entry } = await prisma.$transaction((tx) => writeEntry(tx, session, d, from));
  return { entry: await getBankEntry(session, entry.id), replayed: false };
}

export async function voidBankEntry(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "bank:entry");
  const parsed = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a bank entry", parsed.error.issues);
  const e = await findEntry(session, id);
  if (!e) throw new NotFoundError("Bank entry");
  if (e.status === "void") return entryView(e);
  const je = await prisma.journalEntry.findFirst({ where: { orgId: session.orgId, sourceType: "bank_entry", sourceId: e.id, sourceEvent: "post" }, include: { lines: { select: { id: true } } } });
  if (je && (await prisma.bankMatch.count({ where: { journalLineId: { in: je.lines.map((l) => l.id) }, unmatchedAt: null } }))) {
    throw new ConflictError("This entry is matched to a bank statement line; undo the match first");
  }
  await prisma.$transaction(async (tx) => {
    const res = await tx.bankEntry.updateMany({ where: { id: e.id, status: "posted" }, data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason } });
    if (res.count !== 1) throw new ConflictError("This entry changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "bank_entry", entityId: e.id, action: "transition", beforeValue: { status: "posted" }, afterValue: { status: "void" }, reason: parsed.data.reason });
    await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "bank_entry", id: e.id, event: "void" });
  });
  return getBankEntry(session, e.id);
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

/** "1234.56", "-12,5", "(45.00)" accounting negatives; no thousands separators, no symbols. */
function parseAmount(v: string): number | null {
  let s = v.trim();
  let neg = false;
  if (/^\(.*\)$/.test(s)) { neg = true; s = s.slice(1, -1).trim(); }
  if (!/^-?\d+([.,]\d+)?$/.test(s)) return null;
  const n = Number(s.replace(",", "."));
  return neg ? -n : n;
}

const importSchema = z.object({
  clientRequestId: z.string().uuid(),
  csv: z.string().min(1).max(1_000_000, "The file is larger than 1 MB"),
  fileName: z.string().trim().min(1).max(200).optional(),
  openingBalance: z.number().finite(),
  closingBalance: z.number().finite(),
  // Defaults: the first and last transaction dates.
  periodStart: dateSchema.optional(),
  periodEnd: dateSchema.optional(),
}).strict();

/**
 * Imports a statement CSV with columns date, description, reference (optional) and either amount (signed:
 * money in positive) or money_in / money_out. All or nothing: any bad row, an imbalance, or a transaction
 * already imported into this account, and nothing is stored.
 */
export async function importStatement(session: AuthenticatedSession, bankAccountId: string, input: unknown) {
  assertCapability(session.role, "bank:reconcile");
  const parsed = importSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid statement", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.bankStatement.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.bankAccountId !== bankAccountId) throw new ConflictError("clientRequestId was already used for a different statement");
    return { statement: await getStatement(session, prior.id), replayed: true };
  }
  const account = await findAccount(session, bankAccountId);
  if (!account) throw new NotFoundError("Bank account");
  const decimals = (await prisma.currency.findUnique({ where: { code: account.currency.trim() } }))!.decimals;
  let csv;
  try { csv = parseCsv(d.csv, { maxRows: 5000 }); } catch (e) { if (e instanceof CsvError) throw new ValidationError(e.message); throw e; }
  const h = csv.headers;
  const col = (...names: string[]) => names.map((n) => h.indexOf(n)).find((i) => i >= 0) ?? -1;
  const iDate = col("date", "txn_date", "transaction_date", "value_date");
  const iDesc = col("description", "details", "narrative");
  const iRef = col("reference", "ref");
  const iAmt = col("amount");
  const iIn = col("money_in", "credit", "deposit");
  const iOut = col("money_out", "debit", "withdrawal");
  const errors: { line: number | null; message: string }[] = [];
  if (iDate < 0 || iDesc < 0 || (iAmt < 0 && (iIn < 0 || iOut < 0))) errors.push({ line: 1, message: "Columns needed: date, description, and either amount (money in positive) or money_in and money_out" });
  const rows: { line: number; date: Date; description: string; reference: string | null; amount: Prisma.Decimal }[] = [];
  if (!errors.length) {
    for (const r of csv.rows) {
      const v = (i: number) => (i >= 0 ? (r.values[i] ?? "").trim() : "");
      const date = parseIsoDate(v(iDate));
      if (!date) { errors.push({ line: r.line, message: `"${v(iDate)}" is not a date in the format YYYY-MM-DD` }); continue; }
      let amount: number | null;
      if (iAmt >= 0) amount = parseAmount(v(iAmt));
      else {
        const a = v(iIn) ? parseAmount(v(iIn)) : 0;
        const b = v(iOut) ? parseAmount(v(iOut)) : 0;
        amount = a === null || b === null ? null : (a ?? 0) - Math.abs(b ?? 0);
      }
      if (amount === null) { errors.push({ line: r.line, message: "The amount is not a number (use 1234.56, no thousands separators)" }); continue; }
      if (amount === 0) { errors.push({ line: r.line, message: "A transaction of zero" }); continue; }
      if (!fitsCurrency(amount, decimals)) { errors.push({ line: r.line, message: `Too many decimal places for ${account.currency.trim()}` }); continue; }
      if (!v(iDesc)) { errors.push({ line: r.line, message: "No description" }); continue; }
      rows.push({ line: r.line, date, description: v(iDesc).slice(0, 300), reference: v(iRef) ? v(iRef).slice(0, 100) : null, amount: D(amount) });
    }
  }
  if (!errors.length && !rows.length) errors.push({ line: null, message: "The statement has no transactions" });
  const opening = D(d.openingBalance);
  const closing = D(d.closingBalance);
  if (!errors.length) {
    const sum = rows.reduce((t, r) => t.add(r.amount), ZERO);
    if (!opening.add(sum).equals(closing)) errors.push({ line: null, message: `Opening ${opening.toString()} + transactions ${sum.toString()} = ${opening.add(sum).toString()}, but the closing balance is ${closing.toString()}` });
  }
  const dates = rows.map((r) => r.date.getTime());
  const periodStart = d.periodStart ? parseIsoDate(d.periodStart) : dates.length ? new Date(Math.min(...dates)) : null;
  const periodEnd = d.periodEnd ? parseIsoDate(d.periodEnd) : dates.length ? new Date(Math.max(...dates)) : null;
  if (!errors.length && (!periodStart || !periodEnd || periodEnd < periodStart)) errors.push({ line: null, message: "The statement period is not valid" });
  if (!errors.length && rows.some((r) => r.date < periodStart! || r.date > periodEnd!)) errors.push({ line: null, message: "Some transactions fall outside the statement period" });
  if (!errors.length && periodEnd!.getTime() > todayUtc().getTime()) errors.push({ line: null, message: "The statement ends in the future" });
  // Fingerprint: date|amount|description|reference|n-th identical transaction in this file.
  const seen = new Map<string, number>();
  const prints = rows.map((r) => {
    const base = `${isoDate(r.date)}|${r.amount.toFixed(4)}|${r.description.toLowerCase().replace(/\s+/g, " ")}|${(r.reference ?? "").toLowerCase()}`;
    const n = (seen.get(base) ?? 0) + 1;
    seen.set(base, n);
    return createHash("sha256").update(`${base}|${n}`).digest("hex");
  });
  if (!errors.length) {
    const dup = await prisma.bankStatementLine.findMany({ where: { bankAccountId: account.id, fingerprint: { in: prints } }, select: { fingerprint: true } });
    if (dup.length) {
      const dups = new Set(dup.map((x) => x.fingerprint));
      rows.forEach((r, i) => { if (dups.has(prints[i]!)) errors.push({ line: r.line, message: "Already imported into this account (an overlapping statement?)" }); });
    }
  }
  if (errors.length === 1) throw new ValidationError(`${errors[0]!.line ? `Line ${errors[0]!.line}: ` : ""}${errors[0]!.message}; nothing was imported`, errors);
  if (errors.length) throw new ValidationError(`The statement has ${errors.length} problems; nothing was imported`, errors.slice(0, 200));
  try {
    const id = await prisma.$transaction(async (tx) => {
      const st = await tx.bankStatement.create({ data: { orgId: session.orgId, bankAccountId: account.id, periodStart: periodStart!, periodEnd: periodEnd!, openingBalance: opening, closingBalance: closing, fileName: d.fileName ?? null, clientRequestId: d.clientRequestId, createdById: session.userId } });
      await tx.bankStatementLine.createMany({ data: rows.map((r, i) => ({ orgId: session.orgId, statementId: st.id, bankAccountId: account.id, lineNo: i + 1, txnDate: r.date, description: r.description, reference: r.reference, amount: r.amount, fingerprint: prints[i]! })) });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "bank_statement", entityId: st.id, action: "create", afterValue: { bankAccount: account.name, lines: rows.length, periodStart: isoDate(periodStart!), periodEnd: isoDate(periodEnd!), opening: opening.toString(), closing: closing.toString() } });
      return st.id;
    });
    return { statement: await getStatement(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("Some transactions were imported meanwhile; check the statement again");
    throw err;
  }
}

async function findStatement(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.bankStatement.findFirst({
    where: { orgId: session.orgId, id, bankAccount: scope(session) },
    include: {
      bankAccount: { include: { ledgerAccount: { select: { id: true, code: true, name: true } } } },
      lines: {
        orderBy: { lineNo: "asc" },
        include: { matches: { where: { unmatchedAt: null }, include: { journalLine: { include: { journalEntry: { select: { id: true, entryNumber: true, entryDate: true, sourceRef: true, memo: true } } } } } } },
      },
    },
  });
}
type StatementRow = NonNullable<Awaited<ReturnType<typeof findStatement>>>;

/** The reconciliation arithmetic (see the header). */
async function reconciliationOf(st: StatementRow) {
  const E = isoDate(st.periodEnd);
  const from = st.bankAccount.reconcileFrom ? isoDate(st.bankAccount.reconcileFrom) : null;
  const L = st.bankAccount.ledgerAccountId;
  const C = st.bankAccount.currency.trim();
  const [ledger] = await prisma.$queryRaw<{ v: Prisma.Decimal }[]>`
    SELECT COALESCE(sum(jl.debit - jl.credit), 0) AS v FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ${L}::uuid AND je.currency = ${C} AND je.entry_date <= ${E}::date`;
  const [outstanding] = await prisma.$queryRaw<{ v: Prisma.Decimal; n: bigint }[]>`
    SELECT COALESCE(sum(jl.debit - jl.credit), 0) AS v, count(*) AS n FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ${L}::uuid AND je.currency = ${C} AND je.entry_date <= ${E}::date AND (${from}::date IS NULL OR je.entry_date >= ${from}::date)
       AND NOT EXISTS (SELECT 1 FROM bank_match m JOIN bank_statement_line sl ON sl.id = m.statement_line_id JOIN bank_statement s ON s.id = sl.statement_id
                        WHERE m.journal_line_id = jl.id AND m.unmatched_at IS NULL AND s.period_end <= ${E}::date)`;
  const [bankOnly] = await prisma.$queryRaw<{ v: Prisma.Decimal }[]>`
    SELECT COALESCE(sum(sl.amount), 0) AS v FROM bank_statement_line sl JOIN bank_statement s ON s.id = sl.statement_id
     WHERE sl.bank_account_id = ${st.bankAccountId}::uuid AND s.period_end <= ${E}::date AND sl.status <> 'matched'`;
  const adjustedBank = st.closingBalance.add(D(outstanding!.v));
  const adjustedBook = D(ledger!.v).add(D(bankOnly!.v));
  return {
    statementClosing: st.closingBalance.toString(),
    ledgerBalance: D(ledger!.v).toString(),
    outstandingItems: Number(outstanding!.n),
    outstandingAmount: D(outstanding!.v).toString(),
    bankOnlyAmount: D(bankOnly!.v).toString(),
    adjustedBank: adjustedBank.toString(),
    adjustedBook: adjustedBook.toString(),
    difference: adjustedBank.sub(adjustedBook).toString(),
  };
}

function statementView(st: StatementRow) {
  return {
    id: st.id,
    bankAccount: { id: st.bankAccount.id, name: st.bankAccount.name, currency: st.bankAccount.currency.trim(), ledgerAccount: st.bankAccount.ledgerAccount },
    periodStart: isoDate(st.periodStart), periodEnd: isoDate(st.periodEnd), openingBalance: st.openingBalance.toString(), closingBalance: st.closingBalance.toString(),
    fileName: st.fileName, reconciledAt: st.reconciledAt, createdAt: st.createdAt,
    counts: { unmatched: st.lines.filter((l) => l.status === "unmatched").length, matched: st.lines.filter((l) => l.status === "matched").length, excluded: st.lines.filter((l) => l.status === "excluded").length },
    lines: st.lines.map((l) => ({
      id: l.id, lineNo: l.lineNo, txnDate: isoDate(l.txnDate), description: l.description, reference: l.reference, amount: l.amount.toString(), status: l.status, excludeReason: l.excludeReason,
      matches: l.matches.map((m) => ({ id: m.id, journalLineId: m.journalLineId, amount: m.amount.toString(), entryId: m.journalLine.journalEntry.id, entryNumber: m.journalLine.journalEntry.entryNumber, entryDate: isoDate(m.journalLine.journalEntry.entryDate), sourceRef: m.journalLine.journalEntry.sourceRef, memo: m.journalLine.memo ?? m.journalLine.journalEntry.memo })),
    })),
  };
}

export async function getStatement(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "bank:read");
  const st = await findStatement(session, id);
  if (!st) throw new NotFoundError("Bank statement");
  return { ...statementView(st), reconciliation: await reconciliationOf(st) };
}
export type StatementView = Awaited<ReturnType<typeof getStatement>>;

export async function listStatements(session: AuthenticatedSession, bankAccountId: string) {
  assertCapability(session.role, "bank:read");
  const a = await findAccount(session, bankAccountId);
  if (!a) throw new NotFoundError("Bank account");
  const rows = await prisma.bankStatement.findMany({ where: { orgId: session.orgId, bankAccountId: a.id }, orderBy: [{ periodEnd: "desc" }], include: { lines: { select: { status: true } } } });
  return rows.map((s) => ({ id: s.id, periodStart: isoDate(s.periodStart), periodEnd: isoDate(s.periodEnd), openingBalance: s.openingBalance.toString(), closingBalance: s.closingBalance.toString(), fileName: s.fileName, reconciledAt: s.reconciledAt, lineCount: s.lines.length, unmatched: s.lines.filter((l) => l.status === "unmatched").length }));
}

/** Ledger lines on the bank's ledger account not yet cleared, dated up to the statement end (match candidates). */
async function openLedgerLines(st: StatementRow, extraWhere?: { amount?: Prisma.Decimal; near?: Date }) {
  const E = isoDate(st.periodEnd);
  const from = st.bankAccount.reconcileFrom ? isoDate(st.bankAccount.reconcileFrom) : null;
  const rows = await prisma.$queryRaw<{ id: string; entry_id: string; entry_number: string; entry_date: Date; source_ref: string | null; memo: string | null; amount: Prisma.Decimal }[]>`
    SELECT jl.id, je.id AS entry_id, je.entry_number, je.entry_date, je.source_ref, COALESCE(jl.memo, je.memo) AS memo, (jl.debit - jl.credit) AS amount
      FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
     WHERE jl.account_id = ${st.bankAccount.ledgerAccountId}::uuid AND je.currency = ${st.bankAccount.currency.trim()} AND je.entry_date <= ${E}::date
       AND (${from}::date IS NULL OR je.entry_date >= ${from}::date)
       AND NOT EXISTS (SELECT 1 FROM bank_match m WHERE m.journal_line_id = jl.id AND m.unmatched_at IS NULL)
       AND (${extraWhere?.amount?.toString() ?? null}::numeric IS NULL OR (jl.debit - jl.credit) = ${extraWhere?.amount?.toString() ?? null}::numeric)
     ORDER BY je.entry_date, je.entry_number`;
  return rows.map((r) => ({ journalLineId: r.id, entryId: r.entry_id, entryNumber: r.entry_number, entryDate: isoDate(r.entry_date), sourceRef: r.source_ref, memo: r.memo, amount: D(r.amount).toString() }));
}

/** Open ledger items for the statement (to match by hand) and, per unmatched line, ranked suggestions. */
export async function getMatchCandidates(session: AuthenticatedSession, statementId: string) {
  assertCapability(session.role, "bank:read");
  const st = await findStatement(session, statementId);
  if (!st) throw new NotFoundError("Bank statement");
  const open = await openLedgerLines(st);
  const suggestions: Record<string, (typeof open)[number][]> = {};
  for (const l of st.lines.filter((x) => x.status === "unmatched")) {
    const tokens = [l.reference, ...l.description.split(/\s+/)].filter((t): t is string => !!t && t.length >= 4).map((t) => t.toLowerCase());
    suggestions[l.id] = open
      .filter((o) => D(o.amount).equals(l.amount) && Math.abs(new Date(o.entryDate).getTime() - l.txnDate.getTime()) <= MATCH_WINDOW_DAYS * 86_400_000)
      .map((o) => {
        const text = `${o.sourceRef ?? ""} ${o.memo ?? ""} ${o.entryNumber}`.toLowerCase();
        const days = Math.abs(new Date(o.entryDate).getTime() - l.txnDate.getTime()) / 86_400_000;
        return { o, score: (tokens.some((t) => text.includes(t)) ? 100 : 0) - days };
      })
      .sort((a, b) => b.score - a.score)
      .map((x) => x.o);
  }
  return { open, suggestions };
}

async function lockStatement(tx: Prisma.TransactionClient, statementId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bank_statement:" + statementId}))`;
  const s = await tx.bankStatement.findUnique({ where: { id: statementId }, select: { reconciledAt: true } });
  if (s?.reconciledAt) throw new ConflictError("This statement is reconciled and can't change");
}

async function findLine(session: AuthenticatedSession, lineId: string) {
  if (!z.string().uuid().safeParse(lineId).success) return null;
  const l = await prisma.bankStatementLine.findFirst({ where: { orgId: session.orgId, id: lineId, bankAccount: scope(session) } });
  if (!l) return null;
  const st = await findStatement(session, l.statementId);
  return st ? { line: l, st } : null;
}

/** Matches a statement line to one or more open ledger lines whose amounts add up to exactly the line's amount. */
export async function matchStatementLine(session: AuthenticatedSession, lineId: string, input: unknown) {
  assertCapability(session.role, "bank:reconcile");
  const parsed = z.object({ journalLineIds: z.array(z.string().uuid()).min(1).max(50) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Choose the ledger lines to match", parsed.error.issues);
  const found = await findLine(session, lineId);
  if (!found) throw new NotFoundError("Statement line");
  const { line, st } = found;
  if (line.status !== "unmatched") throw new ConflictError(`This line is ${line.status}`);
  try {
    await prisma.$transaction(async (tx) => {
      await lockStatement(tx, st.id);
      const ids = [...new Set(parsed.data.journalLineIds)];
      const jl = await tx.$queryRaw<{ id: string; amount: Prisma.Decimal; entry_date: Date; account_id: string; currency: string }[]>`
        SELECT jl.id, (jl.debit - jl.credit) AS amount, je.entry_date, jl.account_id, je.currency FROM journal_line jl JOIN journal_entry je ON je.id = jl.journal_entry_id
         WHERE jl.org_id = ${session.orgId}::uuid AND jl.id = ANY(${ids}::uuid[])`;
      if (jl.length !== ids.length) throw new ValidationError("A ledger line was not found");
      for (const j of jl) {
        if (j.account_id !== st.bankAccount.ledgerAccountId) throw new ValidationError("Only ledger lines of this bank account's ledger account can be matched");
        if (j.entry_date > st.periodEnd) throw new ValidationError(`A ledger line dated ${isoDate(j.entry_date)} is after this statement's end; it belongs to a later statement`);
      }
      const total = jl.reduce((t, j) => t.add(D(j.amount)), ZERO);
      if (!total.equals(line.amount)) throw new ValidationError(`The ledger lines add up to ${total.toString()}, the statement line is ${line.amount.toString()}`);
      for (const j of jl) await tx.bankMatch.create({ data: { orgId: session.orgId, statementLineId: line.id, journalLineId: j.id, amount: D(j.amount), createdById: session.userId } });
      const res = await tx.bankStatementLine.updateMany({ where: { id: line.id, status: "unmatched" }, data: { status: "matched" } });
      if (res.count !== 1) throw new ConflictError("This line changed meanwhile -- reload");
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("A ledger line was matched to another statement line meanwhile");
    throw err;
  }
  return getStatement(session, st.id);
}

/** Undoes a line's matches (kept on record) or its exclusion. */
export async function unmatchStatementLine(session: AuthenticatedSession, lineId: string) {
  assertCapability(session.role, "bank:reconcile");
  const found = await findLine(session, lineId);
  if (!found) throw new NotFoundError("Statement line");
  const { line, st } = found;
  if (line.status === "unmatched") return getStatement(session, st.id);
  await prisma.$transaction(async (tx) => {
    await lockStatement(tx, st.id);
    await tx.bankMatch.updateMany({ where: { statementLineId: line.id, unmatchedAt: null }, data: { unmatchedAt: new Date(), unmatchedById: session.userId } });
    await tx.bankStatementLine.update({ where: { id: line.id }, data: { status: "unmatched", excludeReason: null } });
  });
  return getStatement(session, st.id);
}

/** A line that won't appear in the books (e.g. a bank error the bank reverses later). Needs a reason. */
export async function excludeStatementLine(session: AuthenticatedSession, lineId: string, input: unknown) {
  assertCapability(session.role, "bank:reconcile");
  const parsed = z.object({ reason: z.string().trim().min(5).max(300) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Give a reason of at least 5 characters", parsed.error.issues);
  const found = await findLine(session, lineId);
  if (!found) throw new NotFoundError("Statement line");
  if (found.line.status !== "unmatched") throw new ConflictError(`This line is ${found.line.status}`);
  await prisma.$transaction(async (tx) => {
    await lockStatement(tx, found.st.id);
    await tx.bankStatementLine.update({ where: { id: found.line.id }, data: { status: "excluded", excludeReason: parsed.data.reason } });
  });
  return getStatement(session, found.st.id);
}

/** Books a statement line the ledger doesn't have yet (bank charges, interest) as a bank entry, and matches it. */
export async function bookStatementLine(session: AuthenticatedSession, lineId: string, input: unknown) {
  assertCapability(session.role, "bank:reconcile");
  assertCapability(session.role, "bank:entry");
  const parsed = z.object({ counterAccountId: z.string().uuid(), costCentreId: z.string().uuid().optional(), description: z.string().trim().min(3).max(300).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Choose the account the money came from or went to", parsed.error.issues);
  const found = await findLine(session, lineId);
  if (!found) throw new NotFoundError("Statement line");
  const { line, st } = found;
  if (line.status !== "unmatched") throw new ConflictError(`This line is ${line.status}`);
  const account = await findAccount(session, st.bankAccountId);
  const d: z.infer<typeof entrySchema> = {
    clientRequestId: randomUUID(), kind: line.amount.greaterThan(0) ? "receipt" : "payment", bankAccountId: st.bankAccountId,
    counterAccountId: parsed.data.counterAccountId, costCentreId: parsed.data.costCentreId, entryDate: isoDate(line.txnDate), amount: line.amount.abs().toNumber(),
    description: parsed.data.description ?? line.description.slice(0, 300).padEnd(3, "."), reference: line.reference ?? undefined,
  };
  checkEntryInput(d, account!);
  await prisma.$transaction(async (tx) => {
    await lockStatement(tx, st.id);
    const { journalEntryId } = await writeEntry(tx, session, d, account!);
    const bankLine = await tx.journalLine.findFirst({ where: { journalEntryId: journalEntryId!, accountId: account!.ledgerAccountId } });
    await tx.bankMatch.create({ data: { orgId: session.orgId, statementLineId: line.id, journalLineId: bankLine!.id, amount: line.amount, createdById: session.userId } });
    const res = await tx.bankStatementLine.updateMany({ where: { id: line.id, status: "unmatched" }, data: { status: "matched" } });
    if (res.count !== 1) throw new ConflictError("This line changed meanwhile -- reload");
  });
  return getStatement(session, st.id);
}

/** Matches every unmatched line that has exactly one candidate of the same amount in the date window. */
export async function autoMatchStatement(session: AuthenticatedSession, statementId: string) {
  assertCapability(session.role, "bank:reconcile");
  const { suggestions } = await getMatchCandidates(session, statementId);
  const claimed = new Set<string>();
  let matched = 0;
  for (const [lineId, cands] of Object.entries(suggestions)) {
    const free = cands.filter((c) => !claimed.has(c.journalLineId));
    // Only an unambiguous candidate (also not the only candidate of another line) is taken automatically.
    const others = Object.entries(suggestions).filter(([id]) => id !== lineId).flatMap(([, c]) => c.map((x) => x.journalLineId));
    if (free.length !== 1 || others.includes(free[0]!.journalLineId)) continue;
    await matchStatementLine(session, lineId, { journalLineIds: [free[0]!.journalLineId] });
    claimed.add(free[0]!.journalLineId);
    matched += 1;
  }
  return { matched, statement: await getStatement(session, statementId) };
}

/** Completes the reconciliation: every line matched or excluded, earlier statements reconciled, difference zero. */
export async function completeReconciliation(session: AuthenticatedSession, statementId: string) {
  assertCapability(session.role, "bank:reconcile");
  const st = await findStatement(session, statementId);
  if (!st) throw new NotFoundError("Bank statement");
  if (st.reconciledAt) return getStatement(session, st.id);
  const unmatched = st.lines.filter((l) => l.status === "unmatched").length;
  if (unmatched) throw new ConflictError(`${unmatched} statement line${unmatched === 1 ? " is" : "s are"} still unmatched`);
  const earlier = await prisma.bankStatement.count({ where: { bankAccountId: st.bankAccountId, periodEnd: { lt: st.periodEnd }, reconciledAt: null } });
  if (earlier) throw new ConflictError("Reconcile this account's earlier statements first");
  const rec = await reconciliationOf(st);
  if (!D(rec.difference).isZero()) throw new ConflictError(`The reconciliation is out by ${rec.difference} ${st.bankAccount.currency.trim()} (adjusted bank ${rec.adjustedBank}, adjusted book ${rec.adjustedBook})`);
  await prisma.$transaction(async (tx) => {
    await lockStatement(tx, st.id);
    await tx.bankStatement.update({ where: { id: st.id }, data: { reconciledAt: new Date(), reconciledById: session.userId } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "bank_statement", entityId: st.id, action: "transition", afterValue: { reconciled: true, ...rec } });
  });
  return getStatement(session, st.id);
}
