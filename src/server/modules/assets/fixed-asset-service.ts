// Fixed assets (migration 20261213120000). See docs/FIXED_ASSETS.md.
//
// A register of long-lived assets with straight-line monthly depreciation, posted to the ledger:
//   acquire  (journal source fixed_asset / acquire)   -- see the three acquisition sources below
//   deprecia (journal source depreciation / post)     -- Dr depreciation expense, Cr accumulated depreciation
//   dispose  (journal source fixed_asset / dispose)   -- remove cost and accumulated depreciation (charged up to the month
//                                                        before disposal; none from then on), book proceeds,
//                                                        gain or loss to the asset_disposal account
// Monthly charge = (cost - salvage) / useful life in months, rounded to the currency's decimals; the final
// month takes the remainder, so the total charged (with any opening accumulated depreciation) is exactly
// cost - salvage. A month is charged once per asset (database-unique); a run catches up missing months.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";
import { ensureDefaultChart } from "../ledger/chart";
import { postSourcedEntry } from "../ledger/posting";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");
const monthSchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, "Use the format YYYY-MM");
const money = z.number().finite().nonnegative().max(1e10).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places");

const firstOfMonth = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
const addMonths = (d: Date, n: number) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
const monthEnd = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
const monthKey = (d: Date) => isoDate(d).slice(0, 7);
const monthsBetween = (a: Date, b: Date) => (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  name: z.string().trim().min(1).max(150),
  category: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(1000).optional(),
  branchId: z.string().uuid().optional(),
  machineId: z.string().uuid().optional(),
  acquisitionDate: dateSchema,
  currency: z.string().trim().toUpperCase().length(3),
  cost: money.refine((n) => n > 0, "Cost must be greater than zero"),
  salvageValue: money.optional(),
  usefulLifeMonths: z.number().int().min(1).max(1200),
  depreciationMethod: z.enum(["straight_line", "none"]),
  // First month charged; default: the month after acquisition.
  depreciationStart: monthSchema.optional(),
  source: z.enum(["bill", "opening", "other"]),
  sourceBillId: z.string().uuid().optional(),
  creditAccountId: z.string().uuid().optional(),
  openingAccumulated: money.optional(),
  // Defaults: the system fixed_assets / accumulated_depreciation / depreciation_expense accounts.
  assetAccountId: z.string().uuid().optional(),
  accumulatedAccountId: z.string().uuid().optional(),
  expenseAccountId: z.string().uuid().optional(),
}).strict()
  .refine((d) => d.source !== "bill" || d.sourceBillId, "Name the bill the asset was bought on")
  .refine((d) => d.source !== "other" || d.creditAccountId, "Name the account that paid for it (e.g. a bank account's ledger account or a loan)")
  .refine((d) => d.source === "opening" || !d.openingAccumulated, "Opening accumulated depreciation is for assets owned before Operis only");

function scope(session: AuthenticatedSession): Prisma.FixedAssetWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { OR: [{ branchId: null }, { branchId: { in: [...session.branchIds] } }] };
}

async function find(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.fixedAsset.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: { depreciation: { orderBy: { period: "asc" } } } });
}
type Row = NonNullable<Awaited<ReturnType<typeof find>>>;

function schedule(a: Pick<Row, "cost" | "salvageValue" | "usefulLifeMonths" | "openingAccumulated">, decimals: number) {
  const base = a.cost.sub(a.salvageValue);
  const monthly = base.div(a.usefulLifeMonths).toDecimalPlaces(decimals, Prisma.Decimal.ROUND_HALF_UP);
  return { base, monthly };
}

