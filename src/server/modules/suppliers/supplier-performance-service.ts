// Supplier management (migration 20261213110000). See docs/SUPPLIER_MANAGEMENT.md.
//
//  - Reviews: dated, attributed assessments that set a supplier's qualification (approved / conditional /
//    blocked) and risk level. The latest review decides; the history is kept. A blocked supplier gets no new
//    orders and no standalone bills (enforced by the database as well).
//  - Scorecard: computed on request from the documents themselves -- nothing estimated, nothing stored.
//    Every measure says how many documents it rests on; with none it is null ("not enough data"), never 0.
//      on-time rate   receipts on or before their PO's requested delivery date / receipts against dated POs
//      acceptance     accepted quantity / received quantity
//      lead time      days from PO confirmation (audit trail) to its first receipt
//      spend          posted, non-void bills by currency (net of tax), less issued debit notes
//      prices         per item and currency: last, lowest and highest billed unit price
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc } from "../receivables/ar-math";
import { recordAudit } from "../iam/audit-service";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");

const reviewSchema = z.object({
  clientRequestId: z.string().uuid(),
  reviewDate: dateSchema.optional(),
  qualificationStatus: z.enum(["approved", "conditional", "blocked"]),
  riskLevel: z.enum(["low", "medium", "high"]).nullable().optional(),
  qualityScore: z.number().int().min(1).max(5).optional(),
  deliveryScore: z.number().int().min(1).max(5).optional(),
  serviceScore: z.number().int().min(1).max(5).optional(),
  notes: z.string().trim().min(5, "Record the reasons (at least 5 characters)").max(2000),
}).strict();

async function findSupplier(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.supplier.findFirst({ where: { orgId: session.orgId, id } });
}

export async function listSupplierReviews(session: AuthenticatedSession, supplierId: string) {
  assertCapability(session.role, "supplier:read");
  const s = await findSupplier(session, supplierId);
  if (!s) throw new NotFoundError("Supplier");
  const rows = await prisma.supplierReview.findMany({ where: { orgId: session.orgId, supplierId: s.id }, orderBy: [{ reviewDate: "desc" }, { createdAt: "desc" }] });
  const users = await prisma.user.findMany({ where: { id: { in: rows.map((r) => r.createdById).filter((x): x is string => !!x) } }, select: { id: true, fullName: true } });
  const name = new Map(users.map((u) => [u.id, u.fullName]));
  return {
    supplier: { id: s.id, name: s.name, qualificationStatus: s.qualificationStatus, riskLevel: s.riskLevel, lastReviewedAt: s.lastReviewedAt ? isoDate(s.lastReviewedAt) : null },
    reviews: rows.map((r) => ({
      id: r.id, reviewDate: isoDate(r.reviewDate), qualificationStatus: r.qualificationStatus, riskLevel: r.riskLevel, qualityScore: r.qualityScore, deliveryScore: r.deliveryScore,
      serviceScore: r.serviceScore, notes: r.notes, reviewedBy: r.createdById ? name.get(r.createdById) ?? null : null, createdAt: r.createdAt,
    })),
  };
}

/** 201 new / 200 replayed. */
export async function recordSupplierReview(session: AuthenticatedSession, supplierId: string, input: unknown) {
  assertCapability(session.role, "supplier:evaluate");
  const parsed = reviewSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid review", parsed.error.issues);
  const d = parsed.data;
  const s = await findSupplier(session, supplierId);
  if (!s) throw new NotFoundError("Supplier");
  const prior = await prisma.supplierReview.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.supplierId !== s.id) throw new ConflictError("clientRequestId was already used for a different review");
    return { result: await listSupplierReviews(session, s.id), replayed: true };
  }
  const reviewDate = d.reviewDate ? parseIsoDate(d.reviewDate)! : todayUtc();
  if (reviewDate.getTime() > todayUtc().getTime()) throw new ValidationError("A review can't be dated in the future");
  await prisma.$transaction(async (tx) => {
    const r = await tx.supplierReview.create({
      data: {
        orgId: session.orgId, supplierId: s.id, reviewDate, qualificationStatus: d.qualificationStatus, riskLevel: d.riskLevel ?? null,
        qualityScore: d.qualityScore ?? null, deliveryScore: d.deliveryScore ?? null, serviceScore: d.serviceScore ?? null, notes: d.notes,
        clientRequestId: d.clientRequestId, createdById: session.userId,
      },
    });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "supplier", entityId: s.id, action: "update", beforeValue: { qualificationStatus: s.qualificationStatus, riskLevel: s.riskLevel }, afterValue: { reviewId: r.id, qualificationStatus: d.qualificationStatus, riskLevel: d.riskLevel ?? null }, reason: d.notes });
  });
  return { result: await listSupplierReviews(session, s.id), replayed: false };
}

