// Credit notes: correcting an ISSUED invoice without editing it (core, industry-agnostic).
//
// A credit note belongs to one issued invoice. Each line credits part of one invoice line:
//   - a QUANTITY (goods returned, short-shipped, rejected), at the invoiced unit price, or
//   - a quantity at a LOWER unit price (price correction: e.g. 100 units over-charged by 0.50
//     -> credit 100 x 0.50).
// The invoice line's own discount % and frozen tax code/% always apply, and the amounts use
// the same frozen arithmetic as invoices (ar-math.computeTaxedLine; the DB verifies it). Per invoice
// line, credited totals on non-void credit notes never exceed that line's total (service under
// the invoice row lock + DB trigger) -- drafts count, so two drafts can't both claim it.
//
// draft -> issued (gap-free CN- number, issue date; approval gate if the org's policy applies)
// -> void (with reason). Only ISSUED credit notes reduce what the invoice is owed:
// outstanding = total - credited - paid. Crediting a paid invoice leaves the customer in credit
// (shown on the invoice and in AR as money owed to them; refunds are out of scope).
// Financial only: a credit note never moves stock. Reading needs invoice:read; drafting
// credit_note:create; issuing/voiding credit_note:issue / credit_note:void.
import { postLedgerForDocument } from "../ledger/posting";
import { notifyCreator } from "../approvals/notification-service";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { assertApproved } from "../approvals/approval-service";
import { computeTaxedLine, isoDate, parseIsoDate, todayUtc, ZERO } from "./ar-math";
import { branchWhere, documentTotals, findInvoiceInScope, taxView, withoutTaxRows } from "./invoice-service";
import { mapReceivablesDbError } from "./receivables-errors";
import { postCreditNoteReturns, returnableAllocations, returnableQty, reverseCreditNoteReturns } from "./credit-note-returns";
import { mapStockTriggerError } from "../inventory/stock-errors";

export const CREDIT_NOTE_STATUS_VALUES = ["draft", "issued", "void"] as const;
export type CreditNoteStatus = (typeof CREDIT_NOTE_STATUS_VALUES)[number];

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

const lineSchema = z
  .object({
    invoiceLineId: z.string().uuid(),
    quantity: z.number().finite().positive("Quantity must be greater than zero").max(1_000_000_000).refine(hasAtMost4dp, "At most 4 decimal places"),
    // Omitted = the invoiced unit price. Lower = a price correction. Never higher.
    unitPrice: z.number().finite().nonnegative().max(9_999_999_999).refine(hasAtMost4dp, "At most 4 decimal places").optional(),
    // The goods physically came back: on issue they re-enter stock (credit-note-returns.ts).
    returnToStock: z.boolean().optional(),
  })
  .strict();

const linesSchema = z
  .array(lineSchema)
  .min(1, "A credit note needs at least one line")
  .max(200)
  .refine((ls) => new Set(ls.map((l) => l.invoiceLineId)).size === ls.length, "Each invoice line may appear only once");

const reasonSchema = z.string().trim().min(5, "Give a reason of at least 5 characters").max(500);

const createSchema = z.object({ clientRequestId: z.string().uuid(), invoiceId: z.string().uuid(), reason: reasonSchema, lines: linesSchema }).strict();
const updateSchema = z
  .object({ reason: reasonSchema.optional(), lines: linesSchema.optional() })
  .strict()
  .refine((d) => d.reason !== undefined || d.lines !== undefined, "No fields supplied to update");
const issueSchema = z.object({ issueDate: z.string().optional() }).strict();
const voidSchema = z.object({ reason: reasonSchema }).strict();

const INCLUDE = {
  customer: { select: { id: true, name: true } },
  invoice: { select: { id: true, invoiceNumber: true, status: true } },
  lines: { orderBy: { lineNo: "asc" }, include: { invoiceLine: { select: { lineNo: true, salesOrderLineId: true, item: { select: { sku: true } } } }, taxes: { orderBy: { seq: "asc" } }, returns: { select: { quantity: true, warehouseId: true, unitCost: true, currency: true, reversedAt: true } } } },
} satisfies Prisma.CreditNoteInclude;
type Row = Prisma.CreditNoteGetPayload<{ include: typeof INCLUDE }>;

async function findInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.creditNote.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