function view(a: Row, decimals: number, accounts: Map<string, { code: string; name: string }>) {
  const charged = a.depreciation.reduce((t, x) => t.add(x.amount), ZERO);
  const accumulated = a.openingAccumulated.add(charged);
  const { base, monthly } = schedule(a, decimals);
  const acc = (id: string | null) => (id ? { id, ...(accounts.get(id) ?? { code: "?", name: "?" }) } : null);
  const last = a.depreciation.at(-1);
  return {
    id: a.id, assetNumber: a.assetNumber, name: a.name, category: a.category, description: a.description, branchId: a.branchId, machineId: a.machineId,
    acquisitionDate: isoDate(a.acquisitionDate), currency: a.currency.trim(), cost: a.cost.toString(), salvageValue: a.salvageValue.toString(),
    usefulLifeMonths: a.usefulLifeMonths, depreciationMethod: a.depreciationMethod, depreciationStart: monthKey(a.depreciationStart),
    monthlyCharge: a.depreciationMethod === "straight_line" ? monthly.toString() : null,
    openingAccumulated: a.openingAccumulated.toString(), accumulatedDepreciation: accumulated.toString(), netBookValue: a.cost.sub(accumulated).toString(),
    fullyDepreciated: a.depreciationMethod === "straight_line" && accumulated.greaterThanOrEqualTo(base),
    depreciatedThrough: last ? monthKey(last.period) : null,
    source: a.source, sourceBillId: a.sourceBillId,
    accounts: { asset: acc(a.assetAccountId), accumulated: acc(a.accumulatedAccountId), expense: acc(a.expenseAccountId), credit: acc(a.creditAccountId), proceeds: acc(a.proceedsAccountId) },
    status: a.status, disposedOn: a.disposedOn ? isoDate(a.disposedOn) : null, disposalProceeds: a.disposalProceeds?.toString() ?? null, disposalNote: a.disposalNote,
    depreciation: a.depreciation.map((x) => ({ id: x.id, period: monthKey(x.period), amount: x.amount.toString() })),
    createdAt: a.createdAt,
  };
}
export type FixedAssetView = ReturnType<typeof view>;

async function viewsOf(rows: Row[]) {
  const ids = [...new Set(rows.flatMap((a) => [a.assetAccountId, a.accumulatedAccountId, a.expenseAccountId, a.creditAccountId, a.proceedsAccountId]).filter((x): x is string => !!x))];
  const accounts = new Map((await prisma.ledgerAccount.findMany({ where: { id: { in: ids } }, select: { id: true, code: true, name: true } })).map((a) => [a.id, a]));
  const curs = new Map((await prisma.currency.findMany({ where: { code: { in: [...new Set(rows.map((r) => r.currency.trim()))] } } })).map((c) => [c.code, c.decimals]));
  return rows.map((a) => view(a, curs.get(a.currency.trim()) ?? 2, accounts));
}

export async function getFixedAsset(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "asset:read");
  const a = await find(session, id);
  if (!a) throw new NotFoundError("Asset");
  return (await viewsOf([a]))[0]!;
}

export async function listFixedAssets(session: AuthenticatedSession, filter: { status?: string; category?: string } = {}) {
  assertCapability(session.role, "asset:read");
  const rows = await prisma.fixedAsset.findMany({
    where: { orgId: session.orgId, ...scope(session), ...(filter.status === "active" || filter.status === "disposed" ? { status: filter.status } : {}), ...(filter.category ? { category: filter.category } : {}) },
    include: { depreciation: { orderBy: { period: "asc" } } },
    orderBy: { assetNumber: "asc" },
  });
  const views = await viewsOf(rows);
  // Register totals per currency (never across currencies).
  const totals = new Map<string, { cost: Prisma.Decimal; accumulated: Prisma.Decimal; nbv: Prisma.Decimal; count: number }>();
  for (const v of views.filter((x) => x.status === "active")) {
    const t = totals.get(v.currency) ?? { cost: ZERO, accumulated: ZERO, nbv: ZERO, count: 0 };
    totals.set(v.currency, { cost: t.cost.add(v.cost), accumulated: t.accumulated.add(v.accumulatedDepreciation), nbv: t.nbv.add(v.netBookValue), count: t.count + 1 });
  }
  return { rows: views, totals: [...totals].map(([currency, t]) => ({ currency, cost: t.cost.toString(), accumulated: t.accumulated.toString(), netBookValue: t.nbv.toString(), count: t.count })) };
}

