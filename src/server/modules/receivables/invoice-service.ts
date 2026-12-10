// Invoices: billing a customer for goods that have been SHIPPED.
//
// Core, industry-agnostic. Design (schema.prisma above the Invoice model and
// migration 20261209110000_invoicing_and_receivables carry the DB side):
//
//  - BILL WHAT WAS SHIPPED. Each invoice line references a sales-order line.
//    Billable quantity = dispatched - invoiced on non-void invoices (drafts
//    included, so two drafts can't both claim the same shipment). Checked here
//    under a per-order advisory lock, and again by the invoice_line trigger
//    with the sales_order row locked, so a race can't over-bill.
//  - LIFECYCLE draft -> issued -> void. A draft is freely editable and has no
//    number. Issuing assigns the next gap-free INV- number, the issue date and
//    the due date; from then on the invoice and its lines never change (DB
//    trigger). A mistake is corrected by voiding with a reason (and, for now,
//    re-invoicing -- credit notes are a later step). A draft is never deleted,
//    only voided, so every draft that ever existed stays auditable.
//  - MONEY. One currency per invoice: the order's. Unit price is the order
//    line's (no override). Each line may carry a discount % and a tax rate
//    (migration 20261210090000): gross, discount, net, tax and total are
//    computed once by ar-math.computeLine, rounded to the currency's minor
//    units, frozen, and verified by the DB. Prices are tax-exclusive. When a
//    line names no tax rate the org's default applies; null means "no tax".
//  - PAYMENT STATE (unpaid / partially paid / paid, overdue) is DERIVED from
//    allocations of non-void payments (payment-service.ts), never stored.
//  - SCOPE. Invoices are branch-scoped (the order's branch). Out of scope ->
//    "not found", never "forbidden", same as every other module.
import { postLedgerForDocument } from "../ledger/posting";
import { notifyCreator } from "../approvals/notification-service";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import type { DecimalInput } from "./ar-math";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { findOrderInScope } from "../sales/sales-order-service";
import { computeTaxedLine, daysOverdue, isoDate, parseIsoDate, paymentState, todayUtc, ZERO, type PaymentState } from "./ar-math";
import { resolveTaxRates } from "../tax/tax-rate-service";
import { mapReceivablesDbError } from "./receivables-errors";

export const INVOICE_STATUS_VALUES = ["draft", "issued", "void"] as const;
export type InvoiceStatus = (typeof INVOICE_STATUS_VALUES)[number];

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const MAX_QTY = 1_000_000_000;
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

/** Orders that can have shipped goods to bill. A draft or cancelled order never shipped anything. */
const BILLABLE_ORDER_STATUSES = new Set(["confirmed", "in_production", "partially_delivered", "delivered", "closed"]);

const lineInputSchema = z.object({
  salesOrderLineId: z.string().uuid(),
  quantity: z.number().finite().positive("Quantity must be greater than zero").max(MAX_QTY).refine(hasAtMost4dp, "Quantity supports at most 4 decimal places"),
  discountPercent: z.number().finite().min(0, "Discount can't be negative").max(100, "Discount can't exceed 100%").refine(hasAtMost4dp, "Discount supports at most 4 decimal places").optional(),
  // undefined = the organization's default tax rate (if any); null = no tax on this line.
  taxRateId: z.string().uuid().nullable().optional(),
  // Several taxes on one line, in order ([] or null = no tax). Wins over taxRateId.
  taxRateIds: z.array(z.string().uuid()).max(5, "At most 5 taxes per line").nullable().optional(),
}).refine((l) => l.taxRateId === undefined || l.taxRateIds === undefined, "Give taxRateId or taxRateIds, not both");

const linesSchema = z
  .array(lineInputSchema)
  .min(1, "An invoice needs at least one line")
  .max(200)
  .refine((ls) => new Set(ls.map((l) => l.salesOrderLineId)).size === ls.length, "Each order line may appear only once on an invoice");

const optionalText = (max: number) => z.string().trim().min(1).max(max);

const createSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    salesOrderId: z.string().uuid(),
    // Omitted = bill everything currently billable on the order.
    lines: linesSchema.optional(),
    customerReference: optionalText(100).optional(),
    notes: optionalText(2000).optional(),
    // Prices include tax. Omitted = the organization's default. Fixed once the draft exists.
    pricesIncludeTax: z.boolean().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    lines: linesSchema.optional(),
    customerReference: optionalText(100).nullable().optional(),
    notes: optionalText(2000).nullable().optional(),
  })
  .strict()
  .refine((d) => d.lines !== undefined || d.customerReference !== undefined || d.notes !== undefined, "No fields supplied to update");