function toView(row: Row) {
  return {
    id: row.id,
    creditNoteNumber: row.creditNoteNumber,
    status: row.status as CreditNoteStatus,
    branchId: row.branchId,
    customer: row.customer,
    invoice: { id: row.invoice.id, invoiceNumber: row.invoice.invoiceNumber },
    currency: row.currency.trim(),
    reason: row.reason,
    issueDate: row.issueDate ? isoDate(row.issueDate) : null,
    lines: row.lines.map((l) => ({
      id: l.id,
      lineNo: l.lineNo,
      invoiceLineId: l.invoiceLineId,
      invoiceLineNo: l.invoiceLine.lineNo,
      sku: l.invoiceLine.item?.sku ?? null,
      description: l.description,
      quantity: l.quantity.toString(),
      uom: l.uom,
      unitPrice: l.unitPrice.toString(),
      grossAmount: l.grossAmount.toString(),
      discountPercent: l.discountPercent.toString(),
      discountAmount: l.discountAmount.toString(),
      netAmount: l.netAmount.toString(),
      taxCode: l.taxCode,
      taxPercent: l.taxPercent.toString(),
      taxAmount: l.taxAmount.toString(),
      lineTotal: l.lineTotal.toString(),
      priceIncludesTax: l.priceIncludesTax,
      taxes: l.taxes.map(taxView),
      returnToStock: l.returnToStock,
      // What actually came back (issued credit notes only); reversed portions are shown as such.
      returned: l.returns.map((x) => ({ quantity: x.quantity.toString(), warehouseId: x.warehouseId, unitCost: x.unitCost.toString(), currency: x.currency.trim(), reversed: x.reversedAt !== null })),
    })),
    ...documentTotals(row.lines),
    total: row.lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString(),
    issuedAt: row.issuedAt,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    createdAt: row.createdAt,
  };
}
export type CreditNoteView = ReturnType<typeof toView>;

export async function getCreditNote(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "invoice:read");
  const row = await findInScope(session, id);
  if (!row) throw new NotFoundError("Credit note");
  return toView(row);
}