async function ledgerAccount(tx: Prisma.TransactionClient, orgId: string, id: string, label: string, types: string[]) {
  const a = await tx.ledgerAccount.findFirst({ where: { orgId, id } });
  if (!a) throw new ValidationError(`${label}: not an account of this organization`);
  if (!a.isActive) throw new ValidationError(`${label}: ${a.code} is inactive`);
  if (!types.includes(a.type)) throw new ValidationError(`${label}: ${a.code} is a ${a.type} account (expected ${types.join(" or ")})`);
  if (a.systemKey === "accounts_receivable" || a.systemKey === "accounts_payable") throw new ValidationError(`${label}: control accounts can't be used`);
  return a;
}

/** Registers an asset and posts its acquisition. 201 new / 200 replayed. */
export async function createFixedAsset(session: AuthenticatedSession, input: unknown): Promise<{ asset: FixedAssetView; replayed: boolean }> {
  assertCapability(session.role, "asset:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid asset", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.fixedAsset.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.name !== d.name || !prior.cost.equals(D(d.cost))) throw new ConflictError("clientRequestId was already used for a different asset");
    return { asset: await getFixedAsset(session, prior.id), replayed: true };
  }
  if (d.branchId) assertBranchAccess(session, d.branchId);
  const currency = await prisma.currency.findUnique({ where: { code: d.currency } });
  if (!currency) throw new ValidationError(`Unknown currency "${d.currency}"`);
  for (const [n, v] of [["Cost", d.cost], ["Salvage value", d.salvageValue ?? 0], ["Opening accumulated depreciation", d.openingAccumulated ?? 0]] as const) {
    if (!fitsCurrency(v, currency.decimals)) throw new ValidationError(`${n}: too many decimal places for ${d.currency}`);
  }
  const salvage = D(d.salvageValue ?? 0);
  const cost = D(d.cost);
  const opening = D(d.openingAccumulated ?? 0);
  if (salvage.greaterThanOrEqualTo(cost)) throw new ValidationError("The salvage value must be less than the cost");
  if (opening.greaterThan(cost.sub(salvage))) throw new ValidationError("Opening accumulated depreciation can't exceed cost less salvage value");
  const acquisitionDate = parseIsoDate(d.acquisitionDate)!;
  if (acquisitionDate.getTime() > todayUtc().getTime()) throw new ValidationError("The acquisition date can't be in the future");
  const depreciationStart = d.depreciationStart ? parseIsoDate(`${d.depreciationStart}-01`)! : addMonths(firstOfMonth(acquisitionDate), 1);
  if (depreciationStart < firstOfMonth(acquisitionDate)) throw new ValidationError("Depreciation can't start before the month of acquisition");
  if (d.machineId && !(await prisma.machine.findFirst({ where: { orgId: session.orgId, id: d.machineId } }))) throw new ValidationError("machineId is not a machine of this organization");

  const id = await prisma.$transaction(async (tx) => {
    const sys = await ensureDefaultChart(tx, session.orgId);
    const assetAcc = await ledgerAccount(tx, session.orgId, d.assetAccountId ?? sys.fixed_assets, "Asset account", ["asset"]);
    const accAcc = await ledgerAccount(tx, session.orgId, d.accumulatedAccountId ?? sys.accumulated_depreciation, "Accumulated depreciation account", ["asset"]);
    const expAcc = await ledgerAccount(tx, session.orgId, d.expenseAccountId ?? sys.depreciation_expense, "Depreciation expense account", ["expense"]);
    if (assetAcc.id === accAcc.id) throw new ValidationError("The asset and accumulated depreciation accounts must differ");
    let creditAccountId: string | null = null;
    if (d.source === "bill") {
      const bill = await tx.supplierInvoice.findFirst({ where: { orgId: session.orgId, id: d.sourceBillId! }, include: { lines: true } });
      if (!bill || !bill.billNumber || bill.status === "void") throw new ValidationError("The bill must be a posted, non-void bill");
      if (bill.currency.trim() !== d.currency) throw new ValidationError(`The bill is in ${bill.currency.trim()}, the asset in ${d.currency} -- no conversion`);
      // The cost moves from the account the bill debited (default Purchases) unless named.
      const from = d.creditAccountId ?? sys.purchases;
      const onAccount = bill.lines.filter((l) => (l.accountId ?? sys.purchases) === from).reduce((t, l) => t.add(l.netAmount), ZERO);
      const already = await tx.fixedAsset.aggregate({ where: { orgId: session.orgId, sourceBillId: bill.id, creditAccountId: from }, _sum: { cost: true } });
      const left = onAccount.sub(already._sum.cost ?? ZERO);
      if (cost.greaterThan(left)) throw new ValidationError(`Bill ${bill.billNumber} has only ${left.toString()} ${d.currency} (net of tax) left on that account to capitalise`);
      creditAccountId = from;
    } else if (d.source === "other") {
      creditAccountId = (await ledgerAccount(tx, session.orgId, d.creditAccountId!, "Paid from", ["asset", "liability", "equity"])).id;
    }
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"asset_number:" + session.orgId}))`;
    const last = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring(asset_number from '^FA-([0-9]+)$')::int) AS n FROM fixed_asset WHERE org_id = ${session.orgId}::uuid`;
    const assetNumber = `FA-${String((last[0]?.n ?? 0) + 1).padStart(5, "0")}`;
    const a = await tx.fixedAsset.create({
      data: {
        orgId: session.orgId, branchId: d.branchId ?? null, assetNumber, name: d.name, category: d.category, description: d.description ?? null, machineId: d.machineId ?? null,
        acquisitionDate, currency: d.currency, cost, salvageValue: salvage, usefulLifeMonths: d.usefulLifeMonths, depreciationMethod: d.depreciationMethod, depreciationStart,
        openingAccumulated: opening, assetAccountId: assetAcc.id, accumulatedAccountId: accAcc.id, expenseAccountId: expAcc.id, source: d.source,
        sourceBillId: d.sourceBillId ?? null, creditAccountId, clientRequestId: d.clientRequestId, createdById: session.userId,
      },
    });
    const memo = `${assetNumber} ${d.name} acquired`;
    const lines = d.source === "opening"
      ? [{ accountId: assetAcc.id, debit: cost }, { accountId: accAcc.id, credit: opening }, { accountId: sys.opening_balance_equity, credit: cost.sub(opening) }]
      : creditAccountId === assetAcc.id ? [] // the bill already debited the asset account
        : [{ accountId: assetAcc.id, debit: cost }, { accountId: creditAccountId!, credit: cost }];
    if (lines.length) await postSourcedEntry(tx, session.orgId, session.userId, { branchId: d.branchId ?? null, date: acquisitionDate, currency: d.currency, ref: assetNumber, memo, lines }, { type: "fixed_asset", id: a.id, event: "acquire" });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId ?? null, actorUserId: session.userId, entityType: "fixed_asset", entityId: a.id, action: "create", afterValue: { assetNumber, cost: cost.toString(), currency: d.currency, source: d.source } });
    return a.id;
  });
  return { asset: await getFixedAsset(session, id), replayed: false };
}

