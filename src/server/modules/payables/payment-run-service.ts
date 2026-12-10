// Supplier payment runs (migration 20261214090000). See docs/ACCOUNTS_PAYABLE.md "Payment runs".
//
// Pay many bills in one controlled batch: prepare a run (one branch, one currency, one bank account, a pay
// date) with the open bills to pay and how much of each; someone OTHER than the preparer approves it; then it
// is executed. Execution writes ordinary supplier payments -- one per supplier, allocated to its bills --
// through supplier-payment-service, so approval rules, the bank account, ledger posting and every guard of a
// manual payment apply unchanged. Each run line records the payment it produced and the outcome.
//
// A bill can't be scheduled for more than its open balance across all live runs. Execution re-reads balances:
// a bill paid meanwhile is skipped (and said so), never overpaid. Execution is safe to repeat: payments use
// a clientRequestId derived from the run and supplier, so a retry continues where it stopped.
import { createHash } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";
import { assertUsableBankAccount } from "../bank/bank-service";
import { createSupplierPaymentDraft, recordSupplierPayment } from "./supplier-payment-service";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");
const METHODS = ["cash", "bank_transfer", "mobile_money", "card", "cheque", "other"] as const;
const amount = z.number().finite().positive().max(1e10).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places");
const linesSchema = z.array(z.object({ supplierInvoiceId: z.string().uuid(), amount }).strict()).min(1, "Add at least one bill").max(500)
  .refine((ls) => new Set(ls.map((l) => l.supplierInvoiceId)).size === ls.length, "Each bill may appear only once");

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  branchId: z.string().uuid(),
  currency: z.string().trim().toUpperCase().length(3),
  method: z.enum(METHODS),
  bankAccountId: z.string().uuid().optional(),
  payDate: dateSchema,
  notes: z.string().trim().min(1).max(1000).optional(),
  lines: linesSchema,
}).strict();
const updateSchema = z.object({
  method: z.enum(METHODS).optional(),
  bankAccountId: z.string().uuid().nullable().optional(),
  payDate: dateSchema.optional(),
  notes: z.string().trim().min(1).max(1000).nullable().optional(),
  lines: linesSchema.optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

function scope(session: AuthenticatedSession): Prisma.SupplierPaymentRunWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

async function find(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.supplierPaymentRun.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: { lines: true } });
}
type Row = NonNullable<Awaited<ReturnType<typeof find>>>;

async function view(r: Row) {
  const [bills, suppliers, payments, bank] = await Promise.all([
    prisma.supplierInvoice.findMany({ where: { id: { in: r.lines.map((l) => l.supplierInvoiceId) } }, select: { id: true, billNumber: true, supplierReference: true, dueDate: true } }),
    prisma.supplier.findMany({ where: { id: { in: [...new Set(r.lines.map((l) => l.supplierId))] } }, select: { id: true, name: true } }),
    prisma.supplierPayment.findMany({ where: { id: { in: r.lines.map((l) => l.supplierPaymentId).filter((x): x is string => !!x) } }, select: { id: true, paymentNumber: true, status: true } }),
    r.bankAccountId ? prisma.bankAccount.findUnique({ where: { id: r.bankAccountId }, select: { id: true, name: true } }) : null,
  ]);
  const balances = r.lines.length ? await prisma.$queryRaw<{ id: string; open: Prisma.Decimal }[]>`SELECT id, supplier_invoice_balance(id) AS open FROM supplier_invoice WHERE id = ANY(${r.lines.map((l) => l.supplierInvoiceId)}::uuid[])` : [];
  const bill = new Map(bills.map((b) => [b.id, b]));
  const sup = new Map(suppliers.map((s) => [s.id, s.name]));
  const pay = new Map(payments.map((p) => [p.id, p]));
  const open = new Map(balances.map((b) => [b.id, D(b.open)]));
  const lines = r.lines.map((l) => ({
    id: l.id, supplierInvoiceId: l.supplierInvoiceId, billNumber: bill.get(l.supplierInvoiceId)?.billNumber ?? null, supplierReference: bill.get(l.supplierInvoiceId)?.supplierReference ?? null,
    dueDate: bill.get(l.supplierInvoiceId)?.dueDate ? isoDate(bill.get(l.supplierInvoiceId)!.dueDate!) : null, supplierId: l.supplierId, supplier: sup.get(l.supplierId) ?? null,
    amount: l.amount.toString(), openBalance: (open.get(l.supplierInvoiceId) ?? ZERO).toString(), payment: l.supplierPaymentId ? pay.get(l.supplierPaymentId) ?? null : null, outcome: l.outcome,
  })).sort((a, b) => (a.supplier ?? "").localeCompare(b.supplier ?? "") || (a.dueDate ?? "").localeCompare(b.dueDate ?? ""));
  const total = r.lines.reduce((t, l) => t.add(l.amount), ZERO);
  return {
    id: r.id, runNumber: r.runNumber, branchId: r.branchId, currency: r.currency.trim(), method: r.method, bankAccount: bank, payDate: isoDate(r.payDate), status: r.status, notes: r.notes,
    createdById: r.createdById, approvedById: r.approvedById, approvedAt: r.approvedAt, executedAt: r.executedAt, cancelledReason: r.cancelledReason, createdAt: r.createdAt,
    total: total.toString(), supplierCount: new Set(r.lines.map((l) => l.supplierId)).size, lines,
  };
}
export type PaymentRunView = Awaited<ReturnType<typeof view>>;

