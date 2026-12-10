// Supplier invoices ("bills"): what a supplier says we owe them. Core, industry-agnostic; the AP
// mirror of invoice-service.ts (migration 20261212090000_accounts_payable carries the DB side).
//
//  - SOURCES. A bill is either taken from a purchase order -- lines bill quantities ACCEPTED at goods
//    receipt and not yet billed (drafts included, so two drafts can't both claim one receipt), the
//    price is the supplier's (it may differ from the PO's; the view shows the PO price beside it) --
//    or standalone (services, freight, utilities): free description, optional item. A PO bill may
//    also carry standalone lines (freight on the same invoice).
//  - DUPLICATES. The supplier's own invoice number is required and unique per supplier among
//    non-void bills (service check + partial unique index): the classic double-payment guard.
//  - LIFECYCLE draft -> posted -> void. Posting assigns the gap-free BILL- number and needs the
//    supplier's invoice date and the due date (payment terms are never defaulted). Posted bills
//    never change; mistakes are corrected with a debit note or by voiding (no payments, no live
//    debit notes). Posting can be gated by an approval policy ("supplier_invoice").
//  - MONEY. One currency per bill (the PO's, or chosen). Tax-exclusive or tax-inclusive per bill,
//    one tax per line, the shared ar-math arithmetic, verified by the DB. A line has NO tax unless a
//    rate is chosen: the supplier's invoice states the tax; we never assume the sales default.
//  - BALANCE = total - issued debit notes - allocations of recorded payments (SQL
//    supplier_invoice_balance). Negative = the supplier owes us. Payment state is derived, never stored.
//  - SCOPE. Bills are branch-scoped. Out of scope -> "not found".
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { assertApproved } from "../approvals/approval-service";
import { notifyCreator } from "../approvals/notification-service";
import { computeTaxedLine, daysOverdue, isoDate, parseIsoDate, paymentState, todayUtc, ZERO, type DecimalInput, type PaymentState } from "../receivables/ar-math";
import { resolveTaxRate } from "../tax/tax-rate-service";
import { postLedgerForDocument } from "../ledger/posting";
import { mapPayablesDbError } from "./payables-errors";

export const BILL_STATUS_VALUES = ["draft", "posted", "void"] as const;
export type BillStatus = (typeof BILL_STATUS_VALUES)[number];

const D = (v: DecimalInput) => new Prisma.Decimal(v);
const MAX_QTY = 1_000_000_000;
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
/** POs that can have received goods to bill. */
const BILLABLE_PO_STATUSES = new Set(["confirmed", "partially_received", "received", "closed"]);

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD");
const text = (max: number) => z.string().trim().min(1).max(max);
const money4 = z.number().finite().min(0, "Can't be negative").max(1e10).refine(hasAtMost4dp, "At most 4 decimal places");

const lineSchema = z
  .object({
    purchaseOrderLineId: z.string().uuid().optional(),
    itemId: z.string().uuid().nullable().optional(),
    description: text(500).optional(),
    uom: text(20).nullable().optional(),
    quantity: z.number().finite().positive("Quantity must be greater than zero").max(MAX_QTY).refine(hasAtMost4dp, "Quantity supports at most 4 decimal places"),
    // Omitted on a PO line = the PO price. Required on a standalone line.
    unitPrice: money4.optional(),
    discountPercent: z.number().finite().min(0).max(100).refine(hasAtMost4dp, "Discount supports at most 4 decimal places").optional(),
    // One tax per line; omitted or null = no tax (never the organization's sales default).
    taxRateId: z.string().uuid().nullable().optional(),
    // General ledger: the expense/asset account this line debits; omitted = the Purchases account.
    accountId: z.string().uuid().nullable().optional(),
    // Optional cost centre / department the line's cost belongs to (migration 20261214090000).
    costCentreId: z.string().uuid().nullable().optional(),
  })
  .strict()
  .refine((l) => l.purchaseOrderLineId !== undefined || (l.description !== undefined && l.unitPrice !== undefined), "A line not taken from the purchase order needs a description and a unit price");

const linesSchema = z.array(lineSchema).min(1, "A bill needs at least one line").max(200)
  .refine((ls) => { const ids = ls.map((l) => l.purchaseOrderLineId).filter(Boolean); return new Set(ids).size === ids.length; }, "Each purchase order line may appear only once on a bill");

