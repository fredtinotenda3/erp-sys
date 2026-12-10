// Budgets (migration 20261213130000). See docs/BUDGETS.md.
//
// A budget is an income-and-expense plan for one calendar year in ONE currency, organization-wide or for one
// branch: an amount per income/expense account per month. Drafts are edited freely; approval locks a budget
// and supersedes the previously approved one for the same year / currency / branch. Changing an approved
// budget means copying it to a new version. Budget-versus-actual reads posted ledger activity in the same
// currency (and branch, and cost centre for a department budget) -- no conversion, no allocation.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, todayUtc, ZERO } from "../receivables/ar-math";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const amount = z.number().finite().nonnegative().max(1e11).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places");
const linesSchema = z.array(z.object({ accountId: z.string().uuid(), months: z.array(amount).length(12, "Give 12 monthly amounts") }).strict()).max(500)
  .refine((ls) => new Set(ls.map((l) => l.accountId)).size === ls.length, "Each account may appear only once");

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  fiscalYear: z.number().int().min(2000).max(2200),
  currency: z.string().trim().toUpperCase().length(3),
  branchId: z.string().uuid().optional(),
  // A department / cost-centre budget (migration 20261214090000); omitted = the whole organization or branch.
  costCentreId: z.string().uuid().optional(),
  notes: z.string().trim().min(1).max(2000).optional(),
  lines: linesSchema.optional(),
}).strict();

const updateSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  notes: z.string().trim().min(1).max(2000).nullable().optional(),
  lines: linesSchema.optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

function scope(session: AuthenticatedSession): Prisma.BudgetWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { OR: [{ branchId: null }, { branchId: { in: [...session.branchIds] } }] };
}

async function find(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.budget.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: { lines: true } });
}
type Row = NonNullable<Awaited<ReturnType<typeof find>>>;

async function view(b: Row) {
  const accounts = await prisma.ledgerAccount.findMany({ where: { id: { in: [...new Set(b.lines.map((l) => l.accountId))] } }, select: { id: true, code: true, name: true, type: true } });
  const byAccount = new Map<string, Prisma.Decimal[]>();
  for (const l of b.lines) {
    const m = byAccount.get(l.accountId) ?? Array.from({ length: 12 }, () => ZERO);
    m[l.month - 1] = l.amount;
    byAccount.set(l.accountId, m);
  }
  const lines = accounts
    .sort((x, y) => x.code.localeCompare(y.code))
    .map((a) => {
      const m = byAccount.get(a.id)!;
      return { account: a, months: m.map((x) => x.toString()), total: m.reduce((t, x) => t.add(x), ZERO).toString() };
    });
  const sumType = (t: string) => lines.filter((l) => l.account.type === t).reduce((s, l) => s.add(l.total), ZERO);
  return {
    id: b.id, name: b.name, fiscalYear: b.fiscalYear, currency: b.currency.trim(), branchId: b.branchId, costCentreId: b.costCentreId, version: b.version, copiedFromId: b.copiedFromId,
    status: b.status, notes: b.notes, approvedAt: b.approvedAt, createdAt: b.createdAt,
    totals: { income: sumType("income").toString(), expense: sumType("expense").toString(), net: sumType("income").sub(sumType("expense")).toString() },
    lines,
  };
}
export type BudgetView = Awaited<ReturnType<typeof view>>;

export async function getBudget(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "budget:read");
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  return view(b);
}

export async function listBudgets(session: AuthenticatedSession, filter: { fiscalYear?: number } = {}) {
  assertCapability(session.role, "budget:read");
  const rows = await prisma.budget.findMany({ where: { orgId: session.orgId, ...scope(session), ...(filter.fiscalYear ? { fiscalYear: filter.fiscalYear } : {}) }, include: { lines: true }, orderBy: [{ fiscalYear: "desc" }, { currency: "asc" }, { version: "desc" }] });
  return Promise.all(rows.map(view));
}

