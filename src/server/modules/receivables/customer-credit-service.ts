// Customer credit: moving an invoice's credit balance onto another invoice, and refunds (core).
//
// Where credit comes from
//   - an invoice the customer is IN CREDIT on (issued credit notes / payments beyond what it owed);
//   - a payment's UNALLOCATED cash (already allocatable to invoices with allocatePayment).
// What can be done with it
//   - applyCredit: move (part of) an invoice's credit balance onto another open invoice of the same
//     customer, branch and currency. It settles the target like cash. Reversible once, with a reason.
//   - refunds: pay money back out of either source. draft -> recorded (gap-free RF- number; approval
//     gate when the organization's policy applies) -> void (with reason).
// Balances use ONE definition, SQL invoice_balance() / payment_unallocated() (migration
// 20261211110000), read under row locks here and re-checked by triggers. Nothing converts currency.
// Capabilities: credit:apply, refund:record, refund:void (Owner, Finance); reading needs payment:read.
import { assertUsableBankAccount } from "../bank/bank-service";
import { postLedgerForDocument } from "../ledger/posting";
import { notifyCreator } from "../approvals/notification-service";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { assertApproved } from "../approvals/approval-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "./ar-math";
import { branchWhere, findInvoiceInScope } from "./invoice-service";
import { PAYMENT_METHOD_VALUES } from "./payment-service";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const amountSchema = z.number().finite().positive("Amount must be greater than zero").max(9_999_999_999);
const reasonSchema = z.string().trim().min(5, "Give a reason of at least 5 characters").max(500);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Trigger messages that are business rules, not bugs: surfaced as 409 with their own text. */
function mapCreditDbError(err: unknown): unknown {
  const m = err instanceof Error ? err.message : String(err);
  const rule = m.match(
    /(Applying [^\n`"]+|Refunding [^\n`"]+|Credit can only [^\n`"]+|A refund [^\n`"]+|A recorded refund [^\n`"]+|A void refund [^\n`"]+|A credit application can only [^\n`"]+|This payment has refunds [^\n`"]+|This invoice has credit applied [^\n`"]+)/,
  );
  return rule ? new ConflictError(rule[1]!.trim()) : err;
}

async function decimalsOf(db: Db, currency: string) {
  return (await db.currency.findUnique({ where: { code: currency } }))?.decimals ?? 2;
}

/** Locks one invoice row and returns its balance (positive = owed, negative = in credit). */
async function lockedInvoiceBalance(tx: Prisma.TransactionClient, invoiceId: string) {
  await tx.$queryRaw`SELECT id FROM invoice WHERE id = ${invoiceId}::uuid FOR UPDATE`;
  const r = await tx.$queryRaw<{ b: Prisma.Decimal }[]>`SELECT invoice_balance(${invoiceId}::uuid) AS b`;
  return D(r[0]!.b);
}
async function lockedPaymentUnallocated(tx: Prisma.TransactionClient, paymentId: string) {
  await tx.$queryRaw`SELECT id FROM customer_payment WHERE id = ${paymentId}::uuid FOR UPDATE`;
  const r = await tx.$queryRaw<{ u: Prisma.Decimal }[]>`SELECT payment_unallocated(${paymentId}::uuid) AS u`;
  return D(r[0]!.u);
}

// ---------------------------------------------------------------------------
// Credit applications
// ---------------------------------------------------------------------------
const applySchema = z
  .object({
    clientRequestId: z.string().uuid(),
    sourceInvoiceId: z.string().uuid(),
    targetInvoiceId: z.string().uuid(),
    amount: amountSchema,
    appliedOn: dateSchema.optional(),
  })
  .strict()
  .refine((d) => d.sourceInvoiceId !== d.targetInvoiceId, "Choose two different invoices");

const APP_INCLUDE = {
  customer: { select: { id: true, name: true } },
  sourceInvoice: { select: { id: true, invoiceNumber: true } },
  targetInvoice: { select: { id: true, invoiceNumber: true } },
} satisfies Prisma.CreditApplicationInclude;
type AppRow = Prisma.CreditApplicationGetPayload<{ include: typeof APP_INCLUDE }>;

