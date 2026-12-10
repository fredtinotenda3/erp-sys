// General ledger: chart of accounts, manual journals, journal reads and the backfill of automatic
// postings for documents that predate the ledger. Core, industry-agnostic (migration 20261212100000).
//
//  - Accounts: code + name + type (asset / liability / equity / income / expense). Never deleted;
//    deactivate instead. System accounts (the ones automatic posting uses) keep their key and type
//    and stay active; their code and name can be changed.
//  - Manual journals: one currency, dated (not in the future), balanced, at least two lines, each line
//    either a debit or a credit. They may not post to the AR/AP control accounts (those must equal the
//    sub-ledgers -- use a credit note / debit note instead). A manual journal is corrected by
//    reversing it (once, with a reason); automatic entries are reversed by voiding their document.
//  - Scope: OWNER_ADMIN sees every entry; other ledger users see entries of their branches plus
//    organization-level ones (manual journals without a branch).
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";
import { CONTROL_KEYS, ensureDefaultChart } from "./chart";
import { nextEntryNumber, postLedgerForDocument, type PostableKind } from "./posting";

const D = (v: DecimalInput) => new Prisma.Decimal(v);
export const ACCOUNT_TYPES = ["asset", "liability", "equity", "income", "expense"] as const;
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const codeSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/, "Use 1-20 letters, digits, dots or dashes");
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

function accountView(a: Prisma.LedgerAccountGetPayload<object>) {
  return { id: a.id, code: a.code, name: a.name, type: a.type, systemKey: a.systemKey, description: a.description, isActive: a.isActive, createdAt: a.createdAt, updatedAt: a.updatedAt };
}
export type LedgerAccountView = ReturnType<typeof accountView>;

/** The chart (system accounts are created on first use). Readable by ledger users and by bill clerks (to pick an account). */
export async function listAccounts(session: AuthenticatedSession, filter: { includeInactive?: boolean; type?: string } = {}) {
  if (!(["OWNER_ADMIN", "FINANCE_MANAGER"].includes(session.role))) assertCapability(session.role, "bill:create");
  if (filter.type && !(ACCOUNT_TYPES as readonly string[]).includes(filter.type)) throw new ValidationError("Invalid account type");
  await prisma.$transaction((tx) => ensureDefaultChart(tx, session.orgId));
  const rows = await prisma.ledgerAccount.findMany({
    where: { orgId: session.orgId, ...(filter.includeInactive ? {} : { isActive: true }), ...(filter.type ? { type: filter.type as (typeof ACCOUNT_TYPES)[number] } : {}) },
    orderBy: [{ code: "asc" }],
  });
  return rows.map(accountView);
}

const createAccountSchema = z.object({
  code: codeSchema,
  name: z.string().trim().min(1).max(120),
  type: z.enum(ACCOUNT_TYPES),
  description: z.string().trim().min(1).max(500).optional(),
}).strict();

export async function createAccount(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "gl:manage");
  const parsed = createAccountSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid account", parsed.error.issues);
  const d = parsed.data;
  try {
    const a = await prisma.$transaction(async (tx) => {
      await ensureDefaultChart(tx, session.orgId);
      const row = await tx.ledgerAccount.create({ data: { orgId: session.orgId, code: d.code, name: d.name, type: d.type, description: d.description ?? null, createdById: session.userId } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "ledger_account", entityId: row.id, action: "create", afterValue: { code: d.code, name: d.name, type: d.type } });
      return row;
    });
    return accountView(a);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(`Account code ${d.code} is already used`);
    throw err;
  }
}