const rate = (num: number, den: number) => (den > 0 ? Math.round((num / den) * 10_000) / 100 : null);

/** The supplier's performance over [from, to] (default: the last 12 months to today). */
export async function getSupplierScorecard(session: AuthenticatedSession, supplierId: string, filter: { from?: string; to?: string } = {}) {
  assertCapability(session.role, "supplier:read");
  const s = await findSupplier(session, supplierId);
  if (!s) throw new NotFoundError("Supplier");
  const to = filter.to ? parseIsoDate(filter.to) : todayUtc();
  if (!to) throw new ValidationError("to must be a date (YYYY-MM-DD)");
  const from = filter.from ? parseIsoDate(filter.from) : new Date(Date.UTC(to.getUTCFullYear() - 1, to.getUTCMonth(), to.getUTCDate() + 1));
  if (!from) throw new ValidationError("from must be a date (YYYY-MM-DD)");
  if (from > to) throw new ValidationError("from can't be after to");
  const F = isoDate(from);
  const T = isoDate(to);
  const branchFilter = session.role === "OWNER_ADMIN" ? null : [...session.branchIds];

  const [orders] = await prisma.$queryRaw<{ placed: bigint; cancelled: bigint }[]>`
    SELECT count(*) FILTER (WHERE status::text NOT IN ('draft', 'cancelled')) AS placed, count(*) FILTER (WHERE status::text = 'cancelled') AS cancelled
      FROM purchase_order WHERE supplier_id = ${s.id}::uuid AND created_at::date BETWEEN ${F}::date AND ${T}::date
       AND (${branchFilter === null} OR branch_id = ANY(${branchFilter ?? []}::uuid[]))`;

  const [delivery] = await prisma.$queryRaw<{ dated: bigint; on_time: bigint; received: Prisma.Decimal | null; accepted: Prisma.Decimal | null; receipts: bigint }[]>`
    SELECT count(DISTINCT gr.id) FILTER (WHERE po.requested_delivery_date IS NOT NULL) AS dated,
           count(DISTINCT gr.id) FILTER (WHERE po.requested_delivery_date IS NOT NULL AND gr.received_at::date <= po.requested_delivery_date) AS on_time,
           sum(grl.received_qty) AS received, sum(grl.accepted_qty) AS accepted, count(DISTINCT gr.id) AS receipts
      FROM goods_receipt gr JOIN purchase_order po ON po.id = gr.po_id JOIN goods_receipt_line grl ON grl.receipt_id = gr.id
     WHERE po.supplier_id = ${s.id}::uuid AND gr.received_at::date BETWEEN ${F}::date AND ${T}::date
       AND (${branchFilter === null} OR gr.branch_id = ANY(${branchFilter ?? []}::uuid[]))`;

  // Lead time: confirmation (from the audit trail) to the first receipt, for orders confirmed in the window.
  const leads = await prisma.$queryRaw<{ days: number }[]>`
    WITH confirmed AS (
      SELECT a.entity_id AS po_id, min(a.created_at) AS at FROM audit_log a
       WHERE a.org_id = ${session.orgId}::uuid AND a.entity_type = 'purchase_order' AND a.action = 'transition' AND a.after_value->>'status' = 'confirmed'
       GROUP BY a.entity_id)
    SELECT EXTRACT(EPOCH FROM (min(gr.received_at) - c.at)) / 86400.0 AS days
      FROM confirmed c JOIN purchase_order po ON po.id = c.po_id JOIN goods_receipt gr ON gr.po_id = po.id
     WHERE po.supplier_id = ${s.id}::uuid AND c.at::date BETWEEN ${F}::date AND ${T}::date
       AND (${branchFilter === null} OR po.branch_id = ANY(${branchFilter ?? []}::uuid[]))
     GROUP BY po.id, c.at`;
  const leadDays = leads.map((l) => Math.max(Number(l.days), 0));

  const spend = await prisma.$queryRaw<{ currency: string; billed: Prisma.Decimal; bills: bigint }[]>`
    SELECT b.currency, sum(l.net_amount) AS billed, count(DISTINCT b.id) AS bills
      FROM supplier_invoice b JOIN supplier_invoice_line l ON l.supplier_invoice_id = b.id
     WHERE b.supplier_id = ${s.id}::uuid AND b.bill_number IS NOT NULL AND b.status::text <> 'void' AND NOT b.is_opening_balance
       AND b.invoice_date BETWEEN ${F}::date AND ${T}::date AND (${branchFilter === null} OR b.branch_id = ANY(${branchFilter ?? []}::uuid[]))
     GROUP BY b.currency`;
  const returns = await prisma.$queryRaw<{ currency: string; amount: Prisma.Decimal; notes: bigint }[]>`
    SELECT n.currency, sum(l.net_amount) AS amount, count(DISTINCT n.id) AS notes
      FROM debit_note n JOIN debit_note_line l ON l.debit_note_id = n.id
     WHERE n.supplier_id = ${s.id}::uuid AND n.debit_note_number IS NOT NULL AND n.status::text <> 'void'
       AND n.issue_date BETWEEN ${F}::date AND ${T}::date AND (${branchFilter === null} OR n.branch_id = ANY(${branchFilter ?? []}::uuid[]))
     GROUP BY n.currency`;
  const currencies = [...new Set([...spend.map((x) => x.currency.trim()), ...returns.map((x) => x.currency.trim())])].sort();

  const prices = await prisma.$queryRaw<{ item_id: string; sku: string; name: string; currency: string; last_price: Prisma.Decimal; last_date: Date; low: Prisma.Decimal; high: Prisma.Decimal; n: bigint }[]>`
    SELECT DISTINCT ON (l.item_id, b.currency) l.item_id, i.sku, i.name, b.currency, l.unit_price AS last_price, b.invoice_date AS last_date,
           min(l.unit_price) OVER w AS low, max(l.unit_price) OVER w AS high, count(*) OVER w AS n
      FROM supplier_invoice b JOIN supplier_invoice_line l ON l.supplier_invoice_id = b.id JOIN item i ON i.id = l.item_id
     WHERE b.supplier_id = ${s.id}::uuid AND b.bill_number IS NOT NULL AND b.status::text <> 'void' AND NOT b.is_opening_balance AND l.item_id IS NOT NULL
       AND b.invoice_date BETWEEN ${F}::date AND ${T}::date AND (${branchFilter === null} OR b.branch_id = ANY(${branchFilter ?? []}::uuid[]))
    WINDOW w AS (PARTITION BY l.item_id, b.currency)
     ORDER BY l.item_id, b.currency, b.invoice_date DESC, b.bill_number DESC
     LIMIT 50`;

  const received = delivery?.received ? D(delivery.received) : null;
  const accepted = delivery?.accepted ? D(delivery.accepted) : null;
  return {
    supplier: { id: s.id, name: s.name, status: s.status, qualificationStatus: s.qualificationStatus, riskLevel: s.riskLevel, lastReviewedAt: s.lastReviewedAt ? isoDate(s.lastReviewedAt) : null },
    from: F, to: T,
    orders: { placed: Number(orders?.placed ?? 0), cancelled: Number(orders?.cancelled ?? 0) },
    onTime: { rate: rate(Number(delivery?.on_time ?? 0), Number(delivery?.dated ?? 0)), onTime: Number(delivery?.on_time ?? 0), basis: Number(delivery?.dated ?? 0), receiptsWithoutDate: Number(delivery?.receipts ?? 0) - Number(delivery?.dated ?? 0) },
    acceptance: { rate: received && !received.isZero() ? Math.round(accepted!.div(received).toNumber() * 10_000) / 100 : null, received: received?.toString() ?? null, accepted: accepted?.toString() ?? null, receipts: Number(delivery?.receipts ?? 0) },
    leadTime: { averageDays: leadDays.length ? Math.round((leadDays.reduce((a, b) => a + b, 0) / leadDays.length) * 10) / 10 : null, shortestDays: leadDays.length ? Math.round(Math.min(...leadDays) * 10) / 10 : null, longestDays: leadDays.length ? Math.round(Math.max(...leadDays) * 10) / 10 : null, basis: leadDays.length },
    spend: currencies.map((c) => {
      const b = spend.find((x) => x.currency.trim() === c);
      const r = returns.find((x) => x.currency.trim() === c);
      const billed = b ? D(b.billed) : D(0);
      const ret = r ? D(r.amount) : D(0);
      return { currency: c, billed: billed.toString(), bills: Number(b?.bills ?? 0), debitNotes: ret.toString(), debitNoteCount: Number(r?.notes ?? 0), net: billed.sub(ret).toString() };
    }),
    prices: prices.map((p) => ({ itemId: p.item_id, sku: p.sku, name: p.name, currency: p.currency.trim(), lastPrice: D(p.last_price).toString(), lastDate: isoDate(p.last_date), lowest: D(p.low).toString(), highest: D(p.high).toString(), bills: Number(p.n) })),
  };
}
export type SupplierScorecard = Awaited<ReturnType<typeof getSupplierScorecard>>;