const appView = (r: AppRow) => ({
  id: r.id,
  status: r.status,
  branchId: r.branchId,
  customer: r.customer,
  currency: r.currency.trim(),
  amount: r.amount.toString(),
  appliedOn: isoDate(r.appliedOn),
  sourceInvoice: r.sourceInvoice,
  targetInvoice: r.targetInvoice,
  createdAt: r.createdAt,
  reversedAt: r.reversedAt,
  reverseReason: r.reverseReason,
});
export type CreditApplicationView = ReturnType<typeof appView>;

export async function applyCredit(session: AuthenticatedSession, input: unknown): Promise<{ application: CreditApplicationView; replayed: boolean }> {
  assertCapability(session.role, "credit:apply");
  const parsed = applySchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid credit application", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const e = await prisma.creditApplication.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, include: APP_INCLUDE });
    if (!e) return null;
    if (e.sourceInvoiceId !== d.sourceInvoiceId || e.targetInvoiceId !== d.targetInvoiceId || !e.amount.equals(D(d.amount))) {
      throw new ConflictError("clientRequestId was already used for a different credit application");
    }
    return { application: appView(e), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const [src, tgt] = await Promise.all([findInvoiceInScope(session, d.sourceInvoiceId), findInvoiceInScope(session, d.targetInvoiceId)]);
  if (!src || !tgt) throw new NotFoundError("Invoice");
  if (src.status !== "issued" || tgt.status !== "issued") throw new ConflictError("Credit can only move between issued invoices");
  if (src.customerId !== tgt.customerId) throw new ValidationError("Both invoices must belong to the same customer");
  if (src.branchId !== tgt.branchId) throw new ValidationError("Both invoices must belong to the same branch");
  const currency = src.currency.trim();
  if (tgt.currency.trim() !== currency) throw new ValidationError(`The invoices are in ${currency} and ${tgt.currency.trim()}; credit never converts currency`);
  const amount = D(d.amount);
  if (!fitsCurrency(amount, await decimalsOf(prisma, currency))) throw new ValidationError(`Amounts in ${currency} support at most ${await decimalsOf(prisma, currency)} decimal places`);
  const today = todayUtc();
  const appliedOn = d.appliedOn ? parseIsoDate(d.appliedOn) : today;
  if (!appliedOn) throw new ValidationError("appliedOn must be a real date");
  if (appliedOn.getTime() > today.getTime()) throw new ValidationError("Credit can't be applied with a future date");
  for (const inv of [src, tgt]) {
    if (inv.issueDate && appliedOn.getTime() < inv.issueDate.getTime()) throw new ValidationError(`Credit can't be applied before ${inv.invoiceNumber} was issued`);
  }

  try {
    const id = await prisma.$transaction(async (tx) => {
      // Lock both in id order, then read their balances under the locks.
      const [a, b] = [src.id, tgt.id].sort();
      const balA = await lockedInvoiceBalance(tx, a!);
      const balB = await lockedInvoiceBalance(tx, b!);
      const srcBal = a === src.id ? balA : balB;
      const tgtBal = a === tgt.id ? balA : balB;
      if (amount.greaterThan(srcBal.neg())) throw new ConflictError(`${src.invoiceNumber} has only ${Prisma.Decimal.max(srcBal.neg(), ZERO).toString()} ${currency} of credit to apply`);
      if (amount.greaterThan(tgtBal)) throw new ConflictError(`${tgt.invoiceNumber} owes only ${Prisma.Decimal.max(tgtBal, ZERO).toString()} ${currency}`);
      const row = await tx.creditApplication.create({
        data: {
          orgId: session.orgId, branchId: src.branchId, customerId: src.customerId, currency, sourceInvoiceId: src.id, targetInvoiceId: tgt.id,
          amount, appliedOn, clientRequestId: d.clientRequestId, createdById: session.userId,
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: src.branchId, actorUserId: session.userId, entityType: "credit_application", entityId: row.id, action: "create",
        afterValue: { from: src.invoiceNumber, to: tgt.invoiceNumber, amount: amount.toString(), currency, appliedOn: isoDate(appliedOn) },
      });
      return row.id;
    });
    const row = await prisma.creditApplication.findUniqueOrThrow({ where: { id }, include: APP_INCLUDE });
    return { application: appView(row), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapCreditDbError(err);
  }
}

export async function reverseCreditApplication(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "credit:apply");
  const parsed = z.object({ reason: reasonSchema }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to reverse a credit application", parsed.error.issues);
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Credit application");
  const row = await prisma.creditApplication.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: APP_INCLUDE });
  if (!row) throw new NotFoundError("Credit application");
  if (row.status === "reversed") return appView(row); // idempotent
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.creditApplication.updateMany({
        where: { id: row.id, status: "active" },
        data: { status: "reversed", reversedAt: new Date(), reversedById: session.userId, reverseReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This credit application changed meanwhile -- reload");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: row.branchId, actorUserId: session.userId, entityType: "credit_application", entityId: row.id, action: "transition",
        beforeValue: { status: "active" }, afterValue: { status: "reversed" }, reason: parsed.data.reason,
      });
    });
  } catch (err) {
    throw mapCreditDbError(err);
  }
  return appView(await prisma.creditApplication.findUniqueOrThrow({ where: { id: row.id }, include: APP_INCLUDE }));
}