export async function getPaymentRun(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payable:read");
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Payment run");
  return view(r);
}

export async function listPaymentRuns(session: AuthenticatedSession, filter: { status?: string } = {}) {
  assertCapability(session.role, "payable:read");
  const rows = await prisma.supplierPaymentRun.findMany({ where: { orgId: session.orgId, ...scope(session), ...(filter.status ? { status: filter.status } : {}) }, include: { lines: true }, orderBy: { createdAt: "desc" }, take: 100 });
  return rows.map((r) => ({ id: r.id, runNumber: r.runNumber, branchId: r.branchId, currency: r.currency.trim(), payDate: isoDate(r.payDate), status: r.status, total: r.lines.reduce((t, l) => t.add(l.amount), ZERO).toString(), bills: r.lines.length, suppliers: new Set(r.lines.map((l) => l.supplierId)).size, createdAt: r.createdAt }));
}

/** Open posted bills of a branch and currency, due on or before `dueBy`, with what other live runs already hold. */
export async function proposePaymentRun(session: AuthenticatedSession, filter: { branchId?: string; currency?: string; dueBy?: string }) {
  assertCapability(session.role, "payment_run:prepare");
  if (!filter.branchId || !filter.currency) throw new ValidationError("branchId and currency are required");
  assertBranchAccess(session, filter.branchId);
  const dueBy = filter.dueBy ? parseIsoDate(filter.dueBy) : null;
  if (filter.dueBy && !dueBy) throw new ValidationError("dueBy must be a date");
  const rows = await prisma.$queryRaw<{ id: string; bill_number: string; supplier_reference: string; due_date: Date; supplier_id: string; supplier: string; open: Prisma.Decimal; held: Prisma.Decimal; blocked: boolean }[]>`
    SELECT b.id, b.bill_number, b.supplier_reference, b.due_date, s.id AS supplier_id, s.name AS supplier, supplier_invoice_balance(b.id) AS open,
           COALESCE((SELECT sum(l.amount) FROM supplier_payment_run_line l JOIN supplier_payment_run r ON r.id = l.run_id
                      WHERE l.supplier_invoice_id = b.id AND r.status IN ('draft', 'approved') AND l.supplier_payment_id IS NULL), 0) AS held,
           s.qualification_status::text = 'blocked' AS blocked
      FROM supplier_invoice b JOIN supplier s ON s.id = b.supplier_id
     WHERE b.org_id = ${session.orgId}::uuid AND b.branch_id = ${filter.branchId}::uuid AND b.currency = ${filter.currency.trim().toUpperCase()}
       AND b.status::text = 'posted' AND supplier_invoice_balance(b.id) > 0
       AND (${dueBy === null} OR b.due_date <= ${dueBy ? isoDate(dueBy) : null}::date)
     ORDER BY b.due_date, s.name`;
  return rows.map((r) => {
    const available = Prisma.Decimal.max(D(r.open).sub(D(r.held)), ZERO);
    return { supplierInvoiceId: r.id, billNumber: r.bill_number, supplierReference: r.supplier_reference, dueDate: isoDate(r.due_date), overdue: r.due_date < todayUtc(), supplierId: r.supplier_id, supplier: r.supplier, openBalance: D(r.open).toString(), inOtherRuns: D(r.held).toString(), available: available.toString(), supplierBlocked: r.blocked };
  });
}