const updateAccountSchema = z.object({
  code: codeSchema.optional(),
  name: z.string().trim().min(1).max(120).optional(),
  type: z.enum(ACCOUNT_TYPES).optional(),
  description: z.string().trim().min(1).max(500).nullable().optional(),
  isActive: z.boolean().optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

export async function updateAccount(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "gl:manage");
  const parsed = updateAccountSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid account update", parsed.error.issues);
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Account");
  const before = await prisma.ledgerAccount.findFirst({ where: { orgId: session.orgId, id } });
  if (!before) throw new NotFoundError("Account");
  const d = parsed.data;
  if (before.systemKey && d.isActive === false) throw new ConflictError("A system account can't be deactivated: automatic postings use it");
  if (d.type && d.type !== before.type) {
    if (before.systemKey) throw new ConflictError("A system account's type can't change");
    if (await prisma.journalLine.count({ where: { orgId: session.orgId, accountId: id } })) throw new ConflictError("This account has postings; its type can't change (its history would change meaning)");
  }
  try {
    const a = await prisma.$transaction(async (tx) => {
      const row = await tx.ledgerAccount.update({
        where: { id },
        data: {
          ...(d.code !== undefined ? { code: d.code } : {}), ...(d.name !== undefined ? { name: d.name } : {}), ...(d.type !== undefined ? { type: d.type } : {}),
          ...(d.description !== undefined ? { description: d.description } : {}), ...(d.isActive !== undefined ? { isActive: d.isActive } : {}),
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId, actorUserId: session.userId, entityType: "ledger_account", entityId: id, action: "update",
        beforeValue: { code: before.code, name: before.name, type: before.type, isActive: before.isActive }, afterValue: d,
      });
      return row;
    });
    return accountView(a);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(`Account code ${d.code} is already used`);
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Journals
// ---------------------------------------------------------------------------

const JOURNAL_INCLUDE = {
  lines: { orderBy: { lineNo: "asc" }, include: { account: { select: { id: true, code: true, name: true, type: true } } } },
  reversedBy: { select: { id: true, entryNumber: true } },
  reversesEntry: { select: { id: true, entryNumber: true } },
} satisfies Prisma.JournalEntryInclude;
type JournalRow = Prisma.JournalEntryGetPayload<{ include: typeof JOURNAL_INCLUDE }>;

/** Where clause for the entries a ledger user may see. */
export function journalScope(session: AuthenticatedSession): Prisma.JournalEntryWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { OR: [{ branchId: null }, { branchId: { in: [...session.branchIds] } }] };
}

/** Where the entry came from, for a link back to its document. */
const SOURCE_PATH: Record<string, string> = {
  invoice: "/invoices", credit_note: "/credit-notes", customer_payment: "/payments", customer_refund: "/refunds",
  supplier_invoice: "/payables/bills", debit_note: "/payables/debit-notes", supplier_payment: "/payables/payments",
  bank_entry: "/bank/entries", fixed_asset: "/assets",
};

function journalView(e: JournalRow) {
  const debit = e.lines.reduce((t, l) => t.add(l.debit), ZERO);
  return {
    id: e.id,
    entryNumber: e.entryNumber,
    entryDate: isoDate(e.entryDate),
    branchId: e.branchId,
    currency: e.currency.trim(),
    sourceType: e.sourceType,
    sourceEvent: e.sourceEvent,
    sourceRef: e.sourceRef,
    sourceLink: e.sourceId && SOURCE_PATH[e.sourceType] ? `${SOURCE_PATH[e.sourceType]}/${e.sourceId}` : null,
    memo: e.memo,
    reverses: e.reversesEntry ? { id: e.reversesEntry.id, entryNumber: e.reversesEntry.entryNumber } : null,
    reversedBy: e.reversedBy ? { id: e.reversedBy.id, entryNumber: e.reversedBy.entryNumber } : null,
    total: debit.toString(),
    lines: e.lines.map((l) => ({ lineNo: l.lineNo, account: l.account, debit: l.debit.toString(), credit: l.credit.toString(), memo: l.memo })),
    createdAt: e.createdAt,
  };
}
export type JournalView = ReturnType<typeof journalView>;

async function findJournalInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.journalEntry.findFirst({ where: { orgId: session.orgId, id, ...journalScope(session) }, include: JOURNAL_INCLUDE });
}

export async function getJournal(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "gl:read");
  const e = await findJournalInScope(session, id);
  if (!e) throw new NotFoundError("Journal entry");
  return journalView(e);
}

export async function listJournals(session: AuthenticatedSession, filter: { from?: string; to?: string; sourceType?: string; accountId?: string; currency?: string; search?: string; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "gl:read");
  const from = filter.from ? parseIsoDate(filter.from) : null;
  const to = filter.to ? parseIsoDate(filter.to) : null;
  if ((filter.from && !from) || (filter.to && !to)) throw new ValidationError("Dates must be real dates in the format YYYY-MM-DD");
  if (filter.accountId && !z.string().uuid().safeParse(filter.accountId).success) throw new ValidationError("Invalid accountId");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const search = filter.search?.trim();
  const where: Prisma.JournalEntryWhereInput = {
    orgId: session.orgId,
    AND: [
      journalScope(session),
      ...(from || to ? [{ entryDate: { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) } }] : []),
      ...(filter.sourceType ? [{ sourceType: filter.sourceType }] : []),
      ...(filter.currency ? [{ currency: filter.currency.trim().toUpperCase() }] : []),
      ...(filter.accountId ? [{ lines: { some: { accountId: filter.accountId } } }] : []),
      ...(search ? [{ OR: [{ entryNumber: { contains: search, mode: "insensitive" as const } }, { sourceRef: { contains: search, mode: "insensitive" as const } }, { memo: { contains: search, mode: "insensitive" as const } }] }] : []),
    ],
  };
  const [total, rows] = await Promise.all([
    prisma.journalEntry.count({ where }),
    prisma.journalEntry.findMany({ where, include: JOURNAL_INCLUDE, orderBy: [{ entryDate: "desc" }, { entryNumber: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map(journalView) };
}

const amount = z.number().finite().min(0).max(1e10).refine(hasAtMost4dp, "At most 4 decimal places");
const manualSchema = z.object({
  clientRequestId: z.string().uuid(),
  entryDate: dateSchema,
  currency: z.string().trim().length(3),
  branchId: z.string().uuid().nullable().optional(),
  memo: z.string().trim().min(3, "Describe the journal (at least 3 characters)").max(500),
  lines: z.array(z.object({
    accountId: z.string().uuid(),
    debit: amount.optional(),
    credit: amount.optional(),
    memo: z.string().trim().min(1).max(200).optional(),
    // Optional cost centre / department (migration 20261214090000).
    costCentreId: z.string().uuid().optional(),
  }).strict().refine((l) => ((l.debit ?? 0) > 0) !== ((l.credit ?? 0) > 0), "Each line is either a debit or a credit (one of them greater than zero)")).min(2, "A journal needs at least two lines").max(100),
}).strict();

/** 201 new, 200 + replayed for a retry of the same clientRequestId. */
export async function createManualJournal(session: AuthenticatedSession, input: unknown): Promise<{ journal: JournalView; replayed: boolean }> {
  assertCapability(session.role, "gl:journal");
  const parsed = manualSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid journal", parsed.error.issues);
  const d = parsed.data;
  const currency = d.currency.toUpperCase();
  const replay = async () => {
    const e = await prisma.journalEntry.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, include: JOURNAL_INCLUDE });
    if (!e) return null;
    if (e.sourceType !== "manual" || e.memo !== d.memo || e.currency.trim() !== currency) throw new ConflictError("clientRequestId was already used for a different journal");
    return { journal: journalView(e), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const entryDate = parseIsoDate(d.entryDate);
  if (!entryDate) throw new ValidationError("entryDate must be a real date");
  if (entryDate.getTime() > todayUtc().getTime()) throw new ValidationError("A journal can't be dated in the future");
  if (d.branchId) {
    assertBranchAccess(session, d.branchId);
    if (!(await prisma.branch.findFirst({ where: { orgId: session.orgId, id: d.branchId } }))) throw new NotFoundError("Branch");
  }
  const cur = await prisma.currency.findUnique({ where: { code: currency } });
  if (!cur) throw new ValidationError(`Unknown currency code "${currency}"`);
  let dr = ZERO;
  let crd = ZERO;
  for (const l of d.lines) {
    for (const v of [l.debit ?? 0, l.credit ?? 0]) if (!fitsCurrency(v, cur.decimals)) throw new ValidationError(`Amounts can have at most ${cur.decimals} decimal places in ${currency}`);
    dr = dr.add(D(l.debit ?? 0));
    crd = crd.add(D(l.credit ?? 0));
  }
  if (!dr.equals(crd)) throw new ValidationError(`The journal doesn't balance: debits ${dr.toString()}, credits ${crd.toString()}`);

  try {
    const id = await prisma.$transaction(async (tx) => {
      await ensureDefaultChart(tx, session.orgId);
      const accounts = await tx.ledgerAccount.findMany({ where: { orgId: session.orgId, id: { in: [...new Set(d.lines.map((l) => l.accountId))] } } });
      const byId = new Map(accounts.map((a) => [a.id, a]));
      for (const l of d.lines) {
        const a = byId.get(l.accountId);
        if (!a) throw new ValidationError("A line's accountId does not refer to an account of this organization");
        if (!a.isActive) throw new ValidationError(`Account ${a.code} is inactive`);
        if (a.systemKey && (CONTROL_KEYS as readonly string[]).includes(a.systemKey)) {
          throw new ValidationError(`Account ${a.code} (${a.name}) is a control account: it must equal the ${a.systemKey === "accounts_receivable" ? "receivables" : "payables"} sub-ledger, so change it with a ${a.systemKey === "accounts_receivable" ? "credit note" : "debit note"} instead`);
        }
      }
      const ccIds = [...new Set(d.lines.map((l) => l.costCentreId).filter((x): x is string => !!x))];
      if (ccIds.length && (await tx.costCentre.count({ where: { orgId: session.orgId, id: { in: ccIds }, isActive: true } })) !== ccIds.length) {
        throw new ValidationError("A cost centre is unknown or inactive");
      }
      const entryNumber = await nextEntryNumber(tx, session.orgId);
      const e = await tx.journalEntry.create({
        data: { orgId: session.orgId, branchId: d.branchId ?? null, entryNumber, entryDate, currency, sourceType: "manual", memo: d.memo, clientRequestId: d.clientRequestId, createdById: session.userId },
      });
      await tx.journalLine.createMany({
        data: d.lines.map((l, i) => ({ orgId: session.orgId, journalEntryId: e.id, lineNo: i + 1, accountId: l.accountId, debit: D(l.debit ?? 0), credit: D(l.credit ?? 0), memo: l.memo ?? null, costCentreId: l.costCentreId ?? null })),
      });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: d.branchId ?? null, actorUserId: session.userId, entityType: "journal_entry", entityId: e.id, action: "create",
        afterValue: { entryNumber, entryDate: d.entryDate, currency, total: dr.toString(), lineCount: d.lines.length }, reason: d.memo,
      });
      return e.id;
    });
    return { journal: await getJournal(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw err;
  }
}

export async function reverseJournal(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "gl:journal");
  const parsed = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500), entryDate: dateSchema.optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to reverse a journal", parsed.error.issues);
  const e = await findJournalInScope(session, id);
  if (!e) throw new NotFoundError("Journal entry");
  if (e.sourceType !== "manual") throw new ConflictError("An automatic entry is reversed by voiding its document, so the sub-ledger and the ledger stay equal");
  if (e.reversesEntryId) throw new ConflictError("A reversal can't itself be reversed; post a new journal instead");
  if (e.reversedBy) return getJournal(session, e.reversedBy.id); // idempotent
  const entryDate = parsed.data.entryDate ? parseIsoDate(parsed.data.entryDate) : todayUtc();
  if (!entryDate) throw new ValidationError("entryDate must be a real date");
  if (entryDate.getTime() < e.entryDate.getTime()) throw new ValidationError("A reversal can't be dated before the journal it reverses");
  if (entryDate.getTime() > todayUtc().getTime()) throw new ValidationError("A reversal can't be dated in the future");
  try {
    const rid = await prisma.$transaction(async (tx) => {
      const entryNumber = await nextEntryNumber(tx, session.orgId);
      const r = await tx.journalEntry.create({
        data: {
          orgId: session.orgId, branchId: e.branchId, entryNumber, entryDate, currency: e.currency.trim(), sourceType: "manual",
          reversesEntryId: e.id, memo: `Reversal of ${e.entryNumber}: ${parsed.data.reason}`, createdById: session.userId,
        },
      });
      await tx.journalLine.createMany({ data: e.lines.map((l) => ({ orgId: session.orgId, journalEntryId: r.id, lineNo: l.lineNo, accountId: l.accountId, debit: l.credit, credit: l.debit, memo: l.memo, costCentreId: l.costCentreId })) });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: e.branchId, actorUserId: session.userId, entityType: "journal_entry", entityId: r.id, action: "create",
        afterValue: { entryNumber, reverses: e.entryNumber, entryDate: isoDate(entryDate) }, reason: parsed.data.reason,
      });
      return r.id;
    });
    return getJournal(session, rid);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("This journal was reversed meanwhile");
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Backfill: documents that were committed before the ledger existed (or before an upgrade).
// ---------------------------------------------------------------------------

interface Pending { kind: PostableKind; id: string; voided: boolean }

async function pendingDocuments(orgId: string, limit: number): Promise<Pending[]> {
  // Every committed document with a non-zero value (it has a number) whose "post" entry is missing, plus voided ones whose
  // reversal is missing. Oldest first, so entry numbers follow the documents' own order.
  const rows = await prisma.$queryRaw<{ kind: PostableKind; id: string; voided: boolean }[]>`
    WITH docs AS (
      SELECT 'invoice'::text AS kind, id, status = 'void' AS voided, issue_date AS d, created_at FROM invoice i WHERE org_id = ${orgId}::uuid AND invoice_number IS NOT NULL AND EXISTS (SELECT 1 FROM invoice_line l WHERE l.invoice_id = i.id AND l.line_total <> 0)
      UNION ALL SELECT 'credit_note', id, status = 'void', issue_date, created_at FROM credit_note c WHERE org_id = ${orgId}::uuid AND credit_note_number IS NOT NULL AND EXISTS (SELECT 1 FROM credit_note_line l WHERE l.credit_note_id = c.id AND l.line_total <> 0)
      UNION ALL SELECT 'customer_payment', id, status = 'void', received_on, created_at FROM customer_payment WHERE org_id = ${orgId}::uuid
      UNION ALL SELECT 'customer_refund', id, status = 'void', refunded_on, created_at FROM customer_refund WHERE org_id = ${orgId}::uuid AND refund_number IS NOT NULL
      UNION ALL SELECT 'supplier_invoice', id, status = 'void', invoice_date, created_at FROM supplier_invoice b WHERE org_id = ${orgId}::uuid AND bill_number IS NOT NULL AND EXISTS (SELECT 1 FROM supplier_invoice_line l WHERE l.supplier_invoice_id = b.id AND l.line_total <> 0)
      UNION ALL SELECT 'debit_note', id, status = 'void', issue_date, created_at FROM debit_note n WHERE org_id = ${orgId}::uuid AND debit_note_number IS NOT NULL AND EXISTS (SELECT 1 FROM debit_note_line l WHERE l.debit_note_id = n.id AND l.line_total <> 0)
      UNION ALL SELECT 'supplier_payment', id, status = 'void', paid_on, created_at FROM supplier_payment WHERE org_id = ${orgId}::uuid AND payment_number IS NOT NULL
      UNION ALL SELECT 'bank_entry', id, status = 'void', entry_date, created_at FROM bank_entry WHERE org_id = ${orgId}::uuid
    )
    SELECT kind, id, voided FROM docs x
     WHERE NOT EXISTS (SELECT 1 FROM journal_entry j WHERE j.org_id = ${orgId}::uuid AND j.source_type = x.kind AND j.source_id = x.id AND j.source_event = 'post')
        OR (x.voided AND NOT EXISTS (SELECT 1 FROM journal_entry j WHERE j.org_id = ${orgId}::uuid AND j.source_type = x.kind AND j.source_id = x.id AND j.source_event = 'void'))
     ORDER BY d, created_at, id
     LIMIT ${limit}`;
  return rows;
}

/** How many committed documents still have no ledger entry. */
export async function countUnpostedDocuments(session: AuthenticatedSession) {
  assertCapability(session.role, "gl:read");
  return { pending: (await pendingDocuments(session.orgId, 100000)).length };
}

/**
 * Posts the missing entries (oldest documents first), each document in its own transaction.
 * Idempotent: safe to run again, and safe while documents are being posted (unique keys).
 */
export async function postMissingJournals(session: AuthenticatedSession, input: unknown = {}) {
  assertCapability(session.role, "gl:manage");
  const parsed = z.object({ limit: z.number().int().min(1).max(5000).optional() }).strict().safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid request", parsed.error.issues);
  const docs = await pendingDocuments(session.orgId, parsed.data.limit ?? 1000);
  let entries = 0;
  for (const doc of docs) {
    try {
      await prisma.$transaction(async (tx) => {
        const p = await postLedgerForDocument(tx, session.orgId, session.userId, { kind: doc.kind, id: doc.id, event: "post" });
        if (p) entries += 1;
        if (doc.voided && (await postLedgerForDocument(tx, session.orgId, session.userId, { kind: doc.kind, id: doc.id, event: "void" }))) entries += 1;
      });
    } catch (err) {
      // Someone else posted it at the same moment: the unique key held; nothing to do.
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002")) throw err;
    }
  }
  if (docs.length) {
    await prisma.$transaction((tx) => recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "organization", entityId: session.orgId, action: "update", reason: "gl_backfill", afterValue: { documents: docs.length, entries } }));
  }
  const remaining = (await pendingDocuments(session.orgId, 100000)).length;
  return { documents: docs.length, entries, remaining };
}