const createSchema = z
  .object({
    clientRequestId: z.string().uuid(),
    purchaseOrderId: z.string().uuid().optional(),
    // Required without a purchase order (taken from it otherwise).
    supplierId: z.string().uuid().optional(),
    branchId: z.string().uuid().optional(),
    currency: z.string().trim().length(3).optional(),
    supplierReference: text(100),
    invoiceDate: dateSchema.optional(),
    dueDate: dateSchema.optional(),
    pricesIncludeTax: z.boolean().optional(),
    notes: text(2000).optional(),
    lines: linesSchema,
  })
  .strict()
  .refine((d) => d.purchaseOrderId !== undefined || (d.supplierId && d.branchId && d.currency), "A bill without a purchase order needs supplierId, branchId and currency")
  .refine((d) => d.purchaseOrderId === undefined || d.lines.some((l) => l.purchaseOrderLineId), "A bill against a purchase order needs at least one line from it");

const updateSchema = z
  .object({
    supplierReference: text(100).optional(),
    invoiceDate: dateSchema.nullable().optional(),
    dueDate: dateSchema.nullable().optional(),
    notes: text(2000).nullable().optional(),
    lines: linesSchema.optional(),
  })
  .strict()
  .refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

const postSchema = z.object({ invoiceDate: dateSchema.optional(), dueDate: dateSchema.optional() }).strict();
const voidSchema = z.object({ reason: z.string().trim().min(5, "Give a reason of at least 5 characters").max(500) }).strict();

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

const INCLUDE = {
  supplier: { select: { id: true, name: true } },
  purchaseOrder: { select: { id: true, poNumber: true } },
  lines: {
    orderBy: { lineNo: "asc" },
    include: { item: { select: { sku: true } }, purchaseOrderLine: { select: { lineNo: true, unitPrice: true } }, account: { select: { id: true, code: true, name: true } } },
  },
  allocations: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    include: { payment: { select: { id: true, paymentNumber: true, paidOn: true, status: true, method: true } } },
  },
  debitNotes: {
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    select: { id: true, debitNoteNumber: true, status: true, issueDate: true, lines: { select: { lineTotal: true } } },
  },
} satisfies Prisma.SupplierInvoiceInclude;

type BillRow = Prisma.SupplierInvoiceGetPayload<{ include: typeof INCLUDE }>;

export function branchWhere(session: AuthenticatedSession) {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

export async function findBillInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.supplierInvoice.findFirst({ where: { orgId: session.orgId, id, ...branchWhere(session) }, include: INCLUDE });
}

export interface BillAmounts {
  total: Prisma.Decimal;
  /** Issued debit notes. */
  debited: Prisma.Decimal;
  /** Allocations of recorded payments. */
  paid: Prisma.Decimal;
  outstanding: Prisma.Decimal;
  /** When debit notes + payments exceed the total, the supplier owes us this much. */
  supplierOwes: Prisma.Decimal;
}

/** Same definition as SQL supplier_invoice_balance(). */
export function billAmountsOf(row: Pick<BillRow, "lines" | "allocations" | "debitNotes">): BillAmounts {
  const total = row.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);
  const debited = row.debitNotes.filter((n) => n.status === "issued").reduce((t, n) => t.add(n.lines.reduce((s, l) => s.add(l.lineTotal), ZERO)), ZERO);
  const paid = row.allocations.filter((a) => a.payment.status === "recorded").reduce((t, a) => t.add(a.amount), ZERO);
  const balance = total.sub(debited).sub(paid);
  return { total, debited, paid, outstanding: Prisma.Decimal.max(balance, ZERO), supplierOwes: Prisma.Decimal.max(balance.neg(), ZERO) };
}

