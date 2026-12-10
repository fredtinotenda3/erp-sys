// Supplier payments: money paid out to a supplier, and its allocation to posted bills. The AP mirror
// of customer payments, with a draft step so the payment can be approved before it is recorded
// (approval policy "supplier_payment", like customer refunds). Core (migration 20261212090000).
//
//  - draft (editable, no number) -> recorded (gap-free PAY-000001, paid-on date not in the future,
//    approval gate, ledger posting) -> void (reason; releases every allocation, reverses the posting).
//  - Allocations: to POSTED bills of the same supplier, branch and currency; never more than the payment
//    has unallocated or the bill still owes (service under row locks + DB trigger). Append-only; to move
//    money between bills, void the payment and record it again. Unallocated money stays on the
//    supplier's account as a prepayment/advance and can be allocated later.
//  - Records a payment made by other means (bank transfer, cash...); it does not move money.
import { assertUsableBankAccount } from "../bank/bank-service";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { assertApproved } from "../approvals/approval-service";
import { notifyCreator } from "../approvals/notification-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";
import { postLedgerForDocument } from "../ledger/posting";
import { branchWhere } from "./supplier-invoice-service";
import { mapPayablesDbError } from "./payables-errors";

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const METHODS = ["cash", "bank_transfer", "mobile_money", "card", "cheque", "other"] as const;
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const amountSchema = z.number().finite().positive("Amount must be greater than zero").max(1e10).refine(hasAtMost4dp, "At most 4 decimal places");
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");

const allocationSchema = z.object({ supplierInvoiceId: z.string().uuid(), amount: amountSchema }).strict();
const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  supplierId: z.string().uuid(),
  branchId: z.string().uuid(),
  currency: z.string().trim().length(3),
  amount: amountSchema,
  method: z.enum(METHODS),
  // The bank or cash account the money leaves from (optional; same currency). Decides the ledger account.
  bankAccountId: z.string().uuid().optional(),
  reference: z.string().trim().min(1).max(100).optional(),
  notes: z.string().trim().min(1).max(2000).optional(),
}).strict();
const updateSchema = z.object({
  amount: amountSchema.optional(),
  method: z.enum(METHODS).optional(),
  bankAccountId: z.string().uuid().nullable().optional(),
  reference: z.string().trim().min(1).max(100).nullable().optional(),
  notes: z.string().trim().min(1).max(2000).nullable().optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");
const recordSchema = z.object({
  paidOn: dateSchema.optional(),
  allocations: z.array(allocationSchema).max(100).refine((a) => new Set(a.map((x) => x.supplierInvoiceId)).size === a.length, "Each bill may appear only once").optional(),
}).strict();
const allocateSchema = z.object({ clientRequestId: z.string().uuid(), supplierInvoiceId: z.string().uuid(), amount: amountSchema }).strict();
const voidSchema = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict();

const INCLUDE = {
  supplier: { select: { id: true, name: true } },
  allocations: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], include: { supplierInvoice: { select: { id: true, billNumber: true, supplierReference: true } } } },
} satisfies Prisma.SupplierPaymentInclude;
type Row = Prisma.SupplierPaymentGetPayload<{ include: typeof INCLUDE }>;

async function findInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.supplierPayment.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

function toView(r: Row) {
  const allocated = r.allocations.reduce((t, a) => t.add(a.amount), ZERO);
  const live = r.status === "recorded";
  return {
    id: r.id,
    paymentNumber: r.paymentNumber,
    status: r.status,
    branchId: r.branchId,
    supplier: r.supplier,
    paidOn: r.paidOn ? isoDate(r.paidOn) : null,
    amount: r.amount.toString(),
    currency: r.currency.trim(),
    method: r.method,
    bankAccountId: r.bankAccountId,
    reference: r.reference,
    notes: r.notes,
    allocated: allocated.toString(),
    // Only a recorded payment has money to allocate; a void one releases everything.
    unallocated: live ? r.amount.sub(allocated).toString() : null,
    allocations: r.allocations.map((a) => ({
      id: a.id, supplierInvoiceId: a.supplierInvoiceId, billNumber: a.supplierInvoice.billNumber, supplierReference: a.supplierInvoice.supplierReference,
      amount: a.amount.toString(), counts: live, createdAt: a.createdAt,
    })),
    recordedAt: r.recordedAt,
    voidedAt: r.voidedAt,
    voidReason: r.voidReason,
    createdAt: r.createdAt,
  };
}
export type SupplierPaymentView = ReturnType<typeof toView>;

export async function getSupplierPayment(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payable:read");
  const r = await findInScope(session, id);
  if (!r) throw new NotFoundError("Supplier payment");
  return toView(r);
}

