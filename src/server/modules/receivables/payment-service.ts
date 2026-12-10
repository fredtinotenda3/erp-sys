// Customer payments (receipts) and their allocation to issued invoices.
//
// Core, industry-agnostic. Rules (the DB enforces them too -- migration
// 20261209110000_invoicing_and_receivables):
//  - A payment is money received from one customer, at one branch, in one
//    currency, on a date (RCPT- number, gap-free per organisation). It never
//    changes except recorded -> void, and is never deleted.
//  - Allocations apply part or all of a payment to ISSUED invoices of the same
//    customer, branch and currency. They are append-only. Neither side may be
//    over-allocated. No currency conversion is ever implied: a payment in ZAR
//    cannot settle a USD invoice (that needs an explicit, rate-cited FX step,
//    which is deliberately not invented here).
//  - Money not yet allocated stays on the customer's account as unapplied cash
//    and can be allocated later (allocatePayment).
//  - Voiding a payment (e.g. a bounced cheque) releases ALL its allocations at
//    once: they remain on record but stop counting, so the invoices it paid
//    become outstanding again. Nothing is edited or deleted.
//  - Branch-scoped like invoices; out of scope -> "not found".
import { assertUsableBankAccount } from "../bank/bank-service";
import { postLedgerForDocument } from "../ledger/posting";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import type { DecimalInput } from "./ar-math";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "./ar-math";
import { amountsOf, branchWhere, findInvoiceInScope } from "./invoice-service";
import { mapReceivablesDbError } from "./receivables-errors";

export const PAYMENT_METHOD_VALUES = ["cash", "bank_transfer", "mobile_money", "card", "cheque", "other"] as const;
export const PAYMENT_STATUS_VALUES = ["recorded", "void"] as const;
export type PaymentStatus = (typeof PAYMENT_STATUS_VALUES)[number];

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const MAX_AMOUNT = 9_999_999_999;

const amountSchema = z.number().finite().positive("Amount must be greater than zero").max(MAX_AMOUNT);

const allocationInput = z.object({ invoiceId: z.string().uuid(), amount: amountSchema });

const recordSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    branchId: z.string().uuid(),
    customerId: z.string().uuid(),
    currency: z.string().trim().toUpperCase().length(3),
    amount: amountSchema,
    receivedOn: z.string(), // YYYY-MM-DD
    method: z.enum(PAYMENT_METHOD_VALUES),
    // The bank or cash account the money went into (optional; same currency). Decides the ledger account.
    bankAccountId: z.string().uuid().optional(),
    reference: z.string().trim().min(1).max(100).optional(),
    notes: z.string().trim().min(1).max(2000).optional(),
    allocations: z
      .array(allocationInput)
      .max(100)
      .refine((as) => new Set(as.map((a) => a.invoiceId)).size === as.length, "Each invoice may appear only once")
      .optional(),
  })
  .strict();

const allocateSchema = z.object({ clientRequestId: z.string().uuid(), invoiceId: z.string().uuid(), amount: amountSchema }).strict();

const voidSchema = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict();

const INCLUDE = {
  customer: { select: { id: true, name: true } },
  allocations: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { invoice: { select: { id: true, invoiceNumber: true, status: true } } },
  },
  // Refunds paid out of this payment's unallocated cash (migration 20261211110000).
  refunds: { where: { status: "recorded" }, select: { id: true, refundNumber: true, amount: true, refundedOn: true } },
} satisfies Prisma.CustomerPaymentInclude;

type PaymentRow = Prisma.CustomerPaymentGetPayload<{ include: typeof INCLUDE }>;

async function findPaymentInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.customerPayment.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