const issueSchema = z
  .object({
    issueDate: z.string().optional(), // YYYY-MM-DD, default today (UTC)
    dueDate: z.string(), // YYYY-MM-DD, required: payment terms are a business decision, never defaulted here
  })
  .strict();

const voidSchema = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict();

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const INCLUDE = {
  customer: { select: { id: true, name: true } },
  salesOrder: { select: { id: true, orderNumber: true } },
  lines: { orderBy: { lineNo: "asc" }, include: { item: { select: { sku: true } }, taxes: { orderBy: { seq: "asc" } } } },
  allocations: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { payment: { select: { id: true, paymentNumber: true, receivedOn: true, status: true, method: true } } },
  },
  // Credit notes (migration 20261210100000): only ISSUED ones reduce what is owed.
  creditNotes: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, creditNoteNumber: true, status: true, issueDate: true, lines: { select: { lineTotal: true } } },
  },
  // Customer credit (migration 20261211110000): moved out of / into this invoice, and refunds paid out of it.
  creditAppliedOut: { where: { status: "active" }, select: { id: true, amount: true, appliedOn: true, targetInvoice: { select: { id: true, invoiceNumber: true } } } },
  creditAppliedIn: { where: { status: "active" }, select: { id: true, amount: true, appliedOn: true, sourceInvoice: { select: { id: true, invoiceNumber: true } } } },
  refunds: { where: { status: "recorded" }, select: { id: true, refundNumber: true, amount: true, refundedOn: true } },
} satisfies Prisma.InvoiceInclude;

type InvoiceRow = Prisma.InvoiceGetPayload<{ include: typeof INCLUDE }>;

export function branchWhere(session: AuthenticatedSession) {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

/** Exported for payment-service.ts: the scoped lookup, so the two modules can't drift. */
export async function findInvoiceInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.invoice.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

export interface InvoiceAmounts {
  total: Prisma.Decimal;
  /** Sum of ISSUED credit notes against this invoice. */
  credited: Prisma.Decimal;
  paid: Prisma.Decimal;
  /** Credit moved onto this invoice from another one (pays it like cash). */
  appliedIn: Prisma.Decimal;
  /** Credit moved off this invoice onto another one. */
  appliedOut: Prisma.Decimal;
  /** Refunds paid out of this invoice's credit balance. */
  refunded: Prisma.Decimal;
  /** What is still owed (never below zero). */
  outstanding: Prisma.Decimal;
  /** When credits + payments exceed the total, the customer is owed this much (never below zero). */
  creditBalance: Prisma.Decimal;
}

/** Total and amount paid (allocations from RECORDED payments only) for one invoice row. */
export function amountsOf(row: Pick<InvoiceRow, "lines" | "allocations" | "creditNotes"> & Partial<Pick<InvoiceRow, "creditAppliedIn" | "creditAppliedOut" | "refunds">>): InvoiceAmounts {
  const total = row.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);
  const credited = row.creditNotes
    .filter((c) => c.status === "issued")
    .reduce((t, c) => t.add(c.lines.reduce((s, l) => s.add(l.lineTotal), ZERO)), ZERO);
  const paid = row.allocations.filter((a) => a.payment.status === "recorded").reduce((t, a) => t.add(a.amount), ZERO);
  const sum = (xs: { amount: Prisma.Decimal }[] | undefined) => (xs ?? []).reduce((t, x) => t.add(x.amount), ZERO);
  const appliedIn = sum(row.creditAppliedIn);
  const appliedOut = sum(row.creditAppliedOut);
  const refunded = sum(row.refunds);
  // Same definition as SQL invoice_balance() (migration 20261211110000).
  const balance = total.sub(credited).sub(paid).add(appliedOut).sub(appliedIn).add(refunded);
  return { total, credited, paid, appliedIn, appliedOut, refunded, outstanding: Prisma.Decimal.max(balance, ZERO), creditBalance: Prisma.Decimal.max(balance.neg(), ZERO) };
}