/** Validates lines against bills (posted, same branch and currency) and open balance not held by other runs. */
async function checkLines(tx: Prisma.TransactionClient, session: AuthenticatedSession, runId: string | null, branchId: string, currency: string, lines: z.infer<typeof linesSchema>) {
  const decimals = (await tx.currency.findUnique({ where: { code: currency } }))!.decimals;
  const ids = lines.map((l) => l.supplierInvoiceId);
  // Lock the bills so two runs can't both claim the same balance.
  await tx.$queryRaw`SELECT id FROM supplier_invoice WHERE id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const rows = await tx.$queryRaw<{ id: string; bill_number: string | null; status: string; branch_id: string; currency: string; supplier_id: string; open: Prisma.Decimal; held: Prisma.Decimal }[]>`
    SELECT b.id, b.bill_number, b.status::text AS status, b.branch_id, b.currency, b.supplier_id, supplier_invoice_balance(b.id) AS open,
           COALESCE((SELECT sum(l.amount) FROM supplier_payment_run_line l JOIN supplier_payment_run r ON r.id = l.run_id
                      WHERE l.supplier_invoice_id = b.id AND r.status IN ('draft', 'approved') AND l.supplier_payment_id IS NULL
                        AND (${runId}::uuid IS NULL OR r.id <> ${runId}::uuid)), 0) AS held
      FROM supplier_invoice b WHERE b.org_id = ${session.orgId}::uuid AND b.id = ANY(${ids}::uuid[])`;
  if (rows.length !== ids.length) throw new ValidationError("A bill is not part of this organization");
  const byId = new Map(rows.map((r) => [r.id, r]));
  return lines.map((l) => {
    const b = byId.get(l.supplierInvoiceId)!;
    if (b.status !== "posted") throw new ValidationError(`${b.bill_number ?? "A draft bill"} is not a posted bill`);
    if (b.branch_id !== branchId) throw new ValidationError(`${b.bill_number} belongs to another branch`);
    if (b.currency.trim() !== currency) throw new ValidationError(`${b.bill_number} is in ${b.currency.trim()}, the run in ${currency}`);
    if (!fitsCurrency(l.amount, decimals)) throw new ValidationError(`Too many decimal places for ${currency}`);
    const avail = D(b.open).sub(D(b.held));
    if (D(l.amount).greaterThan(avail)) throw new ValidationError(`${b.bill_number}: only ${Prisma.Decimal.max(avail, ZERO).toString()} ${currency} is open and not already in another run`);
    return { orgId: session.orgId, supplierInvoiceId: l.supplierInvoiceId, supplierId: b.supplier_id, amount: D(l.amount) };
  });
}

/** 201 new / 200 replayed. */
export async function createPaymentRun(session: AuthenticatedSession, input: unknown): Promise<{ run: PaymentRunView; replayed: boolean }> {
  assertCapability(session.role, "payment_run:prepare");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid payment run", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.supplierPaymentRun.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.currency.trim() !== d.currency || prior.branchId !== d.branchId) throw new ConflictError("clientRequestId was already used for a different payment run");
    return { run: await getPaymentRun(session, prior.id), replayed: true };
  }
  assertBranchAccess(session, d.branchId);
  if (!(await prisma.currency.findUnique({ where: { code: d.currency } }))) throw new ValidationError(`Unknown currency "${d.currency}"`);
  if (d.bankAccountId) await assertUsableBankAccount(prisma, session, d.bankAccountId, d.currency);
  const id = await prisma.$transaction(async (tx) => {
    const lines = await checkLines(tx, session, null, d.branchId, d.currency, d.lines);
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payment_run_number:" + session.orgId}))`;
    const last = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring(run_number from '^RUN-([0-9]+)$')::int) AS n FROM supplier_payment_run WHERE org_id = ${session.orgId}::uuid`;
    const runNumber = `RUN-${String((last[0]?.n ?? 0) + 1).padStart(5, "0")}`;
    const r = await tx.supplierPaymentRun.create({ data: { orgId: session.orgId, branchId: d.branchId, runNumber, currency: d.currency, method: d.method, bankAccountId: d.bankAccountId ?? null, payDate: parseIsoDate(d.payDate)!, notes: d.notes ?? null, clientRequestId: d.clientRequestId, createdById: session.userId } });
    await tx.supplierPaymentRunLine.createMany({ data: lines.map((l) => ({ ...l, runId: r.id })) });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "supplier_payment_run", entityId: r.id, action: "create", afterValue: { runNumber, bills: lines.length, total: lines.reduce((t, l) => t.add(l.amount), ZERO).toString(), currency: d.currency } });
    return r.id;
  });
  return { run: await getPaymentRun(session, id), replayed: false };
}

export async function updatePaymentRun(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "payment_run:prepare");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Payment run");
  if (r.status !== "draft") throw new ConflictError("Only a draft run can be changed");
  const d = parsed.data;
  if (d.bankAccountId) await assertUsableBankAccount(prisma, session, d.bankAccountId, r.currency.trim());
  await prisma.$transaction(async (tx) => {
    if (d.lines) {
      const lines = await checkLines(tx, session, r.id, r.branchId, r.currency.trim(), d.lines);
      await tx.supplierPaymentRunLine.deleteMany({ where: { runId: r.id } });
      await tx.supplierPaymentRunLine.createMany({ data: lines.map((l) => ({ ...l, runId: r.id })) });
    }
    await tx.supplierPaymentRun.update({ where: { id: r.id }, data: { ...(d.method ? { method: d.method } : {}), ...(d.bankAccountId !== undefined ? { bankAccountId: d.bankAccountId } : {}), ...(d.payDate ? { payDate: parseIsoDate(d.payDate)! } : {}), ...(d.notes !== undefined ? { notes: d.notes } : {}) } });
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "supplier_payment_run", entityId: r.id, action: "update", afterValue: { ...d, lines: d.lines?.length } });
  });
  return getPaymentRun(session, r.id);
}

export async function approvePaymentRun(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payment_run:approve");
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Payment run");
  if (r.status === "approved") return view(r);
  if (r.status !== "draft") throw new ConflictError(`A ${r.status} run can't be approved`);
  if (r.createdById === session.userId) throw new ForbiddenError("The person who prepared a payment run can't approve it");
  await prisma.$transaction(async (tx) => {
    await checkLines(tx, session, r.id, r.branchId, r.currency.trim(), r.lines.map((l) => ({ supplierInvoiceId: l.supplierInvoiceId, amount: l.amount.toNumber() })));
    const res = await tx.supplierPaymentRun.updateMany({ where: { id: r.id, status: "draft" }, data: { status: "approved", approvedById: session.userId, approvedAt: new Date(), updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This run changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "supplier_payment_run", entityId: r.id, action: "transition", beforeValue: { status: "draft" }, afterValue: { status: "approved" } });
  });
  return getPaymentRun(session, r.id);
}