function toView(session: AuthenticatedSession, row: BillRow, asOf: Date = todayUtc()) {
  const { total, debited, paid, outstanding, supplierOwes } = billAmountsOf(row);
  const isPosted = row.status === "posted";
  const state: PaymentState | null = isPosted ? paymentState(total.sub(debited), paid) : null;
  const overdue = isPosted && outstanding.greaterThan(0) && !!row.dueDate && row.dueDate.getTime() < asOf.getTime();
  const sum = (f: (l: BillRow["lines"][number]) => Prisma.Decimal) => row.lines.reduce((t, l) => t.add(f(l)), ZERO).toString();
  return {
    id: row.id,
    billNumber: row.billNumber,
    status: row.status as BillStatus,
    branchId: row.branchId,
    supplier: { id: row.supplier.id, name: row.supplier.name },
    purchaseOrder: row.purchaseOrder ? { id: row.purchaseOrder.id, poNumber: row.purchaseOrder.poNumber } : null,
    supplierReference: row.supplierReference,
    isOpeningBalance: row.isOpeningBalance,
    currency: row.currency.trim(),
    pricesIncludeTax: row.pricesIncludeTax,
    invoiceDate: row.invoiceDate ? isoDate(row.invoiceDate) : null,
    dueDate: row.dueDate ? isoDate(row.dueDate) : null,
    notes: row.notes,
    lines: row.lines.map((l) => ({
      id: l.id,
      lineNo: l.lineNo,
      purchaseOrderLineId: l.purchaseOrderLineId,
      poLineNo: l.purchaseOrderLine?.lineNo ?? null,
      // The PO's price beside the supplier's, so a price variance is visible (never "corrected").
      poUnitPrice: l.purchaseOrderLine ? l.purchaseOrderLine.unitPrice.toString() : null,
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
      account: l.account ? { id: l.account.id, code: l.account.code, name: l.account.name } : null,
      costCentreId: l.costCentreId,
    })),
    subtotal: sum((l) => l.grossAmount),
    discountTotal: sum((l) => l.discountAmount),
    netTotal: sum((l) => l.netAmount),
    taxTotal: sum((l) => l.taxAmount),
    total: total.toString(),
    debited: isPosted ? debited.toString() : null,
    paid: isPosted ? paid.toString() : null,
    outstanding: isPosted ? outstanding.toString() : null,
    supplierOwes: isPosted ? supplierOwes.toString() : null,
    paymentState: state,
    overdue,
    daysOverdue: overdue && row.dueDate ? daysOverdue(row.dueDate, asOf) : 0,
    debitNotes: row.debitNotes.map((n) => ({
      id: n.id, debitNoteNumber: n.debitNoteNumber, status: n.status, issueDate: n.issueDate ? isoDate(n.issueDate) : null,
      total: n.lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString(),
    })),
    payments: row.allocations.map((a) => ({
      allocationId: a.id, paymentId: a.payment.id, paymentNumber: a.payment.paymentNumber,
      paidOn: a.payment.paidOn ? isoDate(a.payment.paidOn) : null, method: a.payment.method,
      amount: a.amount.toString(), counts: a.payment.status === "recorded",
    })),
    canPost: hasCapability(session.role, "bill:post"),
    postedAt: row.postedAt,
    voidedAt: row.voidedAt,
    voidReason: row.voidReason,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export type BillView = ReturnType<typeof toView>;

export async function getBill(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "payable:read");
  const row = await findBillInScope(session, id);
  if (!row) throw new NotFoundError("Bill");
  return toView(session, row);
}

export interface ListBillsFilter {
  /** Validated against BILL_STATUS_VALUES. */
  status?: string;
  supplierId?: string;
  purchaseOrderId?: string;
  branchId?: string;
  currency?: string;
  open?: boolean;
  overdue?: boolean;
  search?: string;
  limit?: number;
  offset?: number;
}

async function openBillIds(orgId: string, overdueOnly: boolean, asOf: Date): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ id: string }[]>`
    SELECT b.id FROM supplier_invoice b
     WHERE b.org_id = ${orgId}::uuid AND b.status = 'posted'
       AND (${!overdueOnly} OR b.due_date < ${isoDate(asOf)}::date)
       AND supplier_invoice_balance(b.id) > 0`;
  return rows.map((r) => r.id);
}