async function lineRows(session: AuthenticatedSession, budgetId: string, currency: string, lines: z.infer<typeof linesSchema>) {
  const accounts = await prisma.ledgerAccount.findMany({ where: { orgId: session.orgId, id: { in: lines.map((l) => l.accountId) } } });
  if (accounts.length !== lines.length) throw new ValidationError("An account is not part of this organization's chart");
  for (const a of accounts) if (a.type !== "income" && a.type !== "expense") throw new ValidationError(`${a.code} is a ${a.type} account: budgets cover income and expense accounts`);
  const decimals = (await prisma.currency.findUnique({ where: { code: currency } }))!.decimals;
  const out: Prisma.BudgetLineCreateManyInput[] = [];
  for (const l of lines) {
    l.months.forEach((v, i) => {
      if (!fitsCurrency(v, decimals)) throw new ValidationError(`Too many decimal places for ${currency}`);
      if (v > 0) out.push({ orgId: session.orgId, budgetId, accountId: l.accountId, month: i + 1, amount: D(v) });
    });
  }
  return out;
}

/** 201 new / 200 replayed. */
export async function createBudget(session: AuthenticatedSession, input: unknown): Promise<{ budget: BudgetView; replayed: boolean }> {
  assertCapability(session.role, "budget:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid budget", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.budget.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.fiscalYear !== d.fiscalYear || prior.currency.trim() !== d.currency) throw new ConflictError("clientRequestId was already used for a different budget");
    return { budget: await getBudget(session, prior.id), replayed: true };
  }
  if (!(await prisma.currency.findUnique({ where: { code: d.currency } }))) throw new ValidationError(`Unknown currency "${d.currency}"`);
  if (d.branchId) assertBranchAccess(session, d.branchId);
  if (d.costCentreId && !(await prisma.costCentre.findFirst({ where: { orgId: session.orgId, id: d.costCentreId, isActive: true } }))) throw new ValidationError("costCentreId is not an active cost centre of this organization");
  const id = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`budget:${session.orgId}:${d.fiscalYear}:${d.currency}:${d.branchId ?? "org"}:${d.costCentreId ?? "all"}`}))`;
    const last = await tx.budget.aggregate({ where: { orgId: session.orgId, fiscalYear: d.fiscalYear, currency: d.currency, branchId: d.branchId ?? null, costCentreId: d.costCentreId ?? null }, _max: { version: true } });
    const b = await tx.budget.create({ data: { orgId: session.orgId, name: d.name, fiscalYear: d.fiscalYear, currency: d.currency, branchId: d.branchId ?? null, costCentreId: d.costCentreId ?? null, version: (last._max.version ?? 0) + 1, notes: d.notes ?? null, clientRequestId: d.clientRequestId, createdById: session.userId } });
    if (d.lines?.length) await tx.budgetLine.createMany({ data: await lineRows(session, b.id, d.currency, d.lines) });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId ?? null, actorUserId: session.userId, entityType: "budget", entityId: b.id, action: "create", afterValue: { name: d.name, fiscalYear: d.fiscalYear, currency: d.currency, version: b.version } });
    return b.id;
  });
  return { budget: await getBudget(session, id), replayed: false };
}

/** Draft only. `lines` replaces the whole grid. */
export async function updateBudget(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "budget:manage");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid budget update", parsed.error.issues);
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  if (b.status !== "draft") throw new ConflictError("An approved budget is locked: copy it to a new version");
  const d = parsed.data;
  const rows = d.lines ? await lineRows(session, b.id, b.currency.trim(), d.lines) : null;
  await prisma.$transaction(async (tx) => {
    await tx.budget.update({ where: { id: b.id }, data: { ...(d.name !== undefined ? { name: d.name } : {}), ...(d.notes !== undefined ? { notes: d.notes } : {}) } });
    if (rows) {
      await tx.budgetLine.deleteMany({ where: { budgetId: b.id } });
      if (rows.length) await tx.budgetLine.createMany({ data: rows });
    }
    await recordAudit(tx, { orgId: session.orgId, branchId: b.branchId, actorUserId: session.userId, entityType: "budget", entityId: b.id, action: "update", afterValue: { name: d.name, lines: d.lines?.length } });
  });
  return getBudget(session, b.id);
}

export async function approveBudget(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "budget:manage");
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  if (b.status === "approved") return view(b);
  if (b.status !== "draft") throw new ConflictError(`A ${b.status} budget can't be approved`);
  if (!b.lines.length) throw new ConflictError("An empty budget can't be approved");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`budget:${session.orgId}:${b.fiscalYear}:${b.currency.trim()}:${b.branchId ?? "org"}:${b.costCentreId ?? "all"}`}))`;
    const previous = await tx.budget.findFirst({ where: { orgId: session.orgId, fiscalYear: b.fiscalYear, currency: b.currency, branchId: b.branchId, costCentreId: b.costCentreId, status: "approved" } });
    if (previous) await tx.budget.update({ where: { id: previous.id }, data: { status: "superseded" } });
    const res = await tx.budget.updateMany({ where: { id: b.id, status: "draft" }, data: { status: "approved", approvedById: session.userId, approvedAt: new Date(), updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This budget changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: b.branchId, actorUserId: session.userId, entityType: "budget", entityId: b.id, action: "transition", beforeValue: { status: "draft" }, afterValue: { status: "approved", supersedes: previous?.id ?? null } });
  });
  return getBudget(session, b.id);
}

/** A new draft version with the same lines. 201 new / 200 replayed. */
export async function copyBudget(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "budget:manage");
  const parsed = z.object({ clientRequestId: z.string().uuid(), name: z.string().trim().min(1).max(120).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid copy request", parsed.error.issues);
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  const prior = await prisma.budget.findFirst({ where: { orgId: session.orgId, clientRequestId: parsed.data.clientRequestId } });
  if (prior) {
    if (prior.copiedFromId !== b.id) throw new ConflictError("clientRequestId was already used for a different budget");
    return { budget: await getBudget(session, prior.id), replayed: true };
  }
  const newId = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`budget:${session.orgId}:${b.fiscalYear}:${b.currency.trim()}:${b.branchId ?? "org"}:${b.costCentreId ?? "all"}`}))`;
    const last = await tx.budget.aggregate({ where: { orgId: session.orgId, fiscalYear: b.fiscalYear, currency: b.currency, branchId: b.branchId, costCentreId: b.costCentreId }, _max: { version: true } });
    const version = (last._max.version ?? 0) + 1;
    const n = await tx.budget.create({ data: { orgId: session.orgId, name: parsed.data.name ?? `${b.name.replace(/ \(v\d+\)$/, "")} (v${version})`, fiscalYear: b.fiscalYear, currency: b.currency, branchId: b.branchId, costCentreId: b.costCentreId, version, copiedFromId: b.id, notes: b.notes, clientRequestId: parsed.data.clientRequestId, createdById: session.userId } });
    if (b.lines.length) await tx.budgetLine.createMany({ data: b.lines.map((l) => ({ orgId: session.orgId, budgetId: n.id, accountId: l.accountId, month: l.month, amount: l.amount })) });
    await recordAudit(tx, { orgId: session.orgId, branchId: b.branchId, actorUserId: session.userId, entityType: "budget", entityId: n.id, action: "create", afterValue: { copiedFrom: b.id, version } });
    return n.id;
  });
  return { budget: await getBudget(session, newId), replayed: false };
}

