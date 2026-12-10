// Cash-flow forecast (migration 20261213130000 for planned items). See docs/CASH_FLOW.md.
//
// A weekly, per-currency projection built ONLY from what the books already know, plus items the user plans:
//   opening    the ledger balance of every cash and bank account (the system Cash and Bank accounts and every
//              ledger account carrying a bank account), in that currency, today
//   in         open customer invoices by due date (overdue ones in week 1, flagged)
//   out        open supplier bills by due date (overdue ones in week 1, flagged)
//   planned    cash_forecast_item occurrences (payroll, rent, loan repayments, tax payments...)
// Shown beside the weeks, never placed in them because their timing is unknown: invoices / bills with no due
// date, and committed-but-uninvoiced sales and purchase orders (valued before tax). Nothing is converted
// between currencies and nothing is assumed about when customers actually pay.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability } from "../../shared/authz";
import { NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const DAY = 86_400_000;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");

// ---------------------------------------------------------------------------
// Planned items
// ---------------------------------------------------------------------------

const itemSchema = z.object({
  currency: z.string().trim().toUpperCase().length(3),
  direction: z.enum(["in", "out"]),
  description: z.string().trim().min(3).max(200),
  amount: z.number().finite().positive().max(1e11).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places"),
  firstDate: dateSchema,
  recurrence: z.enum(["none", "weekly", "monthly"]).default("none"),
  endDate: dateSchema.nullable().optional(),
}).strict().refine((d) => !d.endDate || d.recurrence !== "none", "An end date is for a repeating item").refine((d) => !d.endDate || d.endDate >= d.firstDate, "The end date is before the first date");

function itemView(i: Prisma.CashForecastItemGetPayload<object>) {
  return { id: i.id, currency: i.currency.trim(), direction: i.direction, description: i.description, amount: i.amount.toString(), firstDate: isoDate(i.firstDate), recurrence: i.recurrence, endDate: i.endDate ? isoDate(i.endDate) : null, isActive: i.isActive };
}
export type CashForecastItemView = ReturnType<typeof itemView>;

export async function listForecastItems(session: AuthenticatedSession) {
  assertCapability(session.role, "cashflow:read");
  return (await prisma.cashForecastItem.findMany({ where: { orgId: session.orgId }, orderBy: [{ isActive: "desc" }, { firstDate: "asc" }] })).map(itemView);
}

export async function createForecastItem(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "cashflow:manage");
  const parsed = itemSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid planned item", parsed.error.issues);
  const d = parsed.data;
  const cur = await prisma.currency.findUnique({ where: { code: d.currency } });
  if (!cur) throw new ValidationError(`Unknown currency "${d.currency}"`);
  if (!fitsCurrency(d.amount, cur.decimals)) throw new ValidationError(`Too many decimal places for ${d.currency}`);
  const i = await prisma.$transaction(async (tx) => {
    const row = await tx.cashForecastItem.create({ data: { orgId: session.orgId, currency: d.currency, direction: d.direction, description: d.description, amount: D(d.amount), firstDate: parseIsoDate(d.firstDate)!, recurrence: d.recurrence, endDate: d.endDate ? parseIsoDate(d.endDate) : null, createdById: session.userId } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "cash_forecast_item", entityId: row.id, action: "create", afterValue: { description: d.description, amount: String(d.amount), currency: d.currency, recurrence: d.recurrence } });
    return row;
  });
  return itemView(i);
}