export async function listBills(session: AuthenticatedSession, filter: ListBillsFilter = {}) {
  assertCapability(session.role, "payable:read");
  if (filter.status && !(BILL_STATUS_VALUES as readonly string[]).includes(filter.status)) throw new ValidationError("Invalid status filter");
  const uuid = z.string().uuid();
  for (const k of ["supplierId", "purchaseOrderId", "branchId"] as const) {
    if (filter[k] && !uuid.safeParse(filter[k]).success) throw new ValidationError(`Invalid ${k}`);
  }
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 25), 1), 100);
  const offset = Math.max(Math.trunc(filter.offset ?? 0), 0);
  const search = filter.search?.trim();
  const asOf = todayUtc();
  const derived = filter.open || filter.overdue ? await openBillIds(session.orgId, !!filter.overdue, asOf) : null;
  const where: Prisma.SupplierInvoiceWhereInput = {
    orgId: session.orgId,
    ...(filter.branchId ? { branchId: filter.branchId } : branchWhere(session)),
    ...(filter.status ? { status: filter.status as BillStatus } : {}),
    ...(filter.supplierId ? { supplierId: filter.supplierId } : {}),
    ...(filter.purchaseOrderId ? { purchaseOrderId: filter.purchaseOrderId } : {}),
    ...(filter.currency ? { currency: filter.currency.trim().toUpperCase() } : {}),
    ...(derived ? { id: { in: derived } } : {}),
    ...(search
      ? { OR: [
          { billNumber: { contains: search, mode: "insensitive" } },
          { supplierReference: { contains: search, mode: "insensitive" } },
          { supplier: { name: { contains: search, mode: "insensitive" } } },
          { purchaseOrder: { poNumber: { contains: search, mode: "insensitive" } } },
        ] }
      : {}),
  };
  const [total, rows] = await Promise.all([
    prisma.supplierInvoice.count({ where }),
    prisma.supplierInvoice.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit, skip: offset }),
  ]);
  return { total, limit, offset, rows: rows.map((r) => toView(session, r, asOf)) };
}

// ---------------------------------------------------------------------------
// What can be billed on a purchase order
// ---------------------------------------------------------------------------

async function findPoInScope(session: AuthenticatedSession, id: string, db: Db = prisma) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return db.purchaseOrder.findFirst({
    where: { orgId: session.orgId, id, ...branchWhere(session) },
    include: { supplier: { select: { id: true, name: true, status: true } }, lines: { orderBy: { lineNo: "asc" }, include: { item: { select: { sku: true, name: true, uom: true } } } } },
  });
}
type PoWithLines = NonNullable<Awaited<ReturnType<typeof findPoInScope>>>;

/** Accepted at goods receipt, and billed on non-void bills (drafts included), per PO line. */
async function billingPosition(db: Db, orgId: string, lineIds: string[]) {
  if (lineIds.length === 0) return { accepted: new Map<string, Prisma.Decimal>(), billed: new Map<string, Prisma.Decimal>() };
  const [a, b] = await Promise.all([
    db.goodsReceiptLine.groupBy({ by: ["poLineId"], where: { orgId, poLineId: { in: lineIds } }, _sum: { acceptedQty: true } }),
    db.supplierInvoiceLine.groupBy({
      by: ["purchaseOrderLineId"],
      where: { orgId, purchaseOrderLineId: { in: lineIds }, supplierInvoice: { status: { not: "void" } } },
      _sum: { quantity: true },
    }),
  ]);
  return {
    accepted: new Map(a.map((r) => [r.poLineId, D(r._sum.acceptedQty ?? 0)])),
    billed: new Map(b.filter((r) => r.purchaseOrderLineId).map((r) => [r.purchaseOrderLineId!, D(r._sum.quantity ?? 0)])),
  };
}

export async function getBillablePurchaseOrderLines(session: AuthenticatedSession, purchaseOrderId: string) {
  assertCapability(session.role, "payable:read");
  const po = await findPoInScope(session, purchaseOrderId);
  if (!po) throw new NotFoundError("Purchase order");
  const { accepted, billed } = await billingPosition(prisma, session.orgId, po.lines.map((l) => l.id));
  const lines = po.lines.map((l) => {
    const a = accepted.get(l.id) ?? ZERO;
    const b = billed.get(l.id) ?? ZERO;
    return {
      purchaseOrderLineId: l.id, lineNo: l.lineNo, itemId: l.itemId, sku: l.item.sku, description: l.item.name, uom: l.uom,
      orderedQty: l.quantity.toString(), acceptedQty: a.toString(), billedQty: b.toString(),
      billableQty: Prisma.Decimal.max(a.sub(b), ZERO).toString(), unitPrice: l.unitPrice.toString(),
    };
  });
  return {
    purchaseOrder: { id: po.id, poNumber: po.poNumber, status: po.status, supplier: { id: po.supplier.id, name: po.supplier.name } },
    branchId: po.branchId,
    currency: po.currency.trim(),
    billable: BILLABLE_PO_STATUSES.has(po.status) && lines.some((l) => D(l.billableQty).greaterThan(0)),
    lines,
  };
}

async function currencyDecimals(db: Db, code: string): Promise<number> {
  const c = await db.currency.findUnique({ where: { code } });
  if (!c) throw new ValidationError(`Unknown currency code "${code}"`);
  return c.decimals;
}

type LineInput = z.infer<typeof lineSchema>;