export async function deleteBudget(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "budget:manage");
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  if (b.status !== "draft") throw new ConflictError("Only a draft budget can be deleted");
  if (await prisma.budget.count({ where: { copiedFromId: b.id } })) throw new ConflictError("Another budget was copied from this one");
  await prisma.$transaction(async (tx) => {
    await tx.budget.delete({ where: { id: b.id } });
    await recordAudit(tx, { orgId: session.orgId, branchId: b.branchId, actorUserId: session.userId, entityType: "budget", entityId: b.id, action: "delete", beforeValue: { name: b.name, fiscalYear: b.fiscalYear } });
  });
  return { deleted: true };
}

/**
 * Budget against posted ledger activity, per account and month, for the budget's year, currency and branch.
 * Months after `throughMonth` (default: the current month for the current year, 12 for past years) report
 * actuals as null -- not yet happened, not zero. Accounts with activity but no budget are listed as unbudgeted.
 */
export async function getBudgetVsActual(session: AuthenticatedSession, id: string, filter: { throughMonth?: number } = {}) {
  assertCapability(session.role, "budget:read");
  assertCapability(session.role, "gl:read");
  const b = await find(session, id);
  if (!b) throw new NotFoundError("Budget");
  const budget = await view(b);
  const today = todayUtc();
  const defaultThrough = b.fiscalYear < today.getUTCFullYear() ? 12 : b.fiscalYear > today.getUTCFullYear() ? 0 : today.getUTCMonth() + 1;
  const through = Math.min(Math.max(Math.trunc(filter.throughMonth ?? defaultThrough), 0), 12);
  const rows = await prisma.$queryRaw<{ account_id: string; code: string; name: string; type: string; month: number; amount: Prisma.Decimal }[]>`
    SELECT a.id AS account_id, a.code, a.name, a.type::text AS type, EXTRACT(MONTH FROM e.entry_date)::int AS month,
           sum(CASE WHEN a.type::text = 'income' THEN l.credit - l.debit ELSE l.debit - l.credit END) AS amount
      FROM journal_line l JOIN journal_entry e ON e.id = l.journal_entry_id JOIN ledger_account a ON a.id = l.account_id
     WHERE e.org_id = ${session.orgId}::uuid AND e.currency = ${b.currency.trim()} AND a.type::text IN ('income', 'expense')
       AND e.entry_date BETWEEN make_date(${b.fiscalYear}, 1, 1) AND make_date(${b.fiscalYear}, 12, 31)
       AND (${b.branchId}::uuid IS NULL OR e.branch_id = ${b.branchId}::uuid)
       AND (${b.costCentreId}::uuid IS NULL OR l.cost_centre_id = ${b.costCentreId}::uuid)
       AND e.source_type <> 'year_end'
     GROUP BY a.id, a.code, a.name, a.type, month`;
  const actual = new Map<string, Prisma.Decimal[]>();
  const meta = new Map<string, { id: string; code: string; name: string; type: string }>();
  for (const r of rows) {
    meta.set(r.account_id, { id: r.account_id, code: r.code, name: r.name, type: r.type });
    const m = actual.get(r.account_id) ?? Array.from({ length: 12 }, () => ZERO);
    m[r.month - 1] = D(r.amount);
    actual.set(r.account_id, m);
  }
  for (const l of budget.lines) meta.set(l.account.id, l.account);
  const accountIds = [...meta.keys()].sort((x, y) => meta.get(x)!.code.localeCompare(meta.get(y)!.code));
  const lines = accountIds.map((aid) => {
    const bl = budget.lines.find((l) => l.account.id === aid);
    const bm = bl ? bl.months.map(D) : Array.from({ length: 12 }, () => ZERO);
    const am = actual.get(aid) ?? Array.from({ length: 12 }, () => ZERO);
    const budgetYtd = bm.slice(0, through).reduce((t, x) => t.add(x), ZERO);
    const actualYtd = am.slice(0, through).reduce((t, x) => t.add(x), ZERO);
    const a = meta.get(aid)!;
    // Favourable variance: more income, or less expense, than budgeted.
    const variance = a.type === "income" ? actualYtd.sub(budgetYtd) : budgetYtd.sub(actualYtd);
    return {
      account: a, budgeted: !!bl,
      months: bm.map((x, i) => ({ month: i + 1, budget: x.toString(), actual: i < through ? am[i]!.toString() : null })),
      budgetYearTotal: bm.reduce((t, x) => t.add(x), ZERO).toString(), budgetToDate: budgetYtd.toString(), actualToDate: actualYtd.toString(),
      varianceToDate: variance.toString(), variancePercent: budgetYtd.isZero() ? null : Math.round(variance.div(budgetYtd).toNumber() * 1000) / 10,
    };
  });
  const tot = (type: string, f: "budgetToDate" | "actualToDate") => lines.filter((l) => l.account.type === type).reduce((t, l) => t.add(l[f]), ZERO);
  const net = (f: "budgetToDate" | "actualToDate") => tot("income", f).sub(tot("expense", f));
  return {
    budget: { id: budget.id, name: budget.name, fiscalYear: budget.fiscalYear, currency: budget.currency, branchId: budget.branchId, costCentreId: budget.costCentreId, status: budget.status, version: budget.version },
    throughMonth: through,
    lines,
    totals: {
      income: { budget: tot("income", "budgetToDate").toString(), actual: tot("income", "actualToDate").toString() },
      expense: { budget: tot("expense", "budgetToDate").toString(), actual: tot("expense", "actualToDate").toString() },
      net: { budget: net("budgetToDate").toString(), actual: net("actualToDate").toString(), variance: net("actualToDate").sub(net("budgetToDate")).toString() },
    },
  };
}
export type BudgetVsActual = Awaited<ReturnType<typeof getBudgetVsActual>>;