/** Back to draft (approved, nothing paid yet) or cancelled (draft/approved, nothing paid yet). */
export async function reviseOrCancelPaymentRun(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "payment_run:prepare");
  const parsed = z.object({ action: z.enum(["revise", "cancel"]), reason: z.string().trim().min(5).max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Give an action and a reason of at least 5 characters", parsed.error.issues);
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Payment run");
  if (r.lines.some((l) => l.supplierPaymentId)) throw new ConflictError("Payments were already written from this run; it can only be completed");
  const to = parsed.data.action === "revise" ? "draft" : "cancelled";
  if (to === "draft" && r.status !== "approved") throw new ConflictError("Only an approved run goes back to draft");
  if (to === "cancelled" && !["draft", "approved"].includes(r.status)) throw new ConflictError(`A ${r.status} run can't be cancelled`);
  await prisma.$transaction(async (tx) => {
    const res = await tx.supplierPaymentRun.updateMany({ where: { id: r.id, status: r.status }, data: { status: to, ...(to === "cancelled" ? { cancelledReason: parsed.data.reason } : { approvedById: null, approvedAt: null }), updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This run changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "supplier_payment_run", entityId: r.id, action: "transition", beforeValue: { status: r.status }, afterValue: { status: to }, reason: parsed.data.reason });
  });
  return getPaymentRun(session, r.id);
}

/** A stable UUID for (run, supplier), so a retried execution replays the same payment. */
function derivedUuid(...parts: string[]) {
  const h = createHash("sha256").update(parts.join(":")).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16)}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** Writes and records one payment per supplier. Safe to repeat; finishes the run when every line is settled. */
export async function executePaymentRun(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payment_run:approve");
  assertCapability(session.role, "supplier_payment:record");
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Payment run");
  if (r.status === "executed") return view(r);
  if (r.status !== "approved") throw new ConflictError("Only an approved run can be executed");
  if (r.payDate.getTime() > todayUtc().getTime()) throw new ConflictError(`The run is dated ${isoDate(r.payDate)}; execute it on or after that date`);
  const bySupplier = new Map<string, typeof r.lines>();
  for (const l of r.lines) bySupplier.set(l.supplierId, [...(bySupplier.get(l.supplierId) ?? []), l]);
  for (const [supplierId, lines] of bySupplier) {
    const pending = lines.filter((l) => !l.outcome || l.outcome !== "paid");
    if (!pending.length) continue;
    // Pay at most what is open now; a bill settled meanwhile is skipped.
    const open = await prisma.$queryRaw<{ id: string; open: Prisma.Decimal }[]>`SELECT id, supplier_invoice_balance(id) AS open FROM supplier_invoice WHERE id = ANY(${pending.map((l) => l.supplierInvoiceId)}::uuid[])`;
    const openOf = new Map(open.map((o) => [o.id, D(o.open)]));
    const existing = pending.find((l) => l.supplierPaymentId)?.supplierPaymentId ?? null;
    const allocations = pending.map((l) => ({ line: l, amount: Prisma.Decimal.min(l.amount, openOf.get(l.supplierInvoiceId) ?? ZERO) }));
    const payable = allocations.filter((a) => a.amount.greaterThan(0));
    for (const a of allocations.filter((x) => !x.amount.greaterThan(0))) await prisma.supplierPaymentRunLine.update({ where: { id: a.line.id }, data: { outcome: "already paid -- skipped" } });
    if (!payable.length) continue;
    const total = payable.reduce((t, a) => t.add(a.amount), ZERO);
    let paymentId = existing;
    try {
      if (!paymentId) {
        const { payment } = await createSupplierPaymentDraft(session, {
          clientRequestId: derivedUuid("payment-run", r.id, supplierId), supplierId, branchId: r.branchId, currency: r.currency.trim(), amount: total.toNumber(), method: r.method as (typeof METHODS)[number],
          ...(r.bankAccountId ? { bankAccountId: r.bankAccountId } : {}), reference: r.runNumber,
        });
        paymentId = payment.id;
        for (const a of payable) await prisma.supplierPaymentRunLine.update({ where: { id: a.line.id }, data: { supplierPaymentId: paymentId, outcome: "payment drafted" } });
      }
      const p = await prisma.supplierPayment.findUnique({ where: { id: paymentId }, select: { status: true } });
      if (p?.status === "draft") {
        await recordSupplierPayment(session, paymentId, { paidOn: isoDate(r.payDate), allocations: payable.map((a) => ({ supplierInvoiceId: a.line.supplierInvoiceId, amount: a.amount.toNumber() })) });
      }
      for (const a of payable) await prisma.supplierPaymentRunLine.update({ where: { id: a.line.id }, data: { outcome: "paid" } });
    } catch (err) {
      const msg = err instanceof AppError ? err.message : "failed";
      for (const a of payable) await prisma.supplierPaymentRunLine.update({ where: { id: a.line.id }, data: { outcome: `not paid: ${msg}`.slice(0, 500) } });
    }
  }
  const after = await prisma.supplierPaymentRunLine.findMany({ where: { runId: r.id } });
  const done = after.every((l) => l.outcome === "paid" || l.outcome === "already paid -- skipped");
  await prisma.$transaction(async (tx) => {
    if (done) await tx.supplierPaymentRun.updateMany({ where: { id: r.id, status: "approved" }, data: { status: "executed", executedAt: new Date(), updatedAt: new Date() } });
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "supplier_payment_run", entityId: r.id, action: done ? "transition" : "update", afterValue: { status: done ? "executed" : "approved", outcomes: after.map((l) => l.outcome) } });
  });
  return getPaymentRun(session, r.id);
}