function toView(session: AuthenticatedSession, row: PaymentRow) {
  const allocated = row.allocations.reduce((t, a) => t.add(a.amount), ZERO);
  const refunded = row.refunds.reduce((t, f) => t.add(f.amount), ZERO);
  const isRecorded = row.status === "recorded";
  return {
    id: row.id,
    paymentNumber: row.paymentNumber,
    status: row.status as PaymentStatus,
    branchId: row.branchId,
    customer: { id: row.customer.id, name: row.customer.name },
    receivedOn: isoDate(row.receivedOn),
    amount: row.amount.toString(),
    currency: row.currency.trim(),
    method: row.method,
    bankAccountId: row.bankAccountId,
    reference: row.reference,
    notes: row.notes,
    // A void payment allocates nothing any more and has nothing left to allocate.
    allocated: isRecorded ? allocated.toString() : "0",
    refunded: isRecorded ? refunded.toString() : "0",
    // Same definition as SQL payment_unallocated(): amount - allocations - refunds paid out of it.
    unallocated: isRecorded ? row.amount.sub(allocated).sub(refunded).toString() : "0",
    refunds: row.refunds.map((f) => ({ id: f.id, refundNumber: f.refundNumber, amount: f.amount.toString(), refundedOn: f.refundedOn ? isoDate(f.refundedOn) : null })),
    ...(hasCapability(session.role, "invoice:read")
      ? {
          allocations: row.allocations.map((a) => ({
            id: a.id,
            invoiceId: a.invoice.id,
            invoiceNumber: a.invoice.invoiceNumber,
            amount: a.amount.toString(),
            createdAt: a.createdAt,
            counts: isRecorded,
          })),
        }
      : {}),
    createdAt: row.createdAt,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
  };
}

export type PaymentView = ReturnType<typeof toView>;

export async function getPayment(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payment:read");
  const row = await findPaymentInScope(session, id);
  if (!row) throw new NotFoundError("Payment");
  return toView(session, row);
}