export async function listCreditNotes(
  session: AuthenticatedSession,
  filter: { status?: string; invoiceId?: string; customerId?: string; branchId?: string; search?: string; limit?: number; offset?: number } = {},
) {
  assertCapability(session.role, "invoice:read");
  if (filter.status && !(CREDIT_NOTE_STATUS_VALUES as readonly string[]).includes(filter.status)) throw new ValidationError("Invalid status filter");
  const uuid = z.string().uuid();
  for (const k of ["invoiceId", "customerId", "branchId"] as const) if (filter[k] && !uuid.safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const search = filter.search?.trim();
  const where: Prisma.CreditNoteWhereInput = {
    orgId: session.orgId,
    ...(filter.branchId ? { branchId: filter.branchId } : branchWhere(session)),
    ...(filter.status ? { status: filter.status as CreditNoteStatus } : {}),
    ...(filter.invoiceId ? { invoiceId: filter.invoiceId } : {}),
    ...(filter.customerId ? { customerId: filter.customerId } : {}),
    ...(search
      ? { OR: [{ creditNoteNumber: { contains: search, mode: "insensitive" } }, { customer: { name: { contains: search, mode: "insensitive" } } }, { invoice: { invoiceNumber: { contains: search, mode: "insensitive" } } }] }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.creditNote.count({ where }),
    prisma.creditNote.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map(toView) };
}

/** Credited so far (non-void credit notes, drafts included) per invoice line. */
async function creditedByLine(db: Db, invoiceId: string, excludeCreditNoteId?: string) {
  const rows = await db.creditNoteLine.groupBy({
    by: ["invoiceLineId"],
    where: { invoiceLine: { invoiceId }, creditNote: { status: { not: "void" }, ...(excludeCreditNoteId ? { id: { not: excludeCreditNoteId } } : {}) } },
    _sum: { lineTotal: true },
  });
  return new Map(rows.map((r) => [r.invoiceLineId, D(r._sum.lineTotal ?? 0)]));
}

/** Per invoice line: invoiced quantity/price/total and how much can still be credited. Feeds the credit-note form. */
export async function getCreditableLines(session: AuthenticatedSession, invoiceId: string) {
  assertCapability(session.role, "invoice:read");
  const inv = await findInvoiceInScope(session, invoiceId);
  if (!inv) throw new NotFoundError("Invoice");
  const credited = await creditedByLine(prisma, inv.id);
  const returnable = await returnableAllocations(prisma, session.orgId, inv.lines.flatMap((l) => (l.salesOrderLineId ? [l.salesOrderLineId] : [])));
  return {
    invoice: { id: inv.id, invoiceNumber: inv.invoiceNumber, status: inv.status, currency: inv.currency.trim(), customer: inv.customer },
    creditable: inv.status === "issued",
    lines: inv.lines.map((l) => {
      const c = credited.get(l.id) ?? ZERO;
      return {
        invoiceLineId: l.id,
        lineNo: l.lineNo,
        sku: l.item?.sku ?? null,
        description: l.description,
        quantity: l.quantity.toString(),
        uom: l.uom,
        unitPrice: l.unitPrice.toString(),
        discountPercent: l.discountPercent.toString(),
        taxCode: l.taxCode,
        taxPercent: l.taxPercent.toString(),
        lineTotal: l.lineTotal.toString(),
        creditedTotal: c.toString(),
        remainingCreditable: Prisma.Decimal.max(l.lineTotal.sub(c), ZERO).toString(),
        priceIncludesTax: l.priceIncludesTax,
        // How much of what was dispatched for this order line can still come back into stock.
        returnableQty: l.salesOrderLineId ? returnableQty(returnable.get(l.salesOrderLineId)).toString() : "0",
      };
    }),
  };
}

type InvoiceWithLines = NonNullable<Awaited<ReturnType<typeof findInvoiceInScope>>>;

/** Builds credit lines under the invoice row lock; must run inside the writing transaction. */
async function buildLines(tx: Prisma.TransactionClient, inv: InvoiceWithLines, requested: z.infer<typeof lineSchema>[], excludeCreditNoteId: string | undefined) {
  await tx.$queryRaw`SELECT id FROM invoice WHERE id = ${inv.id}::uuid FOR UPDATE`;
  const currency = inv.currency.trim();
  const cur = await tx.currency.findUnique({ where: { code: currency } });
  const decimals = cur?.decimals ?? 2;
  const credited = await creditedByLine(tx, inv.id, excludeCreditNoteId);
  const byId = new Map(inv.lines.map((l) => [l.id, l]));
  const wantsReturn = requested.filter((r) => r.returnToStock).map((r) => byId.get(r.invoiceLineId)?.salesOrderLineId).filter((x): x is string => Boolean(x));
  const returnable = wantsReturn.length ? await returnableAllocations(tx, inv.orgId, wantsReturn) : new Map();
  const out = requested.map((r) => {
    const il = byId.get(r.invoiceLineId);
    if (!il) throw new ValidationError("invoiceLineId does not belong to this invoice");
    const qty = D(r.quantity);
    const price = r.unitPrice === undefined ? il.unitPrice : D(r.unitPrice);
    if (qty.greaterThan(il.quantity)) throw new ValidationError(`Line ${il.lineNo}: can't credit more than the invoiced ${il.quantity.toString()} ${il.uom}`);
    if (price.greaterThan(il.unitPrice)) throw new ValidationError(`Line ${il.lineNo}: a credit can't be priced above the invoiced ${il.unitPrice.toString()}`);
    if (r.returnToStock) {
      // Goods coming back are credited at what they were invoiced at; a price correction returns nothing.
      if (!price.equals(il.unitPrice)) throw new ValidationError(`Line ${il.lineNo}: returned goods are credited at the invoiced price; use a separate line for a price correction`);
      const can = returnableQty(returnable.get(il.salesOrderLineId));
      if (qty.greaterThan(can)) throw new ConflictError(`Line ${il.lineNo}: only ${can.toString()} ${il.uom} of what was dispatched for this order line can still come back into stock`);
    }
    const a = computeTaxedLine(qty, price, il.discountPercent, il.taxes.map((t) => t.taxPercent), decimals, il.priceIncludesTax);
    const remaining = il.lineTotal.sub(credited.get(il.id) ?? ZERO);
    if (a.total.greaterThan(remaining)) {
      throw new ConflictError(`Line ${il.lineNo}: only ${Prisma.Decimal.max(remaining, ZERO).toString()} ${currency} of this line can still be credited`);
    }
    return { il, qty, price, a, returnToStock: r.returnToStock === true };
  });
  out.sort((x, y) => x.il.lineNo - y.il.lineNo);
  return out.map(({ il, qty, price, a, returnToStock }, i) => ({
    orgId: inv.orgId,
    lineNo: i + 1,
    invoiceLineId: il.id,
    description: il.description,
    quantity: qty,
    uom: il.uom,
    unitPrice: price,
    grossAmount: a.gross,
    discountPercent: il.discountPercent,
    discountAmount: a.discount,
    netAmount: a.net,
    taxCode: il.taxCode,
    taxPercent: il.taxPercent,
    taxAmount: a.tax,
    lineTotal: a.total,
    currency,
    priceIncludesTax: il.priceIncludesTax,
    returnToStock,
    taxRows: il.taxes.map((t, k) => ({ orgId: inv.orgId, seq: t.seq, taxRateId: t.taxRateId, taxCode: t.taxCode, taxPercent: t.taxPercent, taxAmount: a.taxes[k]! })),
  }));
}

async function writeCreditLines(tx: Prisma.TransactionClient, creditNoteId: string, lines: Awaited<ReturnType<typeof buildLines>>) {
  const created = await tx.creditNoteLine.createManyAndReturn({ data: lines.map((l) => ({ ...withoutTaxRows(l), creditNoteId })), select: { id: true, lineNo: true } });
  const idByNo = new Map(created.map((c) => [c.lineNo, c.id]));
  const rows = lines.flatMap((l) => l.taxRows.map((t) => ({ ...t, creditNoteLineId: idByNo.get(l.lineNo)! })));
  if (rows.length) await tx.creditNoteLineTax.createMany({ data: rows });
}

export async function createCreditNoteDraft(session: AuthenticatedSession, input: unknown): Promise<{ creditNote: CreditNoteView; replayed: boolean }> {
  assertCapability(session.role, "credit_note:create");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid credit note", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const existing = await prisma.creditNote.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
    if (!existing) return null;
    if (existing.invoiceId !== d.invoiceId) throw new ConflictError("clientRequestId was already used for a different credit note");
    return { creditNote: await getCreditNote(session, existing.id), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const inv = await findInvoiceInScope(session, d.invoiceId);
  if (!inv) throw new NotFoundError("Invoice");
  if (inv.status !== "issued") throw new ConflictError(`Only an issued invoice can be credited (this one is ${inv.status})`);

  try {
    const id = await prisma.$transaction(async (tx) => {
      const lines = await buildLines(tx, inv, d.lines, undefined);
      const cn = await tx.creditNote.create({
        data: {
          orgId: session.orgId,
          branchId: inv.branchId,
          invoiceId: inv.id,
          customerId: inv.customerId,
          status: "draft",
          currency: inv.currency.trim(),
          reason: d.reason,
          clientRequestId: d.clientRequestId,
          createdById: session.userId,
        },
      });
      await writeCreditLines(tx, cn.id, lines);
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: inv.branchId,
        actorUserId: session.userId,
        entityType: "credit_note",
        entityId: cn.id,
        action: "create",
        afterValue: { invoiceNumber: inv.invoiceNumber, lineCount: lines.length, total: lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString() },
        reason: d.reason,
      });
      return cn.id;
    });
    return { creditNote: await getCreditNote(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapReceivablesDbError(mapStockTriggerError(err));
  }
}

export async function updateCreditNoteDraft(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "credit_note:create");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid credit note update", parsed.error.issues);
  const d = parsed.data;
  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Credit note");
  if (existing.status !== "draft") throw new ConflictError(`Only a draft credit note can be edited; this one is ${existing.status}`);
  const inv = await findInvoiceInScope(session, existing.invoiceId);
  if (!inv) throw new NotFoundError("Invoice");
  try {
    await prisma.$transaction(async (tx) => {
      const cur = await tx.creditNote.findFirst({ where: { id: existing.id }, select: { status: true } });
      if (cur?.status !== "draft") throw new ConflictError("This credit note is no longer a draft");
      if (d.lines) {
        await tx.creditNoteLine.deleteMany({ where: { creditNoteId: existing.id } });
        const lines = await buildLines(tx, inv, d.lines, existing.id);
        await writeCreditLines(tx, existing.id, lines);
      }
      if (d.reason !== undefined) await tx.creditNote.update({ where: { id: existing.id }, data: { reason: d.reason } });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "credit_note",
        entityId: existing.id,
        action: "update",
        beforeValue: { lineCount: existing.lines.length, reason: existing.reason },
        afterValue: { ...(d.lines ? { lineCount: d.lines.length } : {}), ...(d.reason ? { reason: d.reason } : {}) },
      });
    });
  } catch (err) {
    throw mapReceivablesDbError(mapStockTriggerError(err));
  }
  return getCreditNote(session, existing.id);
}