/** Resolves an optional ledger account for a bill line (must be an active expense or asset account). */
async function resolveLineAccount(db: Db, orgId: string, accountId: string | null | undefined): Promise<string | null> {
  if (!accountId) return null;
  const a = await db.ledgerAccount.findFirst({ where: { orgId, id: accountId }, select: { type: true, isActive: true, systemKey: true, code: true } });
  if (!a) throw new ValidationError("accountId does not refer to an account of this organization's chart");
  if (!a.isActive) throw new ValidationError(`Account ${a.code} is inactive`);
  if (a.systemKey === "accounts_payable" || a.systemKey === "accounts_receivable" || a.systemKey === "tax_input" || a.systemKey === "tax_output") {
    throw new ValidationError(`Account ${a.code} is a control account and can't be used on a bill line`);
  }
  if (a.type !== "expense" && a.type !== "asset") throw new ValidationError(`A bill line debits an expense or asset account; ${a.code} is ${a.type}`);
  return accountId;
}

/** Resolves an optional cost centre for a bill line (must be an active cost centre of the organization). */
async function resolveCostCentre(db: Db, orgId: string, costCentreId: string | null | undefined): Promise<string | null> {
  if (!costCentreId) return null;
  const c = await db.costCentre.findFirst({ where: { orgId, id: costCentreId }, select: { isActive: true, code: true } });
  if (!c) throw new ValidationError("costCentreId does not refer to a cost centre of this organization");
  if (!c.isActive) throw new ValidationError(`Cost centre ${c.code} is inactive`);
  return costCentreId;
}

/** Builds the lines to write; for PO lines, checks billable quantity NOW (inside the PO's billing lock). */
async function buildLines(
  tx: Prisma.TransactionClient, orgId: string, po: PoWithLines | null, requested: LineInput[], currency: string, decimals: number, inclusive: boolean,
) {
  const poLines = new Map((po?.lines ?? []).map((l) => [l.id, l]));
  const pos = po ? await billingPosition(tx, orgId, po.lines.map((l) => l.id)) : null;
  const out = [];
  for (const [i, r] of requested.entries()) {
    let itemId: string | null = r.itemId ?? null;
    let description = r.description ?? "";
    let uom = r.uom ?? null;
    let unitPrice: Prisma.Decimal;
    if (r.purchaseOrderLineId) {
      const pl = poLines.get(r.purchaseOrderLineId);
      if (!pl) throw new ValidationError("purchaseOrderLineId does not belong to this purchase order");
      if (r.itemId !== undefined && r.itemId !== pl.itemId) throw new ValidationError(`Line ${pl.lineNo}: a purchase order line bills its own item`);
      const billable = Prisma.Decimal.max((pos!.accepted.get(pl.id) ?? ZERO).sub(pos!.billed.get(pl.id) ?? ZERO), ZERO);
      if (D(r.quantity).greaterThan(billable)) {
        throw new ConflictError(`PO line ${pl.lineNo} (${pl.item.sku}): only ${billable.toString()} ${pl.uom} is billable (accepted ${(pos!.accepted.get(pl.id) ?? ZERO).toString()}, already billed ${(pos!.billed.get(pl.id) ?? ZERO).toString()})`);
      }
      itemId = pl.itemId;
      description = r.description ?? pl.item.name;
      uom = pl.uom;
      unitPrice = r.unitPrice !== undefined ? D(r.unitPrice) : pl.unitPrice;
    } else {
      if (itemId) {
        const it = await tx.item.findFirst({ where: { orgId, id: itemId }, select: { uom: true } });
        if (!it) throw new ValidationError("itemId does not refer to an item of this organization");
        uom = uom ?? it.uom;
      }
      unitPrice = D(r.unitPrice!);
    }
    const rate = await resolveTaxRate(tx, orgId, r.taxRateId ?? null);
    const amounts = computeTaxedLine(r.quantity, unitPrice, r.discountPercent ?? 0, rate ? [rate.ratePercent] : [], decimals, inclusive);
    out.push({
      orgId, lineNo: i + 1, purchaseOrderLineId: r.purchaseOrderLineId ?? null, itemId, description, quantity: D(r.quantity), uom, unitPrice,
      grossAmount: amounts.gross, discountPercent: D(r.discountPercent ?? 0), discountAmount: amounts.discount, netAmount: amounts.net,
      taxRateId: rate?.id ?? null, taxCode: rate?.code ?? null, taxPercent: rate ? rate.ratePercent : ZERO, taxAmount: amounts.tax,
      lineTotal: amounts.total, currency, priceIncludesTax: inclusive, accountId: await resolveLineAccount(tx, orgId, r.accountId), costCentreId: await resolveCostCentre(tx, orgId, r.costCentreId),
    });
  }
  return out;
}