export async function listCreditApplications(session: AuthenticatedSession, filter: { customerId?: string; invoiceId?: string; limit?: number } = {}) {
  assertCapability(session.role, "payment:read");
  const uuid = z.string().uuid();
  if (filter.customerId && !uuid.safeParse(filter.customerId).success) throw new ValidationError("Invalid customerId");
  if (filter.invoiceId && !uuid.safeParse(filter.invoiceId).success) throw new ValidationError("Invalid invoiceId");
  const rows = await prisma.creditApplication.findMany({
    where: {
      orgId: session.orgId,
      ...branchWhere(session),
      ...(filter.customerId ? { customerId: filter.customerId } : {}),
      ...(filter.invoiceId ? { OR: [{ sourceInvoiceId: filter.invoiceId }, { targetInvoiceId: filter.invoiceId }] } : {}),
    },
    include: APP_INCLUDE,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200),
  });
  return rows.map(appView);
}

// ---------------------------------------------------------------------------
// Refunds
// ---------------------------------------------------------------------------
const createRefundSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    paymentId: z.string().uuid().optional(),
    invoiceId: z.string().uuid().optional(),
    amount: amountSchema,
    method: z.enum(PAYMENT_METHOD_VALUES),
    bankAccountId: z.string().uuid().optional(),
    reference: z.string().trim().min(1).max(100).optional(),
    notes: z.string().trim().min(1).max(2000).optional(),
  })
  .strict()
  .refine((d) => (d.paymentId === undefined) !== (d.invoiceId === undefined), "Refund out of exactly one payment or one invoice");

const REFUND_INCLUDE = {
  customer: { select: { id: true, name: true } },
  sourcePayment: { select: { id: true, paymentNumber: true } },
  sourceInvoice: { select: { id: true, invoiceNumber: true } },
} satisfies Prisma.CustomerRefundInclude;
type RefundRow = Prisma.CustomerRefundGetPayload<{ include: typeof REFUND_INCLUDE }>;

const refundView = (r: RefundRow) => ({
  id: r.id,
  refundNumber: r.refundNumber,
  status: r.status,
  branchId: r.branchId,
  customer: r.customer,
  currency: r.currency.trim(),
  amount: r.amount.toString(),
  method: r.method,
  source: r.sourcePayment ? { type: "payment" as const, id: r.sourcePayment.id, number: r.sourcePayment.paymentNumber } : { type: "invoice" as const, id: r.sourceInvoice!.id, number: r.sourceInvoice!.invoiceNumber },
  refundedOn: r.refundedOn ? isoDate(r.refundedOn) : null,
  reference: r.reference,
  notes: r.notes,
  createdAt: r.createdAt,
  recordedAt: r.recordedAt,
  voidedAt: r.voidedAt,
  voidReason: r.voidReason,
});
export type RefundView = ReturnType<typeof refundView>;