export async function listSupplierPayments(session: AuthenticatedSession, filter: { status?: string; supplierId?: string; unallocated?: boolean; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "payable:read");
  if (filter.status && !["draft", "recorded", "void"].includes(filter.status)) throw new ValidationError("Invalid status filter");
  if (filter.supplierId && !z.string().uuid().safeParse(filter.supplierId).success) throw new ValidationError("Invalid supplierId");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  let ids: string[] | null = null;
  if (filter.unallocated) {
    const rows = await prisma.$queryRaw<{ id: string }[]>`
      SELECT id FROM supplier_payment WHERE org_id = ${session.orgId}::uuid AND status = 'recorded' AND supplier_payment_unallocated(id) > 0`;
    ids = rows.map((r) => r.id);
  }
  const where: Prisma.SupplierPaymentWhereInput = {
    orgId: session.orgId, ...branchWhere(session),
    ...(filter.status ? { status: filter.status as "draft" | "recorded" | "void" } : {}),
    ...(filter.supplierId ? { supplierId: filter.supplierId } : {}),
    ...(ids ? { id: { in: ids } } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.supplierPayment.count({ where }),
    prisma.supplierPayment.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map(toView) };
}

async function decimalsOf(db: Db, code: string) {
  const c = await db.currency.findUnique({ where: { code } });
  if (!c) throw new ValidationError(`Unknown currency code "${code}"`);
  return c.decimals;
}

export async function createSupplierPaymentDraft(session: AuthenticatedSession, input: unknown): Promise<{ payment: SupplierPaymentView; replayed: boolean }> {
  assertCapability(session.role, "supplier_payment:record");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid supplier payment", parsed.error.issues);
  const d = parsed.data;
  const currency = d.currency.toUpperCase();
  const replay = async () => {
    const e = await prisma.supplierPayment.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, select: { id: true, supplierId: true, amount: true } });
    if (!e) return null;
    const r = await findInScope(session, e.id);
    if (!r || e.supplierId !== d.supplierId || !e.amount.equals(D(d.amount))) throw new ConflictError("clientRequestId was already used for a different payment");
    return { payment: toView(r), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;
  assertBranchAccess(session, d.branchId);
  const [branch, supplier] = await Promise.all([
    prisma.branch.findFirst({ where: { orgId: session.orgId, id: d.branchId }, select: { id: true } }),
    prisma.supplier.findFirst({ where: { orgId: session.orgId, id: d.supplierId }, select: { id: true } }),
  ]);
  if (!branch) throw new NotFoundError("Branch");
  if (!supplier) throw new NotFoundError("Supplier");
  if (!fitsCurrency(d.amount, await decimalsOf(prisma, currency))) throw new ValidationError(`The amount has more decimal places than ${currency} allows`);
  try {
    const id = await prisma.$transaction(async (tx) => {
      if (d.bankAccountId) await assertUsableBankAccount(tx, session, d.bankAccountId, currency);
      const p = await tx.supplierPayment.create({
        data: {
          orgId: session.orgId, branchId: d.branchId, supplierId: d.supplierId, status: "draft", amount: D(d.amount), currency, method: d.method, bankAccountId: d.bankAccountId ?? null,
          reference: d.reference ?? null, notes: d.notes ?? null, clientRequestId: d.clientRequestId, createdById: session.userId,
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "supplier_payment", entityId: p.id, action: "create",
        afterValue: { supplierId: d.supplierId, amount: p.amount.toString(), currency, method: d.method },
      });
      return p.id;
    });
    return { payment: await getSupplierPayment(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapPayablesDbError(err);
  }
}

export async function updateSupplierPaymentDraft(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "supplier_payment:record");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid payment update", parsed.error.issues);
  const p = await findInScope(session, id);
  if (!p) throw new NotFoundError("Supplier payment");
  if (p.status !== "draft") throw new ConflictError(`Only a draft payment can be edited; this one is ${p.status}`);
  if (parsed.data.amount !== undefined && !fitsCurrency(parsed.data.amount, await decimalsOf(prisma, p.currency.trim()))) throw new ValidationError("The amount has more decimal places than the currency allows");
  await prisma.$transaction(async (tx) => {
    if (parsed.data.bankAccountId) await assertUsableBankAccount(tx, session, parsed.data.bankAccountId, p.currency.trim());
    const res = await tx.supplierPayment.updateMany({
      where: { id: p.id, status: "draft" },
      data: {
        ...(parsed.data.bankAccountId !== undefined ? { bankAccountId: parsed.data.bankAccountId } : {}),
        ...(parsed.data.amount !== undefined ? { amount: D(parsed.data.amount) } : {}),
        ...(parsed.data.method !== undefined ? { method: parsed.data.method } : {}),
        ...(parsed.data.reference !== undefined ? { reference: parsed.data.reference } : {}),
        ...(parsed.data.notes !== undefined ? { notes: parsed.data.notes } : {}),
        updatedAt: new Date(),
      },
    });
    if (res.count !== 1) throw new ConflictError("This payment is no longer a draft");
    await recordAudit(tx, {
      orgId: session.orgId, branchId: p.branchId, actorUserId: session.userId, entityType: "supplier_payment", entityId: p.id, action: "update",
      beforeValue: { amount: p.amount.toString(), method: p.method }, afterValue: { ...(parsed.data.amount !== undefined ? { amount: String(parsed.data.amount) } : {}), ...(parsed.data.method ? { method: parsed.data.method } : {}) },
    });
  });
  return getSupplierPayment(session, p.id);
}

/**
 * Writes allocations with both sides checked under row locks (bills locked in id order so two
 * allocators never deadlock). Used when recording and when allocating later.
 */
async function writeAllocations(tx: Prisma.TransactionClient, session: AuthenticatedSession, p: { id: string; branchId: string; supplierId: string; currency: string; amount: Prisma.Decimal }, allocs: { supplierInvoiceId: string; amount: number; clientRequestId?: string }[]) {
  if (!allocs.length) return [];
  const decimals = await decimalsOf(tx, p.currency);
  await tx.$queryRaw`SELECT id FROM supplier_payment WHERE id = ${p.id}::uuid FOR UPDATE`;
  const ids = [...allocs.map((a) => a.supplierInvoiceId)].sort();
  const bills = await tx.$queryRaw<{ id: string; branch_id: string; supplier_id: string; currency: string; status: string; bill_number: string | null }[]>`
    SELECT id, branch_id, supplier_id, currency, status, bill_number FROM supplier_invoice
     WHERE org_id = ${session.orgId}::uuid AND id = ANY(${ids}::uuid[]) ORDER BY id FOR UPDATE`;
  const byId = new Map(bills.map((b) => [b.id, b]));
  let unallocated = D((await tx.$queryRaw<{ v: Prisma.Decimal }[]>`SELECT supplier_payment_unallocated(${p.id}::uuid) AS v`)[0]!.v);
  const written = [];
  for (const a of allocs) {
    const b = byId.get(a.supplierInvoiceId);
    if (!b || !(session.role === "OWNER_ADMIN" || session.branchIds.includes(b.branch_id))) throw new NotFoundError("Bill");
    if (b.status !== "posted") throw new ConflictError(`Bill ${b.bill_number ?? "(draft)"} is ${b.status}; payments can only be allocated to posted bills`);
    if (b.supplier_id !== p.supplierId || b.branch_id !== p.branchId) throw new ConflictError(`Bill ${b.bill_number} belongs to a different supplier or branch`);
    if (b.currency.trim() !== p.currency) throw new ConflictError(`Bill ${b.bill_number} is in ${b.currency.trim()}, the payment in ${p.currency} -- no implicit conversion`);
    const amount = D(a.amount);
    if (!fitsCurrency(amount, decimals)) throw new ValidationError(`An allocation has more decimal places than ${p.currency} allows`);
    const owed = D((await tx.$queryRaw<{ v: Prisma.Decimal }[]>`SELECT supplier_invoice_balance(${b.id}::uuid) AS v`)[0]!.v);
    if (amount.greaterThan(owed)) throw new ConflictError(`Bill ${b.bill_number} only has ${Prisma.Decimal.max(owed, ZERO).toString()} ${p.currency} outstanding`);
    if (amount.greaterThan(unallocated)) throw new ConflictError(`The payment only has ${unallocated.toString()} ${p.currency} left to allocate`);
    const row = await tx.supplierPaymentAllocation.create({
      data: { orgId: session.orgId, paymentId: p.id, supplierInvoiceId: b.id, amount, clientRequestId: a.clientRequestId ?? null, createdById: session.userId },
    });
    unallocated = unallocated.sub(amount);
    written.push({ id: row.id, billNumber: b.bill_number, amount: amount.toString() });
  }
  return written;
}

export async function recordSupplierPayment(session: AuthenticatedSession, id: string, input: unknown = {}) {
  assertCapability(session.role, "supplier_payment:record");
  const parsed = recordSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid payment", parsed.error.issues);
  const today = todayUtc();
  const paidOn = parsed.data.paidOn ? parseIsoDate(parsed.data.paidOn) : today;
  if (!paidOn) throw new ValidationError("paidOn must be a real date in the format YYYY-MM-DD");
  if (paidOn.getTime() > today.getTime()) throw new ValidationError("A payment can't be recorded with a future date");
  const p = await findInScope(session, id);
  if (!p) throw new NotFoundError("Supplier payment");
  if (p.status === "recorded") return toView(p); // idempotent
  if (p.status !== "draft") throw new ConflictError(`A ${p.status} payment can't be recorded`);
  try {
    await prisma.$transaction(async (tx) => {
      await assertApproved(tx, session, "supplier_payment", p.id, p.amount, p.currency.trim());
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"supplier_payment_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(payment_number from '^PAY-([0-9]+)$')::int) AS n FROM supplier_payment WHERE org_id = ${session.orgId}::uuid`;
      const paymentNumber = `PAY-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      const res = await tx.supplierPayment.updateMany({
        where: { id: p.id, status: "draft" },
        data: { status: "recorded", paymentNumber, paidOn, recordedAt: new Date(), recordedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This payment changed meanwhile -- reload");
      const written = await writeAllocations(tx, session, { id: p.id, branchId: p.branchId, supplierId: p.supplierId, currency: p.currency.trim(), amount: p.amount }, parsed.data.allocations ?? []);
      await recordAudit(tx, {
        orgId: session.orgId, branchId: p.branchId, actorUserId: session.userId, entityType: "supplier_payment", entityId: p.id, action: "transition",
        beforeValue: { status: "draft" }, afterValue: { status: "recorded", paymentNumber, amount: p.amount.toString(), currency: p.currency.trim(), paidOn: isoDate(paidOn), allocations: written },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "supplier_payment", id: p.id, event: "post" });
      await notifyCreator(tx, session.orgId, {
        creatorId: p.createdById, actorId: session.userId, type: "supplier_payment_recorded",
        title: `Payment ${paymentNumber} to ${p.supplier.name} was recorded`, link: `/payables/payments/${p.id}`,
      });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getSupplierPayment(session, p.id);
}

/** 201 new, 200 + replayed for a retry of the same clientRequestId. */
export async function allocateSupplierPayment(session: AuthenticatedSession, id: string, input: unknown): Promise<{ payment: SupplierPaymentView; replayed: boolean }> {
  assertCapability(session.role, "supplier_payment:record");
  const parsed = allocateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid allocation", parsed.error.issues);
  const d = parsed.data;
  const p = await findInScope(session, id);
  if (!p) throw new NotFoundError("Supplier payment");
  const prior = await prisma.supplierPaymentAllocation.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.paymentId !== p.id || prior.supplierInvoiceId !== d.supplierInvoiceId || !prior.amount.equals(D(d.amount))) throw new ConflictError("clientRequestId was already used for a different allocation");
    return { payment: toView(p), replayed: true };
  }
  if (p.status !== "recorded") throw new ConflictError(`Only a recorded payment can be allocated (this one is ${p.status})`);
  try {
    await prisma.$transaction(async (tx) => {
      const written = await writeAllocations(tx, session, { id: p.id, branchId: p.branchId, supplierId: p.supplierId, currency: p.currency.trim(), amount: p.amount }, [{ ...d }]);
      await recordAudit(tx, {
        orgId: session.orgId, branchId: p.branchId, actorUserId: session.userId, entityType: "supplier_payment_allocation", entityId: written[0]!.id, action: "create",
        afterValue: { paymentNumber: p.paymentNumber, billNumber: written[0]!.billNumber, amount: written[0]!.amount },
      });
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      return allocateSupplierPayment(session, id, input);
    }
    throw mapPayablesDbError(err);
  }
  return { payment: await getSupplierPayment(session, p.id), replayed: false };
}

export async function voidSupplierPayment(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "supplier_payment:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a payment", parsed.error.issues);
  const p = await findInScope(session, id);
  if (!p) throw new NotFoundError("Supplier payment");
  if (p.status === "void") return toView(p); // idempotent
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.supplierPayment.updateMany({
        where: { id: p.id, status: p.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This payment was changed by someone else -- reload and retry");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: p.branchId, actorUserId: session.userId, entityType: "supplier_payment", entityId: p.id, action: "transition",
        beforeValue: { status: p.status, paymentNumber: p.paymentNumber },
        afterValue: { status: "void", releasedAllocations: p.allocations.map((a) => ({ billNumber: a.supplierInvoice.billNumber, amount: a.amount.toString() })) },
        reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "supplier_payment", id: p.id, event: "void" });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getSupplierPayment(session, p.id);
}