function toView(session: AuthenticatedSession, row: InvoiceRow, asOf: Date = todayUtc()) {
  const { total, credited, paid, appliedIn, appliedOut, refunded, outstanding, creditBalance } = amountsOf(row);
  const isIssued = row.status === "issued";
  // Payment state is judged against what is owed after credits; credit applied in settles like cash.
  const state: PaymentState | null = isIssued ? paymentState(total.sub(credited), paid.add(appliedIn)) : null;
  const overdue = isIssued && outstanding.greaterThan(0) && !!row.dueDate && row.dueDate.getTime() < asOf.getTime();
  return {
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    status: row.status as InvoiceStatus,
    branchId: row.branchId,
    customer: { id: row.customer.id, name: row.customer.name },
    // Null for an opening-balance invoice (data import): it bills no order.
    salesOrder: row.salesOrder ? { id: row.salesOrder.id, orderNumber: row.salesOrder.orderNumber } : null,
    isOpeningBalance: row.isOpeningBalance,
    currency: row.currency.trim(),
    issueDate: row.issueDate ? isoDate(row.issueDate) : null,
    dueDate: row.dueDate ? isoDate(row.dueDate) : null,
    customerReference: row.customerReference,
    notes: row.notes,
    lines: row.lines.map((l) => ({
      id: l.id,
      lineNo: l.lineNo,
      salesOrderLineId: l.salesOrderLineId,
      itemId: l.itemId,
      sku: l.item?.sku ?? null,
      description: l.description,
      quantity: l.quantity.toString(),
      uom: l.uom,
      unitPrice: l.unitPrice.toString(),
      grossAmount: l.grossAmount.toString(),
      discountPercent: l.discountPercent.toString(),
      discountAmount: l.discountAmount.toString(),
      netAmount: l.netAmount.toString(),
      taxRateId: l.taxRateId,
      taxCode: l.taxCode,
      taxPercent: l.taxPercent.toString(),
      taxAmount: l.taxAmount.toString(),
      lineTotal: l.lineTotal.toString(),
      priceIncludesTax: l.priceIncludesTax,
      taxes: l.taxes.map(taxView),
    })),
    pricesIncludeTax: row.pricesIncludeTax,
    ...documentTotals(row.lines),
    total: total.toString(),
    // Paid / outstanding only mean something once issued: a draft owes nothing yet, a void owes nothing.
    credited: isIssued ? credited.toString() : null,
    paid: isIssued ? paid.toString() : null,
    outstanding: isIssued ? outstanding.toString() : null,
    creditBalance: isIssued ? creditBalance.toString() : null,
    creditAppliedIn: isIssued ? appliedIn.toString() : null,
    creditAppliedOut: isIssued ? appliedOut.toString() : null,
    refunded: isIssued ? refunded.toString() : null,
    creditMovements: [
      ...(row.creditAppliedIn ?? []).map((a) => ({ id: a.id, direction: "in" as const, amount: a.amount.toString(), date: isoDate(a.appliedOn), otherInvoice: a.sourceInvoice })),
      ...(row.creditAppliedOut ?? []).map((a) => ({ id: a.id, direction: "out" as const, amount: a.amount.toString(), date: isoDate(a.appliedOn), otherInvoice: a.targetInvoice })),
    ],
    refunds: (row.refunds ?? []).map((f) => ({ id: f.id, refundNumber: f.refundNumber, amount: f.amount.toString(), refundedOn: f.refundedOn ? isoDate(f.refundedOn) : null })),
    creditNotes: row.creditNotes.map((c) => ({
      id: c.id,
      creditNoteNumber: c.creditNoteNumber,
      status: c.status,
      issueDate: c.issueDate ? isoDate(c.issueDate) : null,
      total: c.lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString(),
    })),
    paymentState: state,
    overdue,
    daysOverdue: overdue && row.dueDate ? daysOverdue(row.dueDate, asOf) : 0,
    // Which receipts were applied is payment data: only shown to callers who may read payments.
    ...(hasCapability(session.role, "payment:read")
      ? {
          payments: row.allocations.map((a) => ({
            allocationId: a.id,
            paymentId: a.payment.id,
            paymentNumber: a.payment.paymentNumber,
            receivedOn: isoDate(a.payment.receivedOn),
            method: a.payment.method,
            amount: a.amount.toString(),
            // A voided payment's allocations stay on record but no longer count.
            counts: a.payment.status === "recorded",
          })),
        }
      : {}),
    issuedAt: row.issuedAt,
    issuedById: row.issuedById,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type InvoiceView = ReturnType<typeof toView>;

/**
 * Document-level sums of frozen line amounts, plus the tax summary a tax invoice
 * must show (taxable amount and tax per rate). Exported for credit notes.
 */
export function taxView(t: { taxRateId: string; taxCode: string; taxPercent: Prisma.Decimal; taxAmount: Prisma.Decimal; seq: number }) {
  return { seq: t.seq, taxRateId: t.taxRateId, taxCode: t.taxCode, taxPercent: t.taxPercent.toString(), taxAmount: t.taxAmount.toString() };
}

export function documentTotals(
  lines: {
    grossAmount: Prisma.Decimal;
    discountAmount: Prisma.Decimal;
    netAmount: Prisma.Decimal;
    taxAmount: Prisma.Decimal;
    taxes: { taxCode: string; taxPercent: Prisma.Decimal; taxAmount: Prisma.Decimal }[];
  }[],
) {
  const sum = (f: (l: (typeof lines)[number]) => Prisma.Decimal) => lines.reduce((t, l) => t.add(f(l)), ZERO).toString();
  // One row per tax charged (code + %): taxable amount = net of every line carrying it. Lines with
  // no tax form a "no tax" row. A line with two taxes counts in both rows' taxable amounts.
  const byRate = new Map<string, { taxCode: string | null; taxPercent: string; taxableAmount: Prisma.Decimal; taxAmount: Prisma.Decimal }>();
  const add = (code: string | null, pct: Prisma.Decimal, taxable: Prisma.Decimal, tax: Prisma.Decimal) => {
    const k = `${code ?? ""}|${pct.toString()}`;
    const e = byRate.get(k) ?? { taxCode: code, taxPercent: pct.toString(), taxableAmount: ZERO, taxAmount: ZERO };
    e.taxableAmount = e.taxableAmount.add(taxable);
    e.taxAmount = e.taxAmount.add(tax);
    byRate.set(k, e);
  };
  for (const l of lines) {
    if (l.taxes.length === 0) add(null, ZERO, l.netAmount, ZERO);
    for (const t of l.taxes) add(t.taxCode, t.taxPercent, l.netAmount, t.taxAmount);
  }
  return {
    subtotal: sum((l) => l.grossAmount),
    discountTotal: sum((l) => l.discountAmount),
    netTotal: sum((l) => l.netAmount),
    taxTotal: sum((l) => l.taxAmount),
    taxSummary: [...byRate.values()].map((e) => ({ taxCode: e.taxCode, taxPercent: e.taxPercent, taxableAmount: e.taxableAmount.toString(), taxAmount: e.taxAmount.toString() })),
  };
}

export async function getInvoice(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "invoice:read");
  const row = await findInvoiceInScope(session, id);
  if (!row) throw new NotFoundError("Invoice");
  return toView(session, row);
}

export interface ListInvoicesFilter {
  status?: InvoiceStatus;
  customerId?: string;
  salesOrderId?: string;
  branchId?: string;
  currency?: string;
  /** Issued and not fully paid. */
  open?: boolean;
  /** Issued, not fully paid, and past its due date. */
  overdue?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

/**
 * Ids of issued invoices with something outstanding (optionally also past due).
 * Done in SQL so the derived filter pages correctly; the same definition of
 * "paid" as amountsOf (allocations of recorded payments only).
 */
async function openInvoiceIds(orgId: string, overdueOnly: boolean, asOf: Date): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT i.id
      FROM invoice i
     WHERE i.org_id = ${orgId}::uuid
       AND i.status = 'issued'
       AND (${!overdueOnly} OR i.due_date < ${isoDate(asOf)}::date)
       AND invoice_balance(i.id) > 0`;
  return rows.map((r) => r.id);
}

export async function listInvoices(session: AuthenticatedSession, filter: ListInvoicesFilter = {}) {
  assertCapability(session.role, "invoice:read");
  if (filter.status && !(INVOICE_STATUS_VALUES as readonly string[]).includes(filter.status)) throw new ValidationError("Invalid status filter");
  const uuid = z.string().uuid();
  for (const k of ["customerId", "salesOrderId", "branchId"] as const) {
    if (filter[k] && !uuid.safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  }
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const search = filter.search?.trim();
  const asOf = todayUtc();

  const derived = filter.open || filter.overdue ? await openInvoiceIds(session.orgId, !!filter.overdue, asOf) : null;
  const where: Prisma.InvoiceWhereInput = {
    orgId: session.orgId,
    ...(filter.branchId ? { branchId: filter.branchId } : branchWhere(session)),
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.customerId ? { customerId: filter.customerId } : {}),
    ...(filter.salesOrderId ? { salesOrderId: filter.salesOrderId } : {}),
    ...(filter.currency ? { currency: filter.currency.trim().toUpperCase() } : {}),
    ...(derived ? { id: { in: derived } } : {}),
    ...(search
      ? {
          OR: [
            { invoiceNumber: { contains: search, mode: "insensitive" } },
            { customer: { name: { contains: search, mode: "insensitive" } } },
            { salesOrder: { orderNumber: { contains: search, mode: "insensitive" } } },
          ],
        }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map((r) => toView(session, r, asOf)) };
}

// ---------------------------------------------------------------------------
// What can be billed on an order
// ---------------------------------------------------------------------------

/** Dispatched and invoiced (non-void invoices, drafts included) per sales-order line. */
async function billingPosition(db: Db, orgId: string, lineIds: string[]) {
  if (lineIds.length === 0) return { dispatched: new Map<string, Prisma.Decimal>(), invoiced: new Map<string, Prisma.Decimal>() };
  const [d, i] = await Promise.all([
    db.dispatchLine.groupBy({ by: ["salesOrderLineId"], where: { orgId, salesOrderLineId: { in: lineIds } }, _sum: { quantity: true } }),
    db.invoiceLine.groupBy({
      by: ["salesOrderLineId"],
      where: { orgId, salesOrderLineId: { in: lineIds }, invoice: { status: { not: "void" } } },
      _sum: { quantity: true },
    }),
  ]);
  return {
    dispatched: new Map(d.map((r) => [r.salesOrderLineId, D(r._sum.quantity ?? 0)])),
    invoiced: new Map(i.map((r) => [r.salesOrderLineId, D(r._sum.quantity ?? 0)])),
  };
}

/**
 * Per order line: ordered, dispatched, already invoiced, and billable now.
 * Feeds the "create invoice" form and the order page.
 */
export async function getInvoiceableLines(session: AuthenticatedSession, salesOrderId: string) {
  assertCapability(session.role, "invoice:read");
  if (!z.string().uuid().safeParse(salesOrderId).success) throw new NotFoundError("Sales order");
  const order = await findOrderInScope(session, salesOrderId);
  if (!order) throw new NotFoundError("Sales order");
  const { dispatched, invoiced } = await billingPosition(prisma, session.orgId, order.lines.map((l) => l.id));
  const lines = order.lines.map((l) => {
    const dq = dispatched.get(l.id) ?? ZERO;
    const iq = invoiced.get(l.id) ?? ZERO;
    return {
      salesOrderLineId: l.id,
      lineNo: l.lineNo,
      itemId: l.itemId,
      sku: l.item.sku,
      description: l.item.name,
      uom: l.item.uom,
      orderedQty: l.quantity.toString(),
      dispatchedQty: dq.toString(),
      invoicedQty: iq.toString(),
      billableQty: Prisma.Decimal.max(dq.sub(iq), ZERO).toString(),
      unitPrice: l.unitPrice.toString(),
    };
  });
  return {
    salesOrder: { id: order.id, orderNumber: order.orderNumber, status: order.status, customer: { id: order.customer.id, name: order.customer.name } },
    currency: order.currency.trim(),
    billable: BILLABLE_ORDER_STATUSES.has(order.status) && lines.some((l) => D(l.billableQty).greaterThan(0)),
    lines,
  };
}

async function currencyDecimals(db: Db, code: string): Promise<number> {
  const c = await db.currency.findUnique({ where: { code } });
  if (!c) throw new ValidationError(`Unknown currency code "${code}"`);
  return c.decimals;
}

type OrderWithLines = NonNullable<Awaited<ReturnType<typeof findOrderInScope>>>;

/**
 * Builds the invoice lines to write, checking every requested quantity against
 * what is billable NOW. Must run inside the transaction that holds the order's
 * invoicing lock (and, for an edit, after the draft's own lines are removed).
 */
async function buildLines(
  tx: Prisma.TransactionClient,
  orgId: string,
  order: OrderWithLines,
  requested: { salesOrderLineId: string; quantity: number; discountPercent?: number; taxRateId?: string | null; taxRateIds?: string[] | null }[] | undefined,
  decimals: number,
  inclusive: boolean,
) {
  const { dispatched, invoiced } = await billingPosition(tx, orgId, order.lines.map((l) => l.id));
  const billableOf = (lineId: string) => Prisma.Decimal.max((dispatched.get(lineId) ?? ZERO).sub(invoiced.get(lineId) ?? ZERO), ZERO);
  const byId = new Map(order.lines.map((l) => [l.id, l]));

  type Wanted = { soLine: OrderWithLines["lines"][number]; quantity: Prisma.Decimal; discountPercent: number; taxRateId: string | null | undefined; taxRateIds: string[] | null | undefined };
  const wanted: Wanted[] = requested
    ? requested.map((r) => {
        const soLine = byId.get(r.salesOrderLineId);
        if (!soLine) throw new ValidationError("salesOrderLineId does not belong to this order");
        return { soLine, quantity: D(r.quantity), discountPercent: r.discountPercent ?? 0, taxRateId: r.taxRateId, taxRateIds: r.taxRateIds };
      })
    : order.lines
        .map((l): Wanted => ({ soLine: l, quantity: billableOf(l.id), discountPercent: 0, taxRateId: undefined, taxRateIds: undefined }))
        .filter((w) => w.quantity.greaterThan(0));

  if (wanted.length === 0) throw new ConflictError("Nothing on this order is billable: every dispatched quantity has already been invoiced");

  for (const w of wanted) {
    const billable = billableOf(w.soLine.id);
    if (w.quantity.greaterThan(billable)) {
      throw new ConflictError(
        `Line ${w.soLine.lineNo} (${w.soLine.item.sku}): only ${billable.toString()} ${w.soLine.item.uom} is billable ` +
          `(dispatched ${(dispatched.get(w.soLine.id) ?? ZERO).toString()}, already invoiced ${(invoiced.get(w.soLine.id) ?? ZERO).toString()})`,
      );
    }
  }

  // Invoice lines follow the order's own line order.
  wanted.sort((a, b) => a.soLine.lineNo - b.soLine.lineNo);
  const out = [];
  for (const [i, w] of wanted.entries()) {
    const rates = await resolveTaxRates(tx, orgId, w.taxRateId, w.taxRateIds);
    const amounts = computeTaxedLine(w.quantity, w.soLine.unitPrice, w.discountPercent, rates.map((x) => x.ratePercent), decimals, inclusive);
    out.push({
      orgId,
      lineNo: i + 1,
      salesOrderLineId: w.soLine.id,
      itemId: w.soLine.itemId,
      description: w.soLine.item.name,
      quantity: w.quantity,
      uom: w.soLine.item.uom,
      unitPrice: w.soLine.unitPrice,
      grossAmount: amounts.gross,
      discountPercent: D(w.discountPercent),
      discountAmount: amounts.discount,
      netAmount: amounts.net,
      // Single tax: cite it on the line too (back-compatible reads). Several: codes joined, no single id.
      taxRateId: rates.length === 1 ? rates[0]!.id : null,
      taxCode: rates.length === 0 ? null : rates.map((x) => x.code).join("+"),
      taxPercent: rates.reduce((t, x) => t.add(x.ratePercent), ZERO),
      taxAmount: amounts.tax,
      lineTotal: amounts.total,
      currency: order.currency.trim(),
      priceIncludesTax: inclusive,
      taxRows: rates.map((x, k) => ({ orgId, seq: k + 1, taxRateId: x.id, taxCode: x.code, taxPercent: x.ratePercent, taxAmount: amounts.taxes[k]! })),
    });
  }
  return out;
}

/** A built line minus its tax rows (written separately). Exported for credit-note-service. */
export function withoutTaxRows<T extends { taxRows: unknown }>(l: T): Omit<T, "taxRows"> {
  const c: Partial<T> = { ...l };
  delete c.taxRows;
  return c as Omit<T, "taxRows">;
}

/** Writes built lines and their tax rows (the deferred DB check verifies them at commit). */
async function writeLines(tx: Prisma.TransactionClient, invoiceId: string, lines: Awaited<ReturnType<typeof buildLines>>) {
  const created = await tx.invoiceLine.createManyAndReturn({ data: lines.map((l) => ({ ...withoutTaxRows(l), invoiceId })), select: { id: true, lineNo: true } });
  const idByNo = new Map(created.map((c) => [c.lineNo, c.id]));
  const rows = lines.flatMap((l) => l.taxRows.map((t) => ({ ...t, invoiceLineId: idByNo.get(l.lineNo)! })));
  if (rows.length) await tx.invoiceLineTax.createMany({ data: rows });
}

async function lockOrderForInvoicing(tx: Prisma.TransactionClient, orgId: string, salesOrderId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"invoice_billing:" + orgId + ":" + salesOrderId}))`;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

/** 201 for a new draft, 200 + replayed for a retry of the same clientRequestId. */
export async function createInvoiceDraft(session: AuthenticatedSession, input: unknown): Promise<{ invoice: InvoiceView; replayed: boolean }> {
  assertCapability(session.role, "invoice:create");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid invoice", parsed.error.issues);
  const d = parsed.data;

  const replay = async () => {
    const existing = await prisma.invoice.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, include: INCLUDE });
    if (!existing) return null;
    if (existing.salesOrderId !== d.salesOrderId) throw new ConflictError("clientRequestId was already used for a different invoice");
    const inScope = await findInvoiceInScope(session, existing.id);
    if (!inScope) throw new ConflictError("clientRequestId was already used for a different invoice");
    return { invoice: toView(session, inScope), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  const order = await findOrderInScope(session, d.salesOrderId);
  if (!order) throw new NotFoundError("Sales order");
  if (!BILLABLE_ORDER_STATUSES.has(order.status)) {
    throw new ConflictError(`A "${order.status.replace(/_/g, " ")}" order has nothing shipped to invoice`);
  }
  const currency = order.currency.trim();
  const decimals = await currencyDecimals(prisma, currency);

  try {
    const id = await prisma.$transaction(async (tx) => {
      await lockOrderForInvoicing(tx, session.orgId, order.id);
      const inclusive = d.pricesIncludeTax ?? (await tx.organization.findUnique({ where: { id: session.orgId }, select: { pricesIncludeTaxDefault: true } }))?.pricesIncludeTaxDefault ?? false;
      const lines = await buildLines(tx, session.orgId, order, d.lines, decimals, inclusive);
      const invoice = await tx.invoice.create({
        data: {
          orgId: session.orgId,
          branchId: order.branchId,
          customerId: order.customerId,
          salesOrderId: order.id,
          status: "draft",
          currency,
          pricesIncludeTax: inclusive,
          customerReference: d.customerReference ?? null,
          notes: d.notes ?? null,
          clientRequestId: d.clientRequestId,
          createdById: session.userId,
        },
      });
      await writeLines(tx, invoice.id, lines);
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: order.branchId,
        actorUserId: session.userId,
        entityType: "invoice",
        entityId: invoice.id,
        action: "create",
        afterValue: {
          salesOrderId: order.id,
          orderNumber: order.orderNumber,
          currency,
          lineCount: lines.length,
          total: lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString(),
        },
      });
      return invoice.id;
    });
    return { invoice: await getInvoice(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapReceivablesDbError(err);
  }
}

export async function updateInvoiceDraft(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "invoice:create");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid invoice update", parsed.error.issues);
  const d = parsed.data;

  const existing = await findInvoiceInScope(session, id);
  if (!existing) throw new NotFoundError("Invoice");
  if (existing.status !== "draft") throw new ConflictError(`Only draft invoices can be edited; this invoice is ${existing.status}`);
  if (!existing.salesOrderId) throw new ConflictError("Opening-balance invoices come from data import and can't be edited");
  const order = await findOrderInScope(session, existing.salesOrderId);
  if (!order) throw new NotFoundError("Sales order");
  const decimals = await currencyDecimals(prisma, existing.currency.trim());

  try {
    await prisma.$transaction(async (tx) => {
      await lockOrderForInvoicing(tx, session.orgId, order.id);
      const cur = await tx.invoice.findFirst({ where: { orgId: session.orgId, id: existing.id }, select: { status: true } });
      if (!cur || cur.status !== "draft") throw new ConflictError("This invoice is no longer a draft");
      let newTotal: string | undefined;
      if (d.lines) {
        // Remove this draft's own lines first so its own claim doesn't count against itself.
        await tx.invoiceLine.deleteMany({ where: { orgId: session.orgId, invoiceId: existing.id } });
        const lines = await buildLines(tx, session.orgId, order, d.lines, decimals, existing.pricesIncludeTax);
        await writeLines(tx, existing.id, lines);
        newTotal = lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString();
      }
      await tx.invoice.update({
        where: { id: existing.id },
        data: {
          ...(d.customerReference !== undefined ? { customerReference: d.customerReference } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "invoice",
        entityId: existing.id,
        action: "update",
        beforeValue: { lineCount: existing.lines.length, total: amountsOf(existing).total.toString(), customerReference: existing.customerReference },
        afterValue: {
          ...(newTotal !== undefined ? { lineCount: d.lines!.length, total: newTotal } : {}),
          ...(d.customerReference !== undefined ? { customerReference: d.customerReference } : {}),
          ...(d.notes !== undefined ? { notesChanged: true } : {}),
        },
      });
    });
  } catch (err) {
    throw mapReceivablesDbError(err);
  }
  return getInvoice(session, existing.id);
}

/** Gap-free INV- numbering per organisation (lock held to the end of the transaction). Exported for data import. */
export async function nextInvoiceNumber(tx: Prisma.TransactionClient, orgId: string): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"invoice_number:" + orgId}))`;
  const last = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int) AS n FROM invoice WHERE org_id = ${orgId}::uuid`;
  return `INV-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
}

export async function issueInvoice(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "invoice:issue");
  const parsed = issueSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid issue request", parsed.error.issues);
  const today = todayUtc();
  const issueDate = parsed.data.issueDate !== undefined ? parseIsoDate(parsed.data.issueDate) : today;
  if (!issueDate) throw new ValidationError("issueDate must be a real date in the format YYYY-MM-DD");
  const dueDate = parseIsoDate(parsed.data.dueDate);
  if (!dueDate) throw new ValidationError("dueDate must be a real date in the format YYYY-MM-DD");
  if (issueDate.getTime() > today.getTime()) throw new ValidationError("An invoice can't be issued with a future date");
  if (dueDate.getTime() < issueDate.getTime()) throw new ValidationError("The due date can't be before the issue date");

  const existing = await findInvoiceInScope(session, id);
  if (!existing) throw new NotFoundError("Invoice");
  if (existing.status === "issued") return getInvoice(session, existing.id); // idempotent
  if (existing.status !== "draft") throw new ConflictError(`A ${existing.status} invoice can't be issued`);
  if (existing.lines.length === 0) throw new ConflictError("An invoice with no lines can't be issued");

  try {
    await prisma.$transaction(async (tx) => {
      // Gap-free numbering per organisation: highest issued number + 1, under a lock held to the
      // end of this transaction (same pattern as SO-/PO-/JOB- numbering). Drafts never consume one.
      const invoiceNumber = await nextInvoiceNumber(tx, session.orgId);
      const res = await tx.invoice.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: "draft" },
        data: { status: "issued", invoiceNumber, issueDate, dueDate, issuedAt: new Date(), issuedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This invoice is no longer a draft");
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "invoice",
        entityId: existing.id,
        action: "transition",
        beforeValue: { status: "draft" },
        afterValue: { status: "issued", invoiceNumber, issueDate: isoDate(issueDate), dueDate: isoDate(dueDate), total: amountsOf(existing).total.toString() },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "invoice", id: existing.id, event: "post" });
    });
  } catch (err) {
    throw mapReceivablesDbError(err);
  }
  return getInvoice(session, existing.id);
}