async function findRefundInScope(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.customerRefund.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: REFUND_INCLUDE });
}

export async function getRefund(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payment:read");
  const r = await findRefundInScope(session, id);
  if (!r) throw new NotFoundError("Refund");
  return refundView(r);
}

export async function listRefunds(session: AuthenticatedSession, filter: { customerId?: string; status?: string; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "payment:read");
  if (filter.customerId && !z.string().uuid().safeParse(filter.customerId).success) throw new ValidationError("Invalid customerId");
  if (filter.status && !["draft", "recorded", "void"].includes(filter.status)) throw new ValidationError("Invalid status filter");
  const where: Prisma.CustomerRefundWhereInput = {
    orgId: session.orgId,
    ...branchWhere(session),
    ...(filter.customerId ? { customerId: filter.customerId } : {}),
    ...(filter.status ? { status: filter.status as "draft" } : {}),
  };
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const [total, rows] = await Promise.all([
    prisma.customerRefund.count({ where }),
    prisma.customerRefund.findMany({ where, include: REFUND_INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map(refundView) };
}

export async function createRefundDraft(session: AuthenticatedSession, input: unknown): Promise<{ refund: RefundView; replayed: boolean }> {
  assertCapability(session.role, "refund:record");
  const parsed = createRefundSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid refund", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const e = await prisma.customerRefund.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, include: REFUND_INCLUDE });
    if (!e) return null;
    if (e.sourcePaymentId !== (d.paymentId ?? null) || e.sourceInvoiceId !== (d.invoiceId ?? null) || !e.amount.equals(D(d.amount))) {
      throw new ConflictError("clientRequestId was already used for a different refund");
    }
    return { refund: refundView(e), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  // The source fixes customer, branch and currency; it must be in the caller's scope.
  let src: { customerId: string; branchId: string; currency: string; available: Prisma.Decimal; label: string };
  if (d.paymentId) {
    const p = await prisma.customerPayment.findFirst({ where: { orgId: session.orgId, id: d.paymentId, ...branchWhere(session) } });
    if (!p) throw new NotFoundError("Payment");
    if (p.status !== "recorded") throw new ConflictError("A void payment has nothing to refund");
    const u = await prisma.$queryRaw<{ u: Prisma.Decimal }[]>`SELECT payment_unallocated(${p.id}::uuid) AS u`;
    src = { customerId: p.customerId, branchId: p.branchId, currency: p.currency.trim(), available: D(u[0]!.u), label: p.paymentNumber };
  } else {
    const inv = await findInvoiceInScope(session, d.invoiceId!);
    if (!inv) throw new NotFoundError("Invoice");
    if (inv.status !== "issued") throw new ConflictError("Only an issued invoice's credit balance can be refunded");
    const b = await prisma.$queryRaw<{ b: Prisma.Decimal }[]>`SELECT invoice_balance(${inv.id}::uuid) AS b`;
    src = { customerId: inv.customerId, branchId: inv.branchId, currency: inv.currency.trim(), available: D(b[0]!.b).neg(), label: inv.invoiceNumber ?? "invoice" };
  }
  const amount = D(d.amount);
  const decimals = await decimalsOf(prisma, src.currency);
  if (!fitsCurrency(amount, decimals)) throw new ValidationError(`Amounts in ${src.currency} support at most ${decimals} decimal places`);
  if (amount.greaterThan(src.available)) throw new ConflictError(`${src.label} has only ${Prisma.Decimal.max(src.available, ZERO).toString()} ${src.currency} available to refund`);

  try {
    const id = await prisma.$transaction(async (tx) => {
      if (d.bankAccountId) await assertUsableBankAccount(tx, session, d.bankAccountId, src.currency);
      const r = await tx.customerRefund.create({
        data: {
          orgId: session.orgId, branchId: src.branchId, customerId: src.customerId, currency: src.currency, amount, method: d.method, bankAccountId: d.bankAccountId ?? null,
          sourcePaymentId: d.paymentId ?? null, sourceInvoiceId: d.invoiceId ?? null, reference: d.reference ?? null, notes: d.notes ?? null,
          clientRequestId: d.clientRequestId, createdById: session.userId,
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: src.branchId, actorUserId: session.userId, entityType: "customer_refund", entityId: r.id, action: "create",
        afterValue: { source: src.label, amount: amount.toString(), currency: src.currency, method: d.method },
      });
      return r.id;
    });
    return { refund: await getRefund(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapCreditDbError(err);
  }
}

/** Records the money as paid out: numbers it and re-checks the source under its row lock. */
export async function recordRefund(session: AuthenticatedSession, id: string, input: unknown = {}) {
  assertCapability(session.role, "refund:record");
  const parsed = z.object({ refundedOn: dateSchema.optional() }).strict().safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid refund", parsed.error.issues);
  const today = todayUtc();
  const refundedOn = parsed.data.refundedOn ? parseIsoDate(parsed.data.refundedOn) : today;
  if (!refundedOn) throw new ValidationError("refundedOn must be a real date");
  if (refundedOn.getTime() > today.getTime()) throw new ValidationError("A refund can't be recorded with a future date");
  const r = await findRefundInScope(session, id);
  if (!r) throw new NotFoundError("Refund");
  if (r.status === "recorded") return refundView(r); // idempotent
  if (r.status !== "draft") throw new ConflictError(`A ${r.status} refund can't be recorded`);

  try {
    await prisma.$transaction(async (tx) => {
      await assertApproved(tx, session, "customer_refund", r.id, r.amount, r.currency.trim());
      const available = r.sourcePaymentId ? await lockedPaymentUnallocated(tx, r.sourcePaymentId) : (await lockedInvoiceBalance(tx, r.sourceInvoiceId!)).neg();
      if (r.amount.greaterThan(available)) {
        throw new ConflictError(`Only ${Prisma.Decimal.max(available, ZERO).toString()} ${r.currency.trim()} is available to refund now`);
      }
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"refund_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(refund_number from '^RF-([0-9]+)$')::int) AS n FROM customer_refund WHERE org_id = ${session.orgId}::uuid`;
      const refundNumber = `RF-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      const res = await tx.customerRefund.updateMany({
        where: { id: r.id, status: "draft" },
        data: { status: "recorded", refundNumber, refundedOn, recordedAt: new Date(), recordedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This refund changed meanwhile -- reload");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "customer_refund", entityId: r.id, action: "transition",
        beforeValue: { status: "draft" }, afterValue: { status: "recorded", refundNumber, amount: r.amount.toString(), currency: r.currency.trim(), refundedOn: isoDate(refundedOn) },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "customer_refund", id: r.id, event: "post" });
      await notifyCreator(tx, session.orgId, {
        creatorId: r.createdById, actorId: session.userId, type: "refund_recorded",
        title: `Refund ${refundNumber} to ${r.customer.name} was recorded`, link: `/refunds/${r.id}`,
      });
    });
  } catch (err) {
    throw mapCreditDbError(err);
  }
  return getRefund(session, r.id);
}

export async function voidRefund(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "refund:void");
  const parsed = z.object({ reason: reasonSchema }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a refund", parsed.error.issues);
  const r = await findRefundInScope(session, id);
  if (!r) throw new NotFoundError("Refund");
  if (r.status === "void") return refundView(r); // idempotent
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.customerRefund.updateMany({
        where: { id: r.id, status: r.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This refund changed meanwhile -- reload");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "customer_refund", entityId: r.id, action: "transition",
        beforeValue: { status: r.status, refundNumber: r.refundNumber }, afterValue: { status: "void" }, reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "customer_refund", id: r.id, event: "void" });
    });
  } catch (err) {
    throw mapCreditDbError(err);
  }
  return getRefund(session, r.id);
}