export async function issueCreditNote(session: AuthenticatedSession, id: string, input: unknown = {}) {
  assertCapability(session.role, "credit_note:issue");
  const parsed = issueSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid issue request", parsed.error.issues);
  const today = todayUtc();
  const issueDate = parsed.data.issueDate !== undefined ? parseIsoDate(parsed.data.issueDate) : today;
  if (!issueDate) throw new ValidationError("issueDate must be a real date in the format YYYY-MM-DD");
  if (issueDate.getTime() > today.getTime()) throw new ValidationError("A credit note can't be issued with a future date");

  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Credit note");
  if (existing.status === "issued") return toView(existing); // idempotent
  if (existing.status !== "draft") throw new ConflictError(`A ${existing.status} credit note can't be issued`);
  const total = existing.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);

  try {
    await prisma.$transaction(async (tx) => {
      await assertApproved(tx, session, "credit_note", existing.id, total, existing.currency.trim());
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"credit_note_number:" + session.orgId}))`;
      const last = await tx.$queryRaw<{ n: number | null }[]>`
        SELECT MAX(substring(credit_note_number from '^CN-([0-9]+)$')::int) AS n FROM credit_note WHERE org_id = ${session.orgId}::uuid`;
      const creditNoteNumber = `CN-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
      const res = await tx.creditNote.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: "draft" },
        data: { status: "issued", creditNoteNumber, issueDate, issuedAt: new Date(), issuedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This credit note is no longer a draft");
      const returned = await postCreditNoteReturns(tx, session, {
        id: existing.id,
        creditNoteNumber,
        lines: existing.lines.map((l) => ({ id: l.id, lineNo: l.lineNo, quantity: l.quantity, returnToStock: l.returnToStock, salesOrderLineId: l.invoiceLine.salesOrderLineId, sku: l.invoiceLine.item?.sku ?? null })),
      });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "credit_note",
        entityId: existing.id,
        action: "transition",
        beforeValue: { status: "draft" },
        afterValue: { status: "issued", creditNoteNumber, issueDate: isoDate(issueDate), total: total.toString(), invoiceNumber: existing.invoice.invoiceNumber, stockReturnMovements: returned },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "credit_note", id: existing.id, event: "post" });
      await notifyCreator(tx, session.orgId, {
        creatorId: existing.createdById, actorId: session.userId, type: "credit_note_issued",
        title: `Credit note ${creditNoteNumber} was issued`, body: `Against ${existing.invoice.invoiceNumber} for ${existing.customer.name}.`, link: `/credit-notes/${existing.id}`,
      });
    });
  } catch (err) {
    throw mapReceivablesDbError(mapStockTriggerError(err));
  }
  return getCreditNote(session, existing.id);
}

export async function voidCreditNote(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "credit_note:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a credit note", parsed.error.issues);
  const existing = await findInScope(session, id);
  if (!existing) throw new NotFoundError("Credit note");
  if (existing.status === "void") return toView(existing); // idempotent
  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.creditNote.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: existing.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This credit note was changed by someone else -- reload and retry");
      const reversed = existing.status === "issued" ? await reverseCreditNoteReturns(tx, session, { id: existing.id, creditNoteNumber: existing.creditNoteNumber }) : 0;
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "credit_note",
        entityId: existing.id,
        action: "transition",
        beforeValue: { status: existing.status, creditNoteNumber: existing.creditNoteNumber },
        afterValue: { status: "void", stockReturnsReversed: reversed },
        reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "credit_note", id: existing.id, event: "void" });
    });
  } catch (err) {
    throw mapReceivablesDbError(mapStockTriggerError(err));
  }
  return getCreditNote(session, existing.id);
}