async function lockPoForBilling(tx: Prisma.TransactionClient, purchaseOrderId: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bill_po:" + purchaseOrderId}))`;
}

/** Refuses a second live bill with the same supplier invoice number (the DB index is the backstop). */
async function assertReferenceFree(db: Db, orgId: string, supplierId: string, reference: string, exceptId?: string) {
  const clash = await db.$queryRaw<{ id: string; bill_number: string | null }[]>`
    SELECT id, bill_number FROM supplier_invoice
     WHERE org_id = ${orgId}::uuid AND supplier_id = ${supplierId}::uuid AND status <> 'void'
       AND lower(btrim(supplier_reference)) = lower(btrim(${reference}))
       AND (${exceptId ?? null}::uuid IS NULL OR id <> ${exceptId ?? null}::uuid)`;
  if (clash.length) throw new ConflictError(`This supplier already has a bill with invoice number "${reference}"${clash[0]!.bill_number ? ` (${clash[0]!.bill_number})` : " (a draft)"}`);
}

function parseDate(s: string | null | undefined, name: string): Date | null | undefined {
  if (s === undefined || s === null) return s;
  const d = parseIsoDate(s);
  if (!d) throw new ValidationError(`${name} must be a real date in the format YYYY-MM-DD`);
  return d;
}

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

export async function createBillDraft(session: AuthenticatedSession, input: unknown): Promise<{ bill: BillView; replayed: boolean }> {
  assertCapability(session.role, "bill:create");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid bill", parsed.error.issues);
  const d = parsed.data;
  const invoiceDate = parseDate(d.invoiceDate, "invoiceDate");
  const dueDate = parseDate(d.dueDate, "dueDate");

  const replay = async () => {
    const existing = await prisma.supplierInvoice.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId }, select: { id: true, supplierReference: true } });
    if (!existing) return null;
    const inScope = await findBillInScope(session, existing.id);
    if (!inScope || existing.supplierReference !== d.supplierReference) throw new ConflictError("clientRequestId was already used for a different bill");
    return { bill: toView(session, inScope), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;

  let po: PoWithLines | null = null;
  let supplierId: string;
  let branchId: string;
  let currency: string;
  if (d.purchaseOrderId) {
    po = await findPoInScope(session, d.purchaseOrderId);
    if (!po) throw new NotFoundError("Purchase order");
    if (!BILLABLE_PO_STATUSES.has(po.status)) throw new ConflictError(`A "${po.status.replace(/_/g, " ")}" purchase order has nothing received to bill`);
    if (d.supplierId && d.supplierId !== po.supplierId) throw new ValidationError("supplierId must be the purchase order's supplier");
    if (d.currency && d.currency.toUpperCase() !== po.currency.trim()) throw new ValidationError("currency must be the purchase order's currency");
    supplierId = po.supplierId;
    branchId = po.branchId;
    currency = po.currency.trim();
  } else {
    supplierId = d.supplierId!;
    branchId = d.branchId!;
    currency = d.currency!.toUpperCase();
    assertBranchAccess(session, branchId);
    const branch = await prisma.branch.findFirst({ where: { orgId: session.orgId, id: branchId }, select: { isActive: true } });
    if (!branch) throw new NotFoundError("Branch");
    const supplier = await prisma.supplier.findFirst({ where: { orgId: session.orgId, id: supplierId }, select: { status: true, qualificationStatus: true, name: true } });
    if (!supplier) throw new NotFoundError("Supplier");
    if (supplier.status !== "active") throw new ValidationError("Cannot bill from an inactive supplier");
    if (supplier.qualificationStatus === "blocked") throw new ConflictError(`${supplier.name} is blocked (supplier review): only bills against earlier purchase orders are accepted`);
  }
  const decimals = await currencyDecimals(prisma, currency);

  try {
    const id = await prisma.$transaction(async (tx) => {
      if (po) await lockPoForBilling(tx, po.id);
      await assertReferenceFree(tx, session.orgId, supplierId, d.supplierReference);
      const inclusive = d.pricesIncludeTax ?? false;
      const lines = await buildLines(tx, session.orgId, po, d.lines, currency, decimals, inclusive);
      const bill = await tx.supplierInvoice.create({
        data: {
          orgId: session.orgId, branchId, supplierId, purchaseOrderId: po?.id ?? null, supplierReference: d.supplierReference,
          status: "draft", currency, pricesIncludeTax: inclusive, invoiceDate: invoiceDate ?? null, dueDate: dueDate ?? null,
          notes: d.notes ?? null, clientRequestId: d.clientRequestId, createdById: session.userId,
        },
      });
      await tx.supplierInvoiceLine.createMany({ data: lines.map((l) => ({ ...l, supplierInvoiceId: bill.id })) });
      await recordAudit(tx, {
        orgId: session.orgId, branchId, actorUserId: session.userId, entityType: "supplier_invoice", entityId: bill.id, action: "create",
        afterValue: { supplierId, purchaseOrderId: po?.id ?? null, supplierReference: d.supplierReference, currency, lineCount: lines.length, total: lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString() },
      });
      return bill.id;
    });
    return { bill: await getBill(session, id), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
    }
    throw mapPayablesDbError(err);
  }
}