export interface ListPaymentsFilter {
  status?: PaymentStatus;
  customerId?: string;
  branchId?: string;
  /** Recorded payments with money not yet allocated. */
  unallocated?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

export async function listPayments(session: AuthenticatedSession, filter: ListPaymentsFilter = {}) {
  assertCapability(session.role, "payment:read");
  if (filter.status && !(PAYMENT_STATUS_VALUES as readonly string[]).includes(filter.status)) throw new ValidationError("Invalid status filter");
  const uuid = z.string().uuid();
  for (const k of ["customerId", "branchId"] as const) {
    if (filter[k] && !uuid.safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  }
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const search = filter.search?.trim();

  let unallocatedIds: string[] | null = null;
  if (filter.unallocated) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT p.id FROM customer_payment p
       WHERE p.org_id = ${session.orgId}::uuid AND p.status = 'recorded'
         AND payment_unallocated(p.id) > 0`;
    unallocatedIds = rows.map((r) => r.id);
  }

  const where: Prisma.CustomerPaymentWhereInput = {
    orgId: session.orgId,
    ...(filter.branchId ? { branchId: filter.branchId } : branchWhere(session)),
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.customerId ? { customerId: filter.customerId } : {}),
    ...(unallocatedIds ? { id: { in: unallocatedIds } } : {}),
    ...(search
      ? {
          OR: [
            { paymentNumber: { contains: search, mode: "insensitive" } },
            { reference: { contains: search, mode: "insensitive" } },
            { customer: { name: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.customerPayment.count({ where }),
    prisma.customerPayment.findMany({ where, include: INCLUDE, orderBy: [{ receivedOn: "desc" }, { createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map((r) => toView(session, r)) };
}

/**
 * Validates and writes allocations of `payment` inside `tx`. Locks the invoice
 * rows in id order (so two concurrent allocators can't deadlock), re-reads
 * their outstanding amounts under the lock, and refuses anything that doesn't
 * fit. The DB trigger re-checks the same rules as the final guarantee.
 */
async function writeAllocations(
  tx: Prisma.TransactionClient,
  session: AuthenticatedSession,
  payment: { id: string; branchId: string; customerId: string; currency: string; amount: Prisma.Decimal },
  requests: { invoiceId: string; amount: number; clientRequestId?: string }[],
  decimals: number,
) {
  if (requests.length === 0) return [];
  const ids = [...new Set(requests.map((r) => r.invoiceId))].sort();
  await tx.$queryRaw`SELECT id FROM invoice WHERE org_id = ${session.orgId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;

  const already = await tx.paymentAllocation.aggregate({ where: { orgId: session.orgId, paymentId: payment.id }, _sum: { amount: true } });
  const refundedOut = await tx.customerRefund.aggregate({ where: { orgId: session.orgId, sourcePaymentId: payment.id, status: "recorded" }, _sum: { amount: true } });
  let remainingOnPayment = payment.amount.sub(D(already._sum.amount ?? 0)).sub(D(refundedOut._sum.amount ?? 0));
  const written: { invoiceId: string; invoiceNumber: string | null; amount: string }[] = [];

  for (const r of requests) {
    const amount = D(r.amount);
    if (!fitsCurrency(amount, decimals)) throw new ValidationError(`Allocation amounts in ${payment.currency} support at most ${decimals} decimal places`);
    const invoice = await findInvoiceInScope(session, r.invoiceId, tx);
    if (!invoice) throw new ValidationError("invoiceId does not refer to an invoice you can access");
    if (invoice.status !== "issued") throw new ConflictError(`Invoice ${invoice.invoiceNumber ?? "(draft)"} is ${invoice.status}; payments can only be allocated to issued invoices`);
    if (invoice.customerId !== payment.customerId) throw new ValidationError(`Invoice ${invoice.invoiceNumber} belongs to a different customer`);
    if (invoice.branchId !== payment.branchId) throw new ValidationError(`Invoice ${invoice.invoiceNumber} belongs to a different branch`);
    if (invoice.currency.trim() !== payment.currency) {
      throw new ValidationError(`Invoice ${invoice.invoiceNumber} is in ${invoice.currency.trim()}; this payment is in ${payment.currency} (no implicit currency conversion)`);
    }
    const { outstanding } = amountsOf(invoice);
    if (amount.greaterThan(outstanding)) {
      throw new ConflictError(`Invoice ${invoice.invoiceNumber} has only ${outstanding.toString()} ${payment.currency} outstanding`);
    }
    if (amount.greaterThan(remainingOnPayment)) {
      throw new ConflictError(`This payment has only ${remainingOnPayment.toString()} ${payment.currency} left to allocate`);
    }
    await tx.paymentAllocation.create({
      data: { orgId: session.orgId, paymentId: payment.id, invoiceId: invoice.id, amount, clientRequestId: r.clientRequestId ?? null, createdById: session.userId },
    });
    remainingOnPayment = remainingOnPayment.sub(amount);
    written.push({ invoiceId: invoice.id, invoiceNumber: invoice.invoiceNumber, amount: amount.toString() });
  }
  return written;
}

/** 201 for a new receipt, 200 + replayed for a retry of the same clientRequestId. */
export async function recordPayment(session: AuthenticatedSession, input: unknown): Promise<{ payment: PaymentView; replayed: boolean }> {
  assertCapability(session.role, "payment:record");
  const parsed = recordSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid payment", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const existing = await prisma.customerPayment.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
    if (!existing) return null;
    const same =
      existing.customerId === d.customerId && existing.branchId === d.branchId && existing.currency.trim() === d.currency && existing.amount.equals(D(d.amount));
    if (!same) throw new ConflictError("clientRequestId was already used for a different payment");
    return { payment: await getPayment(session, existing.id), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  assertBranchAccess(session, d.branchId);
  const receivedOn = parseIsoDate(d.receivedOn);
  if (!receivedOn) throw new ValidationError("receivedOn must be a real date in the format YYYY-MM-DD");
  if (receivedOn.getTime() > todayUtc().getTime()) throw new ValidationError("A payment can't be received in the future");
  const [branch, customer, currency] = await Promise.all([
    prisma.branch.findFirst({ where: { orgId: session.orgId, id: d.branchId } }),
    prisma.customer.findFirst({ where: { orgId: session.orgId, id: d.customerId } }),
    prisma.currency.findUnique({ where: { code: d.currency } }),
  ]);
  if (!branch) throw new ValidationError("branchId does not belong to this organization");
  // An inactive customer can still settle what they owe, so status is deliberately not checked.
  if (!customer) throw new ValidationError("customerId does not belong to this organization");
  if (!currency) throw new ValidationError(`Unknown currency code "${d.currency}"`);
  if (!fitsCurrency(d.amount, currency.decimals)) throw new ValidationError(`${d.currency} amounts support at most ${currency.decimals} decimal places`);
  const allocs = d.allocations ?? [];
  const allocTotal = allocs.reduce((t, a) => t.add(D(a.amount)), ZERO);
  if (allocTotal.greaterThan(D(d.amount))) throw new ValidationError("Allocations add up to more than the payment amount");

  try {
    const id = await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"payment_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(payment_number from '^RCPT-([0-9]+)$')::int) AS n
          FROM customer_payment WHERE org_id = ${session.orgId}::uuid`;
      const paymentNumber = `RCPT-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      if (d.bankAccountId) await assertUsableBankAccount(tx, session, d.bankAccountId, d.currency);
      const payment = await tx.customerPayment.create({
        data: {
          orgId: session.orgId,
          branchId: d.branchId,
          paymentNumber,
          customerId: d.customerId,
          status: "recorded",
          receivedOn,
          amount: D(d.amount),
          currency: d.currency,
          method: d.method,
          bankAccountId: d.bankAccountId ?? null,
          reference: d.reference ?? null,
          notes: d.notes ?? null,
          clientRequestId: d.clientRequestId,
          createdById: session.userId,
        },
      });
      const written = await writeAllocations(
        tx,
        session,
        { id: payment.id, branchId: payment.branchId, customerId: payment.customerId, currency: d.currency, amount: payment.amount },
        allocs,
        currency.decimals,
      );
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: d.branchId,
        actorUserId: session.userId,
        entityType: "customer_payment",
        entityId: payment.id,
        action: "create",
        afterValue: { paymentNumber, customerId: d.customerId, amount: payment.amount.toString(), currency: d.currency, method: d.method, receivedOn: d.receivedOn, allocations: written },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "customer_payment", id: payment.id, event: "post" });
      return payment.id;
    });
    return { payment: await getPayment(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapReceivablesDbError(err);
  }
}

/** Apply part of an already-recorded payment to one more invoice. Idempotent on clientRequestId. */
export async function allocatePayment(session: AuthenticatedSession, paymentId: string, input: unknown): Promise<{ payment: PaymentView; replayed: boolean }> {
  assertCapability(session.role, "payment:record");
  const parsed = allocateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid allocation", parsed.error.issues);
  const d = parsed.data;

  const payment = await findPaymentInScope(session, paymentId);
  if (!payment) throw new NotFoundError("Payment");

  const replay = async () => {
    const existing = await prisma.paymentAllocation.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
    if (!existing) return null;
    if (existing.paymentId !== payment.id || existing.invoiceId !== d.invoiceId || !existing.amount.equals(D(d.amount))) {
      throw new ConflictError("clientRequestId was already used for a different allocation");
    }
    return { payment: await getPayment(session, payment.id), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;
  if (payment.status !== "recorded") throw new ConflictError("This payment has been voided");
  const currency = await prisma.currency.findUnique({ where: { code: payment.currency.trim() } });
  if (!currency) throw new ValidationError(`Unknown currency code "${payment.currency}"`);

  try {
    await prisma.$transaction(async (tx) => {
      // Serialise against other allocations of, and a void of, this payment.
      await tx.$queryRaw`SELECT id FROM customer_payment WHERE id = ${payment.id}::uuid FOR UPDATE`;
      const cur = await tx.customerPayment.findFirst({ where: { id: payment.id }, select: { status: true } });
      if (!cur || cur.status !== "recorded") throw new ConflictError("This payment has been voided");
      const written = await writeAllocations(
        tx,
        session,
        { id: payment.id, branchId: payment.branchId, customerId: payment.customerId, currency: payment.currency.trim(), amount: payment.amount },
        [{ invoiceId: d.invoiceId, amount: d.amount, clientRequestId: d.clientRequestId }],
        currency.decimals,
      );
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: payment.branchId,
        actorUserId: session.userId,
        entityType: "payment_allocation",
        entityId: payment.id,
        action: "create",
        afterValue: { paymentNumber: payment.paymentNumber, allocations: written },
      });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapReceivablesDbError(err);
  }
  return { payment: await getPayment(session, payment.id), replayed: false };
}

export async function voidPayment(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "payment:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a payment", parsed.error.issues);
  const payment = await findPaymentInScope(session, id);
  if (!payment) throw new NotFoundError("Payment");
  if (payment.status === "void") return getPayment(session, payment.id); // idempotent
  if (payment.refunds.length > 0) throw new ConflictError("This payment has refunds paid out of it; void those refunds before voiding the payment");

  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.customerPayment.updateMany({
        where: { orgId: session.orgId, id: payment.id, status: "recorded" },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This payment was changed by someone else -- reload and retry");
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: payment.branchId,
        actorUserId: session.userId,
        entityType: "customer_payment",
        entityId: payment.id,
        action: "transition",
        beforeValue: { status: "recorded", allocated: payment.allocations.reduce((t, a) => t.add(a.amount), ZERO).toString() },
        afterValue: { status: "void", releasedAllocations: payment.allocations.map((a) => ({ invoiceNumber: a.invoice.invoiceNumber, amount: a.amount.toString() })) },
        reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "customer_payment", id: payment.id, event: "void" });
    });
  } catch (err) {
    throw mapReceivablesDbError(err);
  }
  return getPayment(session, payment.id);
}