const updateSchema = z.object({
  name: z.string().trim().min(1).max(150).optional(),
  category: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().min(1).max(1000).nullable().optional(),
  // Moving an asset between branches changes the register only; ledger history stays where it was posted.
  branchId: z.string().uuid().nullable().optional(),
  machineId: z.string().uuid().nullable().optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

export async function updateFixedAsset(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "asset:manage");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid asset update", parsed.error.issues);
  const a = await find(session, id);
  if (!a) throw new NotFoundError("Asset");
  const d = parsed.data;
  if (d.branchId) assertBranchAccess(session, d.branchId);
  if (d.machineId && !(await prisma.machine.findFirst({ where: { orgId: session.orgId, id: d.machineId } }))) throw new ValidationError("machineId is not a machine of this organization");
  await prisma.$transaction(async (tx) => {
    await tx.fixedAsset.update({ where: { id: a.id }, data: d });
    await recordAudit(tx, { orgId: session.orgId, branchId: a.branchId, actorUserId: session.userId, entityType: "fixed_asset", entityId: a.id, action: "update", beforeValue: { name: a.name, category: a.category, branchId: a.branchId, machineId: a.machineId }, afterValue: d });
  });
  return getFixedAsset(session, a.id);
}

/**
 * Charges depreciation for every month from each asset's start (or its last charge) through `period`
 * (YYYY-MM, not after the current month). Each month is its own journal entry dated the month end.
 * Re-running is harmless: charged months are skipped.
 */
export async function runDepreciation(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "asset:manage");
  const parsed = z.object({ period: monthSchema, assetId: z.string().uuid().optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid period", parsed.error.issues);
  const through = parseIsoDate(`${parsed.data.period}-01`)!;
  if (through > firstOfMonth(todayUtc())) throw new ValidationError("Depreciation can't be charged for a future month");
  const assets = await prisma.fixedAsset.findMany({
    where: { orgId: session.orgId, ...scope(session), depreciationMethod: "straight_line", depreciationStart: { lte: through }, ...(parsed.data.assetId ? { id: parsed.data.assetId } : {}) },
    include: { depreciation: { orderBy: { period: "asc" } } },
  });
  const decimals = new Map((await prisma.currency.findMany()).map((c) => [c.code, c.decimals]));
  const posted: { assetNumber: string; period: string; amount: string }[] = [];
  for (const a of assets) {
    const { base, monthly } = schedule(a, decimals.get(a.currency.trim()) ?? 2);
    const lastMonth = a.status === "disposed" && a.disposedOn ? addMonths(firstOfMonth(a.disposedOn), -1) : through;
    const end = lastMonth < through ? lastMonth : through;
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"asset_depreciation:" + a.id}))`;
      const done = await tx.fixedAssetDepreciation.findMany({ where: { assetId: a.id }, orderBy: { period: "asc" } });
      let accumulated = a.openingAccumulated.add(done.reduce((t, x) => t.add(x.amount), ZERO));
      const have = new Set(done.map((x) => monthKey(x.period)));
      for (let m = a.depreciationStart, i = 0; m <= end && i <= monthsBetween(a.depreciationStart, end); m = addMonths(m, 1), i++) {
        if (have.has(monthKey(m))) continue;
        const left = base.sub(accumulated);
        if (left.lessThanOrEqualTo(0)) break;
        const amount = Prisma.Decimal.min(monthly, left);
        if (amount.lessThanOrEqualTo(0)) break;
        const row = await tx.fixedAssetDepreciation.create({ data: { orgId: session.orgId, assetId: a.id, period: m, amount, createdById: session.userId } });
        await postSourcedEntry(tx, session.orgId, session.userId, {
          branchId: a.branchId, date: monthEnd(m), currency: a.currency.trim(), ref: a.assetNumber, memo: `Depreciation ${monthKey(m)} — ${a.assetNumber} ${a.name}`,
          lines: [{ accountId: a.expenseAccountId, debit: amount }, { accountId: a.accumulatedAccountId, credit: amount }],
        }, { type: "depreciation", id: row.id, event: "post" });
        accumulated = accumulated.add(amount);
        posted.push({ assetNumber: a.assetNumber, period: monthKey(m), amount: amount.toString() });
      }
    });
  }
  if (posted.length) {
    await prisma.$transaction((tx) => recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "fixed_asset", entityId: parsed.data.assetId ?? assets[0]!.id, action: "update", afterValue: { depreciationThrough: parsed.data.period, charges: posted.length } }));
  }
  return { through: parsed.data.period, charges: posted };
}

const disposeSchema = z.object({
  disposedOn: dateSchema,
  proceeds: money.optional(),
  // Where the proceeds went (e.g. the bank account's ledger account). Required with proceeds.
  proceedsAccountId: z.string().uuid().optional(),
  note: z.string().trim().min(5).max(500),
}).strict().refine((d) => !d.proceeds || d.proceedsAccountId, "Name the account the proceeds went into");

/** Disposes of (sells or scraps) an asset. Depreciation must be charged up to the month before disposal. */
export async function disposeFixedAsset(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "asset:manage");
  const parsed = disposeSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid disposal", parsed.error.issues);
  const d = parsed.data;
  const a = await find(session, id);
  if (!a) throw new NotFoundError("Asset");
  if (a.status === "disposed") throw new ConflictError("This asset was already disposed of");
  const on = parseIsoDate(d.disposedOn)!;
  if (on < a.acquisitionDate) throw new ValidationError("Disposal can't be before acquisition");
  if (on.getTime() > todayUtc().getTime()) throw new ValidationError("Disposal can't be dated in the future");
  const proceeds = D(d.proceeds ?? 0);
  const decimals = (await prisma.currency.findUnique({ where: { code: a.currency.trim() } }))!.decimals;
  if (!fitsCurrency(proceeds, decimals)) throw new ValidationError(`Too many decimal places for ${a.currency.trim()}`);
  if (a.depreciation.some((x) => x.period >= firstOfMonth(on))) throw new ConflictError("Depreciation is already charged for the disposal month or later");
  if (a.depreciationMethod === "straight_line") {
    const { base } = schedule(a, decimals);
    const accumulated = a.openingAccumulated.add(a.depreciation.reduce((t, x) => t.add(x.amount), ZERO));
    const due = addMonths(firstOfMonth(on), -1);
    const charged = new Set(a.depreciation.map((x) => monthKey(x.period)));
    if (accumulated.lessThan(base) && due >= a.depreciationStart && !charged.has(monthKey(due))) {
      throw new ConflictError(`Charge depreciation through ${monthKey(due)} first`);
    }
  }
  await prisma.$transaction(async (tx) => {
    const sys = await ensureDefaultChart(tx, session.orgId);
    const proceedsAccount = proceeds.greaterThan(0) ? await ledgerAccount(tx, session.orgId, d.proceedsAccountId!, "Proceeds account", ["asset"]) : null;
    const res = await tx.fixedAsset.updateMany({ where: { id: a.id, status: "active" }, data: { status: "disposed", disposedOn: on, disposalProceeds: proceeds, proceedsAccountId: proceedsAccount?.id ?? null, disposalNote: d.note, updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This asset changed meanwhile -- reload");
    const accumulated = a.openingAccumulated.add(a.depreciation.reduce((t, x) => t.add(x.amount), ZERO));
    const nbv = a.cost.sub(accumulated);
    const loss = nbv.sub(proceeds); // positive = loss, negative = gain
    const lines = [
      { accountId: a.accumulatedAccountId, debit: accumulated },
      ...(proceedsAccount ? [{ accountId: proceedsAccount.id, debit: proceeds }] : []),
      { accountId: a.assetAccountId, credit: a.cost },
      loss.greaterThan(0) ? { accountId: sys.asset_disposal, debit: loss } : { accountId: sys.asset_disposal, credit: loss.neg() },
    ];
    await postSourcedEntry(tx, session.orgId, session.userId, { branchId: a.branchId, date: on, currency: a.currency.trim(), ref: a.assetNumber, memo: `${a.assetNumber} ${a.name} disposed`, lines }, { type: "fixed_asset", id: a.id, event: "dispose" });
    await recordAudit(tx, { orgId: session.orgId, branchId: a.branchId, actorUserId: session.userId, entityType: "fixed_asset", entityId: a.id, action: "transition", beforeValue: { status: "active" }, afterValue: { status: "disposed", proceeds: proceeds.toString(), netBookValue: nbv.toString(), gainOrLoss: loss.neg().toString() }, reason: d.note });
  });
  return getFixedAsset(session, a.id);
}