export async function updateBillDraft(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "bill:create");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid bill update", parsed.error.issues);
  const d = parsed.data;
  const existing = await findBillInScope(session, id);
  if (!existing) throw new NotFoundError("Bill");
  if (existing.status !== "draft") throw new ConflictError(`Only draft bills can be edited; this bill is ${existing.status}`);
  if (existing.isOpeningBalance) throw new ConflictError("Opening-balance bills come from data import and can't be edited");
  const po = existing.purchaseOrderId ? await findPoInScope(session, existing.purchaseOrderId) : null;
  if (d.lines && existing.purchaseOrderId && !d.lines.some((l) => l.purchaseOrderLineId)) throw new ValidationError("A bill against a purchase order needs at least one line from it");
  const decimals = await currencyDecimals(prisma, existing.currency.trim());
  const invoiceDate = parseDate(d.invoiceDate, "invoiceDate");
  const dueDate = parseDate(d.dueDate, "dueDate");

  try {
    await prisma.$transaction(async (tx) => {
      if (po) await lockPoForBilling(tx, po.id);
      const cur = await tx.supplierInvoice.findFirst({ where: { orgId: session.orgId, id: existing.id }, select: { status: true } });
      if (!cur || cur.status !== "draft") throw new ConflictError("This bill is no longer a draft");
      if (d.supplierReference !== undefined) await assertReferenceFree(tx, session.orgId, existing.supplierId, d.supplierReference, existing.id);
      let newTotal: string | undefined;
      if (d.lines) {
        await tx.supplierInvoiceLine.deleteMany({ where: { orgId: session.orgId, supplierInvoiceId: existing.id } });
        const lines = await buildLines(tx, session.orgId, po, d.lines, existing.currency.trim(), decimals, existing.pricesIncludeTax);
        await tx.supplierInvoiceLine.createMany({ data: lines.map((l) => ({ ...l, supplierInvoiceId: existing.id })) });
        newTotal = lines.reduce((t, l) => t.add(l.lineTotal), ZERO).toString();
      }
      await tx.supplierInvoice.update({
        where: { id: existing.id },
        data: {
          ...(d.supplierReference !== undefined ? { supplierReference: d.supplierReference } : {}),
          ...(invoiceDate !== undefined ? { invoiceDate } : {}),
          ...(dueDate !== undefined ? { dueDate } : {}),
          ...(d.notes !== undefined ? { notes: d.notes } : {}),
        },
      });
      await recordAudit(tx, {
        orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "supplier_invoice", entityId: existing.id, action: "update",
        beforeValue: { total: billAmountsOf(existing).total.toString(), supplierReference: existing.supplierReference },
        afterValue: { ...(newTotal !== undefined ? { total: newTotal, lineCount: d.lines!.length } : {}), ...(d.supplierReference !== undefined ? { supplierReference: d.supplierReference } : {}) },
      });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getBill(session, existing.id);
}

/** Assigns the next gap-free BILL- number (inside the posting transaction). Exported for data import. */
export async function nextBillNumber(tx: Prisma.TransactionClient, orgId: string): Promise<string> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"bill_number:" + orgId}))`;
  const last = await tx.$queryRaw<{ n: number | null }[]>`
    SELECT MAX(substring(bill_number from '^BILL-([0-9]+)$')::int) AS n FROM supplier_invoice WHERE org_id = ${orgId}::uuid`;
  return `BILL-${String((last[0]?.n ?? 0) + 1).padStart(6, "0")}`;
}

export async function postBill(session: AuthenticatedSession, id: string, input: unknown = {}) {
  assertCapability(session.role, "bill:post");
  const parsed = postSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid post request", parsed.error.issues);
  const existing = await findBillInScope(session, id);
  if (!existing) throw new NotFoundError("Bill");
  if (existing.status === "posted") return getBill(session, existing.id); // idempotent
  if (existing.status !== "draft") throw new ConflictError(`A ${existing.status} bill can't be posted`);
  if (existing.lines.length === 0) throw new ConflictError("A bill with no lines can't be posted");
  const today = todayUtc();
  const invoiceDate = parseDate(parsed.data.invoiceDate, "invoiceDate") ?? existing.invoiceDate;
  const dueDate = parseDate(parsed.data.dueDate, "dueDate") ?? existing.dueDate;
  if (!invoiceDate) throw new ValidationError("Enter the supplier's invoice date before posting");
  if (!dueDate) throw new ValidationError("Enter the due date before posting (payment terms are never assumed)");
  if (invoiceDate.getTime() > today.getTime()) throw new ValidationError("A bill can't be dated in the future");
  if (dueDate.getTime() < invoiceDate.getTime()) throw new ValidationError("The due date can't be before the invoice date");
  const { total } = billAmountsOf(existing);

  try {
    await prisma.$transaction(async (tx) => {
      await assertApproved(tx, session, "supplier_invoice", existing.id, total, existing.currency.trim());
      const billNumber = await nextBillNumber(tx, session.orgId);
      const res = await tx.supplierInvoice.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: "draft" },
        data: { status: "posted", billNumber, invoiceDate, dueDate, postedAt: new Date(), postedById: session.userId },
      });
      if (res.count !== 1) throw new ConflictError("This bill is no longer a draft");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "supplier_invoice", entityId: existing.id, action: "transition",
        beforeValue: { status: "draft" },
        afterValue: { status: "posted", billNumber, invoiceDate: isoDate(invoiceDate), dueDate: isoDate(dueDate), total: total.toString(), currency: existing.currency.trim() },
      });
      await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "supplier_invoice", id: existing.id, event: "post" });
      await notifyCreator(tx, session.orgId, {
        creatorId: existing.createdById, actorId: session.userId, type: "bill_posted",
        title: `Bill ${billNumber} from ${existing.supplier.name} was posted`, link: `/payables/bills/${existing.id}`,
      });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getBill(session, existing.id);
}