const updateSchema = z.object({
  description: z.string().trim().min(3).max(200).optional(),
  amount: z.number().finite().positive().max(1e11).optional(),
  firstDate: dateSchema.optional(),
  recurrence: z.enum(["none", "weekly", "monthly"]).optional(),
  endDate: dateSchema.nullable().optional(),
  isActive: z.boolean().optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

export async function updateForecastItem(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "cashflow:manage");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Planned item");
  const i = await prisma.cashForecastItem.findFirst({ where: { orgId: session.orgId, id } });
  if (!i) throw new NotFoundError("Planned item");
  const d = parsed.data;
  const recurrence = d.recurrence ?? i.recurrence;
  const firstDate = d.firstDate ?? isoDate(i.firstDate);
  const endDate = d.endDate === undefined ? (i.endDate ? isoDate(i.endDate) : null) : d.endDate;
  if (endDate && (recurrence === "none" || endDate < firstDate)) throw new ValidationError("The end date needs a repeating item and must not be before the first date");
  if (d.amount !== undefined) {
    const cur = await prisma.currency.findUnique({ where: { code: i.currency.trim() } });
    if (!fitsCurrency(d.amount, cur!.decimals)) throw new ValidationError(`Too many decimal places for ${i.currency.trim()}`);
  }
  const row = await prisma.$transaction(async (tx) => {
    const r = await tx.cashForecastItem.update({ where: { id: i.id }, data: { ...(d.description !== undefined ? { description: d.description } : {}), ...(d.amount !== undefined ? { amount: D(d.amount) } : {}), firstDate: parseIsoDate(firstDate)!, recurrence, endDate: endDate ? parseIsoDate(endDate) : null, ...(d.isActive !== undefined ? { isActive: d.isActive } : {}) } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "cash_forecast_item", entityId: i.id, action: "update", beforeValue: itemView(i), afterValue: d });
    return r;
  });
  return itemView(row);
}

/** Dates on which an item falls within [from, to]. Monthly items keep their day of month (clamped to month end). */
export function occurrences(i: { firstDate: Date; recurrence: string; endDate: Date | null }, from: Date, to: Date): Date[] {
  const out: Date[] = [];
  const last = i.endDate && i.endDate < to ? i.endDate : to;
  if (i.recurrence === "none") return i.firstDate >= from && i.firstDate <= last ? [i.firstDate] : [];
  if (i.recurrence === "weekly") {
    let t = i.firstDate.getTime();
    if (t < from.getTime()) t += Math.ceil((from.getTime() - t) / (7 * DAY)) * 7 * DAY;
    for (; t <= last.getTime(); t += 7 * DAY) out.push(new Date(t));
    return out;
  }
  const day = i.firstDate.getUTCDate();
  for (let k = 0; k < 1200; k++) {
    const y = i.firstDate.getUTCFullYear();
    const m = i.firstDate.getUTCMonth() + k;
    const dim = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const d = new Date(Date.UTC(y, m, Math.min(day, dim)));
    if (d > last) break;
    if (d >= from) out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Forecast
// ---------------------------------------------------------------------------

export async function getCashForecast(session: AuthenticatedSession, filter: { weeks?: number; currency?: string } = {}) {
  assertCapability(session.role, "cashflow:read");
  const weeks = Math.min(Math.max(Math.trunc(filter.weeks ?? 13), 1), 52);
  const today = todayUtc();
  const horizonEnd = new Date(today.getTime() + (weeks * 7 - 1) * DAY);
  const T = isoDate(today);
  const H = isoDate(horizonEnd);
  const want = filter.currency?.trim().toUpperCase() || null;

  const opening = await prisma.$queryRaw<{ currency: string; v: Prisma.Decimal }[]>`
    SELECT e.currency, COALESCE(sum(l.debit - l.credit), 0) AS v
      FROM journal_line l JOIN journal_entry e ON e.id = l.journal_entry_id JOIN ledger_account a ON a.id = l.account_id
     WHERE e.org_id = ${session.orgId}::uuid AND e.entry_date <= ${T}::date
       AND (a.system_key IN ('cash', 'bank') OR EXISTS (SELECT 1 FROM bank_account b WHERE b.ledger_account_id = a.id))
     GROUP BY e.currency`;
  const receivables = await prisma.$queryRaw<{ id: string; number: string; party: string; currency: string; due: Date | null; open: Prisma.Decimal }[]>`
    SELECT i.id, i.invoice_number AS number, c.name AS party, i.currency, i.due_date AS due, invoice_balance(i.id) AS open
      FROM invoice i JOIN customer c ON c.id = i.customer_id
     WHERE i.org_id = ${session.orgId}::uuid AND i.status::text = 'issued' AND invoice_balance(i.id) > 0`;
  const payables = await prisma.$queryRaw<{ id: string; number: string; party: string; currency: string; due: Date | null; open: Prisma.Decimal }[]>`
    SELECT b.id, b.bill_number AS number, s.name AS party, b.currency, b.due_date AS due, supplier_invoice_balance(b.id) AS open
      FROM supplier_invoice b JOIN supplier s ON s.id = b.supplier_id
     WHERE b.org_id = ${session.orgId}::uuid AND b.bill_number IS NOT NULL AND b.status::text <> 'void' AND supplier_invoice_balance(b.id) > 0`;
  const planned = await prisma.cashForecastItem.findMany({ where: { orgId: session.orgId, isActive: true } });
  // Committed, not yet invoiced / billed, valued before tax (timing unknown).
  const soCommitted = await prisma.$queryRaw<{ currency: string; v: Prisma.Decimal; orders: bigint }[]>`
    SELECT so.currency, sum(GREATEST(sl.quantity - COALESCE(inv.q, 0), 0) * sl.unit_price) AS v, count(DISTINCT so.id) FILTER (WHERE sl.quantity - COALESCE(inv.q, 0) > 0) AS orders
      FROM sales_order so JOIN sales_order_line sl ON sl.sales_order_id = so.id
      LEFT JOIN LATERAL (SELECT sum(il.quantity) AS q FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id WHERE il.sales_order_line_id = sl.id AND i.status::text <> 'void') inv ON true
     WHERE so.org_id = ${session.orgId}::uuid AND so.status::text IN ('confirmed', 'in_production', 'partially_delivered', 'delivered')
     GROUP BY so.currency HAVING sum(GREATEST(sl.quantity - COALESCE(inv.q, 0), 0) * sl.unit_price) > 0`;
  const poCommitted = await prisma.$queryRaw<{ currency: string; v: Prisma.Decimal; orders: bigint }[]>`
    SELECT po.currency, sum(GREATEST(pl.quantity - COALESCE(bl.q, 0), 0) * pl.unit_price) AS v, count(DISTINCT po.id) FILTER (WHERE pl.quantity - COALESCE(bl.q, 0) > 0) AS orders
      FROM purchase_order po JOIN purchase_order_line pl ON pl.po_id = po.id
      LEFT JOIN LATERAL (SELECT sum(l.quantity) AS q FROM supplier_invoice_line l JOIN supplier_invoice b ON b.id = l.supplier_invoice_id WHERE l.purchase_order_line_id = pl.id AND b.status::text <> 'void') bl ON true
     WHERE po.org_id = ${session.orgId}::uuid AND po.status::text IN ('confirmed', 'partially_received', 'received')
     GROUP BY po.currency HAVING sum(GREATEST(pl.quantity - COALESCE(bl.q, 0), 0) * pl.unit_price) > 0`;

  const currencies = [...new Set([
    ...opening.map((o) => o.currency.trim()), ...receivables.map((r) => r.currency.trim()), ...payables.map((p) => p.currency.trim()),
    ...planned.map((p) => p.currency.trim()), ...soCommitted.map((x) => x.currency.trim()), ...poCommitted.map((x) => x.currency.trim()),
  ])].filter((c) => !want || c === want).sort();

  const weekOf = (d: Date) => Math.max(0, Math.floor((d.getTime() - today.getTime()) / (7 * DAY)));
  return {
    asOf: T, horizonEnd: H, weeks,
    currencies: currencies.map((currency) => {
      const buckets = Array.from({ length: weeks }, (_, k) => ({
        week: k + 1, from: isoDate(new Date(today.getTime() + k * 7 * DAY)), to: isoDate(new Date(today.getTime() + (k * 7 + 6) * DAY)),
        receipts: ZERO, overdueReceipts: ZERO, payments: ZERO, overduePayments: ZERO, plannedIn: ZERO, plannedOut: ZERO,
      }));
      const undated = { receipts: ZERO, receiptCount: 0, payments: ZERO, paymentCount: 0 };
      const detail: { week: number; kind: "receipt" | "payment" | "planned_in" | "planned_out"; ref: string; party: string | null; date: string; amount: string; overdue: boolean; link: string | null }[] = [];
      for (const r of receivables.filter((x) => x.currency.trim() === currency)) {
        const open = D(r.open);
        if (!r.due) { undated.receipts = undated.receipts.add(open); undated.receiptCount++; continue; }
        if (r.due > horizonEnd) continue;
        const w = weekOf(r.due);
        const overdue = r.due < today;
        buckets[w]!.receipts = buckets[w]!.receipts.add(open);
        if (overdue) buckets[w]!.overdueReceipts = buckets[w]!.overdueReceipts.add(open);
        detail.push({ week: w + 1, kind: "receipt", ref: r.number, party: r.party, date: isoDate(r.due), amount: open.toString(), overdue, link: `/invoices/${r.id}` });
      }
      for (const p of payables.filter((x) => x.currency.trim() === currency)) {
        const open = D(p.open);
        if (!p.due) { undated.payments = undated.payments.add(open); undated.paymentCount++; continue; }
        if (p.due > horizonEnd) continue;
        const w = weekOf(p.due);
        const overdue = p.due < today;
        buckets[w]!.payments = buckets[w]!.payments.add(open);
        if (overdue) buckets[w]!.overduePayments = buckets[w]!.overduePayments.add(open);
        detail.push({ week: w + 1, kind: "payment", ref: p.number, party: p.party, date: isoDate(p.due), amount: open.toString(), overdue, link: `/payables/bills/${p.id}` });
      }
      for (const i of planned.filter((x) => x.currency.trim() === currency)) {
        for (const d of occurrences(i, today, horizonEnd)) {
          const w = weekOf(d);
          if (i.direction === "in") buckets[w]!.plannedIn = buckets[w]!.plannedIn.add(i.amount);
          else buckets[w]!.plannedOut = buckets[w]!.plannedOut.add(i.amount);
          detail.push({ week: w + 1, kind: i.direction === "in" ? "planned_in" : "planned_out", ref: i.description, party: null, date: isoDate(d), amount: i.amount.toString(), overdue: false, link: null });
        }
      }
      let running = D(opening.find((o) => o.currency.trim() === currency)?.v ?? 0);
      const openingBalance = running;
      let lowest: { week: number; balance: Prisma.Decimal } | null = null;
      const rows = buckets.map((b) => {
        const open = running;
        const net = b.receipts.add(b.plannedIn).sub(b.payments).sub(b.plannedOut);
        running = running.add(net);
        if (!lowest || running.lessThan(lowest.balance)) lowest = { week: b.week, balance: running };
        return {
          week: b.week, from: b.from, to: b.to, opening: open.toString(), receipts: b.receipts.toString(), overdueReceipts: b.overdueReceipts.toString(),
          plannedIn: b.plannedIn.toString(), payments: b.payments.toString(), overduePayments: b.overduePayments.toString(), plannedOut: b.plannedOut.toString(),
          net: net.toString(), closing: running.toString(),
        };
      });
      const so = soCommitted.find((x) => x.currency.trim() === currency);
      const po = poCommitted.find((x) => x.currency.trim() === currency);
      const low = lowest as { week: number; balance: Prisma.Decimal } | null;
      return {
        currency, openingBalance: openingBalance.toString(), closingBalance: running.toString(),
        lowest: low ? { week: low.week, balance: low.balance.toString(), negative: low.balance.lessThan(0) } : null,
        weeks: rows,
        outsideWeeks: {
          undatedReceivables: { amount: undated.receipts.toString(), count: undated.receiptCount },
          undatedPayables: { amount: undated.payments.toString(), count: undated.paymentCount },
          uninvoicedSalesOrders: { amount: so ? D(so.v).toDecimalPlaces(4).toString() : "0", orders: Number(so?.orders ?? 0) },
          unbilledPurchaseOrders: { amount: po ? D(po.v).toDecimalPlaces(4).toString() : "0", orders: Number(po?.orders ?? 0) },
        },
        detail: detail.sort((a, b) => a.date.localeCompare(b.date)),
      };
    }),
  };
}
export type CashForecast = Awaited<ReturnType<typeof getCashForecast>>;
