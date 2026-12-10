// Debit notes (supplier credits): reducing what we owe on ONE posted bill. The AP mirror of credit
// notes. Core, industry-agnostic (migration 20261212090000).
//
//  - Each line credits a quantity of one bill line, at that line's price or a lower one (a price
//    correction); the bill line's discount, tax and tax mode always apply. Per bill line, non-void
//    debit notes (drafts included) never exceed the line total: checked here under the bill's lock and
//    again by the DB trigger.
//  - draft -> issued (gap-free DN-000001, issue date not in the future) -> void (reason). Only issued
//    debit notes reduce the bill's balance; over-debiting leaves the supplier owing us (shown, never hidden).
//  - Financial only: goods sent back to a supplier are not taken out of stock here (use a stock
//    adjustment); see docs/ACCOUNTS_PAYABLE.md.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { notifyCreator } from "../approvals/notification-service";
import { computeTaxedLine, isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";
import { postLedgerForDocument } from "../ledger/posting";
import { branchWhere, findBillInScope } from "./supplier-invoice-service";
import { mapPayablesDbError } from "./payables-errors";

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

const lineSchema = z
  .object({
    supplierInvoiceLineId: z.string().uuid(),
    quantity: z.number().finite().positive("Quantity must be greater than zero").max(1_000_000_000).refine(hasAtMost4dp, "At most 4 decimal places"),
    // Omitted = the bill line's price. Lower = a price correction. Never higher.
    unitPrice: z.number().finite().min(0).max(1e10).refine(hasAtMost4dp, "At most 4 decimal places").optional(),
  })
  .strict();
const linesSchema = z.array(lineSchema).min(1, "A debit note needs at least one line").max(200)
  .refine((ls) => new Set(ls.map((l) => l.supplierInvoiceLineId)).size === ls.length, "Each bill line may appear only once");

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  supplierInvoiceId: z.string().uuid(),
  reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500),
  supplierReference: z.string().trim().min(1).max(100).optional(),
  lines: linesSchema,
}).strict();
const updateSchema = z.object({
  reason: z.string().trim().min(5).max(500).optional(),
  supplierReference: z.string().trim().min(1).max(100).nullable().optional(),
  lines: linesSchema.optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");
const issueSchema = z.object({ issueDate: z.string().optional() }).strict();
const voidSchema = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict();

const INCLUDE = {
  supplier: { select: { id: true, name: true } },
  supplierInvoice: { select: { id: true, billNumber: true, supplierReference: true } },
  lines: { orderBy: { lineNo: "asc" }, include: { supplierInvoiceLine: { select: { lineNo: true, description: true, unitPrice: true } } } },
} satisfies Prisma.DebitNoteInclude;
type Row = Prisma.DebitNoteGetPayload<{ include: typeof INCLUDE }>;

async function findInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.debitNote.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

function toView(r: Row) {
  const sum = (f: (l: Row["lines"][number]) => Prisma.Decimal) => r.lines.reduce((t, l) => t.add(f(l)), ZERO).toString();
  return {
    id: r.id,
    debitNoteNumber: r.debitNoteNumber,
    status: r.status,
    branchId: r.branchId,
    supplier: r.supplier,
    bill: { id: r.supplierInvoice.id, billNumber: r.supplierInvoice.billNumber, supplierReference: r.supplierInvoice.supplierReference },
    currency: r.currency.trim(),
    issueDate: r.issueDate ? isoDate(r.issueDate) : null,
    reason: r.reason,
    supplierReference: r.supplierReference,
    lines: r.lines.map((l) => ({
      id: l.id, lineNo: l.lineNo, supplierInvoiceLineId: l.supplierInvoiceLineId, billLineNo: l.supplierInvoiceLine.lineNo,
      description: l.description, quantity: l.quantity.toString(), unitPrice: l.unitPrice.toString(), billUnitPrice: l.supplierInvoiceLine.unitPrice.toString(),
      discountPercent: l.discountPercent.toString(), netAmount: l.netAmount.toString(), taxCode: l.taxCode, taxPercent: l.taxPercent.toString(),
      taxAmount: l.taxAmount.toString(), lineTotal: l.lineTotal.toString(),
    })),
    netTotal: sum((l) => l.netAmount),
    taxTotal: sum((l) => l.taxAmount),
    total: sum((l) => l.lineTotal),
    issuedAt: r.issuedAt,
    voidedAt: r.voidedAt,
    voidReason: r.voidReason,
    createdAt: r.createdAt,
  };
}
export type DebitNoteView = ReturnType<typeof toView>;

export async function getDebitNote(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payable:read");
  const r = await findInScope(session, id);
  if (!r) throw new NotFoundError("Debit note");
  return toView(r);
}

export async function listDebitNotes(session: AuthenticatedSession, filter: { status?: string; supplierId?: string; supplierInvoiceId?: string; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "payable:read");
  if (filter.status && !["draft", "issued", "void"].includes(filter.status)) throw new ValidationError("Invalid status filter");
  for (const k of ["supplierId", "supplierInvoiceId"] as const) if (filter[k] && !z.string().uuid().safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const where: Prisma.DebitNoteWhereInput = {
    orgId: session.orgId, ...branchWhere(session),
    ...(filter.status ? { status: filter.status as "draft" | "issued" | "void" } : {}),
    ...(filter.supplierId ? { supplierId: filter.supplierId } : {}),
    ...(filter.supplierInvoiceId ? { supplierInvoiceId: filter.supplierInvoiceId } : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.debitNote.count({ where }),
    prisma.debitNote.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map(toView) };
}

/** Per bill line: billed total, already debited (non-void notes), and what can still be debited. */
export async function getDebitableLines(session: AuthenticatedSession, supplierInvoiceId: string) {
  assertCapability(session.role, "payable:read");
  const bill = await findBillInScope(session, supplierInvoiceId);
  if (!bill) throw new NotFoundError("Bill");
  const debited = await debitedByLine(prisma, bill.lines.map((l) => l.id));
  return {
    bill: { id: bill.id, billNumber: bill.billNumber, status: bill.status, supplier: bill.supplier, currency: bill.currency.trim() },
    lines: bill.lines.map((l) => ({
      supplierInvoiceLineId: l.id, lineNo: l.lineNo, description: l.description, quantity: l.quantity.toString(), unitPrice: l.unitPrice.toString(),
      lineTotal: l.lineTotal.toString(), debitedTotal: (debited.get(l.id) ?? ZERO).toString(),
      remainingTotal: Prisma.Decimal.max(l.lineTotal.sub(debited.get(l.id) ?? ZERO), ZERO).toString(),
    })),
  };
}

async function debitedByLine(db: Db, lineIds: string[]) {
  if (!lineIds.length) return new Map<string, Prisma.Decimal>();
  const rows = await db.debitNoteLine.groupBy({ by: ["supplierInvoiceLineId"], where: { supplierInvoiceLineId: { in: lineIds }, debitNote: { status: { not: "void" } } }, _sum: { lineTotal: true } });
  return new Map(rows.map((r) => [r.supplierInvoiceLineId, D(r._sum.lineTotal ?? 0)]));
}

type BillRow = NonNullable<Awaited<ReturnType<typeof findBillInScope>>>;

async function buildLines(tx: Prisma.TransactionClient, orgId: string, bill: BillRow, requested: z.infer<typeof lineSchema>[]) {
  const decimals = (await tx.currency.findUnique({ where: { code: bill.currency.trim() } }))?.decimals ?? 2;
  const byId = new Map(bill.lines.map((l) => [l.id, l]));
  const debited = await debitedByLine(tx, bill.lines.map((l) => l.id));
  return requested.map((r, i) => {
    const bl = byId.get(r.supplierInvoiceLineId);
    if (!bl) throw new ValidationError("supplierInvoiceLineId does not belong to this bill");
    const price = r.unitPrice !== undefined ? D(r.unitPrice) : bl.unitPrice;
    if (price.greaterThan(bl.unitPrice)) throw new ValidationError(`Line ${bl.lineNo}: a debit note can't use a higher price than the bill (${bl.unitPrice.toString()})`);
    if (D(r.quantity).greaterThan(bl.quantity)) throw new ValidationError(`Line ${bl.lineNo}: can't debit more than the billed quantity (${bl.quantity.toString()})`);
    const a = computeTaxedLine(r.quantity, price, bl.discountPercent, bl.taxRateId ? [bl.taxPercent] : [], decimals, bl.priceIncludesTax);
    const remaining = bl.lineTotal.sub(debited.get(bl.id) ?? ZERO);
    if (a.total.greaterThan(remaining)) throw new ConflictError(`Line ${bl.lineNo}: only ${Prisma.Decimal.max(remaining, ZERO).toString()} ${bill.currency.trim()} can still be debited`);
    return {
      orgId, lineNo: i + 1, supplierInvoiceLineId: bl.id, description: bl.description, quantity: D(r.quantity), unitPrice: price,
      grossAmount: a.gross, discountPercent: bl.discountPercent, discountAmount: a.discount, netAmount: a.net, taxRateId: bl.taxRateId,
      taxCode: bl.taxCode, taxPercent: bl.taxPercent, taxAmount: a.tax, lineTotal: a.total, currency: bill.currency.trim(), priceIncludesTax: bl.priceIncludesTax,
    };
  });
}

const lockBill = (tx: Prisma.TransactionClient, billId: string) => tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"debit_bill:" + billId}))`;

export async function createDebitNoteDraft(session: AuthenticatedSession, input: unknown): Promise<{ debitNote: DebitNoteView; replayed: boolean }> {
  assertCapability(session.role, "debit_note:create");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid debit note", parsed.error.issues);
  const d = parsed.data;
  const replay = async () => {
    const e = await prisma.debitNote.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, select: { id: true, supplierInvoiceId: true } });
    if (!e) return null;
    const r = await findInScope(session, e.id);
    if (!r || e.supplierInvoiceId !== d.supplierInvoiceId) throw new ConflictError("clientRequestId was already used for a different debit note");
    return { debitNote: toView(r), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;
  const bill = await findBillInScope(session, d.supplierInvoiceId);
  if (!bill) throw new NotFoundError("Bill");
  if (bill.status !== "posted") throw new ConflictError("Only a posted bill can be debited");
  try {
    const id = await prisma.$transaction(async (tx) => {
      await lockBill(tx, bill.id);
      const lines = await buildLines(tx, session.orgId, bill, d.lines);
      const n = await tx.debitNote.create({
        data: {
          orgId: session.orgId, branchId: bill.branchId, supplierInvoiceId: bill.id, supplierId: bill.supplierId, currency: bill.currency.trim(),
          reason: d.reason, supplierReference: d.supplierReference ?? null, clientRequestId: d.clientRequestId, createdById: session.userId,
        },
      });
      await tx.debitNoteLine.createMany({ data: lines.map((l) => ({ ...l, debitNoteId: n.id })) });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: bill.branchId, actorUserId: session.userId, entityType: "debit_note", entityId: n.id, action: "create",
        afterValue: { billNumber: bill.billNumber, lineCount: lines.length, total: lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString() }, reason: d.reason,
      });
      return n.id;
    });
    return { debitNote: await getDebitNote(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapPayablesDbError(err);
  }
}

export async function updateDebitNoteDraft(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "debit_note:create");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid debit note update", parsed.error.issues);
  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Debit note");
  if (existing.status !== "draft") throw new ConflictError(`Only draft debit notes can be edited; this one is ${existing.status}`);
  const bill = await findBillInScope(session, existing.supplierInvoiceId);
  if (!bill) throw new NotFoundError("Bill");
  try {
    await prisma.$transaction(async (tx) => {
      await lockBill(tx, bill.id);
      if (parsed.data.lines) {
        await tx.debitNoteLine.deleteMany({ where: { orgId: session.orgId, debitNoteId: existing.id } });
        const lines = await buildLines(tx, session.orgId, bill, parsed.data.lines);
        await tx.debitNoteLine.createMany({ data: lines.map((l) => ({ ...l, debitNoteId: existing.id })) });
      }
      const res = await tx.debitNote.updateMany({
        where: { id: existing.id, status: "draft" },
        data: {
          ...(parsed.data.reason !== undefined ? { reason: parsed.data.reason } : {}),
          ...(parsed.data.supplierReference !== undefined ? { supplierReference: parsed.data.supplierReference } : {}),
          updatedAt: new Date(),
        },
      });
      if (res.count !== 1) throw new ConflictError("This debit note is no longer a draft");
      await recordAudit(tx, { orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "debit_note", entityId: existing.id, action: "update", afterValue: { linesReplaced: !!parsed.data.lines } });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getDebitNote(session, existing.id);
}

export async function issueDebitNote(session: AuthenticatedSession, id: string, input: unknown = {}) {
  assertCapability(session.role, "debit_note:issue");
  const parsed = issueSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid issue request", parsed.error.issues);
  const today = todayUtc();
  const issueDate = parsed.data.issueDate ? parseIsoDate(parsed.data.issueDate) : today;
  if (!issueDate) throw new ValidationError("issueDate must be a real date in the format YYYY-MM-DD");
  if (issueDate.getTime() > today.getTime()) throw new ValidationError("A debit note can't be issued with a future date");
  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Debit note");
  if (existing.status === "issued") return toView(existing); // idempotent
  if (existing.status !== "draft") throw new ConflictError(`A ${existing.status} debit note can't be issued`);
  if (!existing.lines.length) throw new ConflictError("A debit note with no lines can't be issued");
  const total = existing.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"debit_note_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(debit_note_number from '^DN-([0-9]+)$')::int) AS n FROM debit_note WHERE org_id = ${session.orgId}::uuid`;
      const debitNoteNumber = `DN-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      const res = await tx.debitNote.updateMany({
        where: { id: existing.id, status: "draft" },
        data: { status: "issued", debitNoteNumber, issueDate, issuedAt: new Date(), issuedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This debit note is no longer a draft");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "debit_note", entityId: existing.id, action: "transition",
        beforeValue: { status: "draft" }, afterValue: { status: "issued", debitNoteNumber, issueDate: isoDate(issueDate), total: total.toString(), billNumber: existing.supplierInvoice.billNumber },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "debit_note", id: existing.id, event: "post" });
      await notifyCreator(tx, session.orgId, {
        creatorId: existing.createdById, actorId: session.userId, type: "debit_note_issued",
        title: `Debit note ${debitNoteNumber} was issued`, body: `Against ${existing.supplierInvoice.billNumber} for ${existing.supplier.name}.`, link: `/payables/debit-notes/${existing.id}`,
      });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getDebitNote(session, existing.id);
}

export async function voidDebitNote(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "debit_note:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a debit note", parsed.error.issues);
  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Debit note");
  if (existing.status === "void") return toView(existing); // idempotent
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.debitNote.updateMany({
        where: { id: existing.id, status: existing.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This debit note was changed by someone else -- reload and retry");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "debit_note", entityId: existing.id, action: "transition",
        beforeValue: { status: existing.status, debitNoteNumber: existing.debitNoteNumber }, afterValue: { status: "void" }, reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "debit_note", id: existing.id, event: "void" });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getDebitNote(session, existing.id);
}