export async function voidBill(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "bill:void");
  const parsed = voidSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to void a bill", parsed.error.issues);
  const existing = await findBillInScope(session, id);
  if (!existing) throw new NotFoundError("Bill");
  if (existing.status === "void") return getBill(session, existing.id); // idempotent
  if (existing.allocations.some((a) => a.payment.status === "recorded")) throw new ConflictError("This bill has payments allocated to it; void those payments before voiding the bill");
  if (existing.debitNotes.some((n) => n.status !== "void")) throw new ConflictError("This bill has debit notes; void them before voiding the bill");

  try {
    await prisma.$transaction(async (tx) => {
      const res = await tx.supplierInvoice.updateMany({
        where: { orgId: session.orgId, id: existing.id, status: existing.status },
        data: { status: "void", voidedAt: new Date(), voidedById: session.userId, voidReason: parsed.data.reason },
      });
      if (res.count !== 1) throw new ConflictError("This bill was changed by someone else -- reload and retry");
      await recordAudit(tx, {
        orgId: session.orgId, branchId: existing.branchId, actorUserId: session.userId, entityType: "supplier_invoice", entityId: existing.id, action: "transition",
        beforeValue: { status: existing.status, billNumber: existing.billNumber }, afterValue: { status: "void" }, reason: parsed.data.reason,
      });
      if (existing.status === "posted") {
        await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "supplier_invoice", id: existing.id, event: "void" });
      }
      await notifyCreator(tx, session.orgId, {
        creatorId: existing.createdById, actorId: session.userId, type: "bill_voided",
        title: `Bill ${existing.billNumber ?? existing.supplierReference} was voided`, body: `Reason: ${parsed.data.reason}`, link: `/payables/bills/${existing.id}`,
      });
    });
  } catch (err) {
    throw mapPayablesDbError(err);
  }
  return getBill(session, existing.id);
}