export async function voidInvoice(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "invoice:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void an invoice", parsed.error.issues);

  const existing = await findInvoiceInScope(session, id);
  if (!existing) throw new NotFoundError("Invoice");
  if (existing.status === "void") return getInvoice(session, existing.id); // idempotent
  if (existing.allocations.some((a) => a.payment.status === "recorded")) {
    throw new ConflictError("This invoice has payments allocated to it; void those payments before voiding the invoice");
  }
  if (existing.creditNotes.some((c) => c.status !== "void")) {
    throw new ConflictError("This invoice has credit notes; void them before voiding the invoice");
  }
  if (existing.creditAppliedIn.length || existing.creditAppliedOut.length || existing.refunds.length) {
    throw new ConflictError("This invoice has credit applied to or from it, or refunds paid out of it; reverse those before voiding the invoice");
  }

  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.invoice.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: existing.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This invoice was changed by someone else -- reload and retry");
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: existing.branchId,
        actorUserId: session.userId,
        entityType: "invoice",
        entityId: existing.id,
        action: "transition",
        beforeValue: { status: existing.status, invoiceNumber: existing.invoiceNumber },
        afterValue: { status: "void" },
        reason: parsed.data.reason,
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "invoice", id: existing.id, event: "void" });
      await notifyCreator(tx, session.orgId, {
        creatorId: existing.createdById, actorId: session.userId, type: "invoice_voided",
        title: `Invoice ${existing.invoiceNumber ?? "(draft)"} was voided`, body: `Reason: ${parsed.data.reason}`, link: `/invoices/${existing.id}`,
      });
    });
  } catch (err) {
    throw mapReceivablesDbError(err);
  }
  return getInvoice(session, existing.id);
}

/** Invoices raised against one order (for the order page). */
export async function listInvoicesForOrder(session: AuthenticatedSession, salesOrderId: string) {
  return listInvoices(session, { salesOrderId, limit: 100 });
}
