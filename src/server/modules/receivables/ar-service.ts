// Accounts-receivable views: the aging report and one customer's account.
//
// Everything is CALCULATED from issued invoices, their frozen line totals and
// allocations of recorded payments -- there is no stored balance anywhere.
//
//  - Per currency, always. A customer owing USD 100 and ZAR 900 owes two
//    things; they are never added together, and no total across currencies is
//    produced (same rule as job costing).
//  - "As of" a date: an invoice counts if issued on or before it; a payment
//    reduces it only if received on or before that date AND allocated on or
//    before it. Void invoices and void payments are corrections and are
//    excluded entirely (a void is treated as never having happened).
//  - Unapplied cash (payments not yet allocated) is reported beside the
//    buckets, not silently netted into them, so the aging stays honest about
//    which invoices are unpaid; the net balance is shown separately.
//  - Dates are UTC calendar dates (the organization has no time zone setting
//    yet), the same convention every DATE column in this schema is read with.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import type { DecimalInput } from "./ar-math";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import {
  agingBucket,
  bucketsToStrings,
  daysOverdue,
  emptyBuckets,
  isoDate,
  parseIsoDate,
  sumBuckets,
  todayUtc,
  ZERO,
  type AgingBucket,
  type BucketTotals,
} from "./ar-math";

const D = (v: DecimalInput) => new Prisma.Decimal(v);

interface OpenInvoiceRow {
  id: string;
  invoice_number: string;
  customer_id: string;
  customer_name: string;
  branch_id: string;
  currency: string;
  issue_date: Date;
  due_date: Date;
  total: Prisma.Decimal;
  credited: Prisma.Decimal;
  paid: Prisma.Decimal;
  /** Credit moved onto this invoice from another one, net of credit moved off it. */
  applied_net: Prisma.Decimal;
  /** Refunds paid out of this invoice's credit balance. */
  refunded: Prisma.Decimal;
}

/**
 * total - credited - paid - (applied in - applied out) + refunded, as SQL invoice_balance():
 * positive = owed; negative = the customer is in credit on this invoice.
 */
const balanceOf = (r: OpenInvoiceRow) => r.total.sub(r.credited).sub(r.paid).sub(r.applied_net).add(r.refunded);

interface UnappliedRow {
  id: string;
  payment_number: string;
  customer_id: string;
  customer_name: string;
  branch_id: string;
  currency: string;
  received_on: Date;
  amount: Prisma.Decimal;
  /** Allocated to invoices plus refunded out of it (both use the cash up). */
  allocated: Prisma.Decimal;
}

/** Branch filter as SQL: OWNER_ADMIN sees all branches, everyone else only theirs (or one requested branch). */
function branchIdsFor(session: AuthenticatedSession, branchId?: string): string[] | null {
  if (branchId) return [branchId];
  return session.role === "OWNER_ADMIN" ? null : [...session.branchIds];
}

async function loadOpenInvoices(orgId: string, asOf: Date, branchIds: string[] | null, customerId?: string): Promise<OpenInvoiceRow[]> {
  const asOfStr = isoDate(asOf);
  const rows = await prisma.$queryRaw<OpenInvoiceRow[]>`
    SELECT i.id, i.invoice_number, i.customer_id, c.name AS customer_name, i.branch_id, i.currency,
           i.issue_date, i.due_date,
           (SELECT COALESCE(sum(l.line_total), 0) FROM invoice_line l WHERE l.invoice_id = i.id) AS total,
           (SELECT COALESCE(sum(cl.line_total), 0) FROM credit_note_line cl JOIN credit_note c ON c.id = cl.credit_note_id
             WHERE c.invoice_id = i.id AND c.status = 'issued' AND c.issue_date <= ${asOfStr}::date) AS credited,
           (SELECT COALESCE(sum(a.amount), 0)
              FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
             WHERE a.invoice_id = i.id AND p.status = 'recorded'
               AND p.received_on <= ${asOfStr}::date AND a.created_at::date <= ${asOfStr}::date) AS paid,
           (SELECT COALESCE(sum(CASE WHEN x.target_invoice_id = i.id THEN x.amount ELSE -x.amount END), 0)
              FROM credit_application x
             WHERE (x.target_invoice_id = i.id OR x.source_invoice_id = i.id) AND x.status = 'active'
               AND x.applied_on <= ${asOfStr}::date) AS applied_net,
           (SELECT COALESCE(sum(f.amount), 0) FROM customer_refund f
             WHERE f.source_invoice_id = i.id AND f.status = 'recorded' AND f.refunded_on <= ${asOfStr}::date) AS refunded
      FROM invoice i JOIN customer c ON c.id = i.customer_id
     WHERE i.org_id = ${orgId}::uuid
       AND i.status = 'issued'
       AND i.issue_date <= ${asOfStr}::date
       AND (${branchIds === null} OR i.branch_id = ANY(${branchIds ?? []}::uuid[]))
       AND (${customerId === undefined} OR i.customer_id = ${customerId ?? null}::uuid)
     ORDER BY i.due_date, i.invoice_number`;
  // Keep every invoice that is not exactly settled: owed (positive) feeds the buckets, in credit (negative) is customer credit.
  return rows
    .map((r) => ({ ...r, currency: r.currency.trim(), total: D(r.total), credited: D(r.credited), paid: D(r.paid), applied_net: D(r.applied_net), refunded: D(r.refunded) }))
    .filter((r) => !balanceOf(r).isZero());
}

async function loadUnapplied(orgId: string, asOf: Date, branchIds: string[] | null, customerId?: string): Promise<UnappliedRow[]> {
  const asOfStr = isoDate(asOf);
  const rows = await prisma.$queryRaw<UnappliedRow[]>`
    SELECT p.id, p.payment_number, p.customer_id, c.name AS customer_name, p.branch_id, p.currency, p.received_on, p.amount,
           (SELECT COALESCE(sum(a.amount), 0) FROM payment_allocation a
             WHERE a.payment_id = p.id AND a.created_at::date <= ${asOfStr}::date)
         + (SELECT COALESCE(sum(f.amount), 0) FROM customer_refund f
             WHERE f.source_payment_id = p.id AND f.status = 'recorded' AND f.refunded_on <= ${asOfStr}::date) AS allocated
      FROM customer_payment p JOIN customer c ON c.id = p.customer_id
     WHERE p.org_id = ${orgId}::uuid
       AND p.status = 'recorded'
       AND p.received_on <= ${asOfStr}::date
       AND (${branchIds === null} OR p.branch_id = ANY(${branchIds ?? []}::uuid[]))
       AND (${customerId === undefined} OR p.customer_id = ${customerId ?? null}::uuid)
     ORDER BY p.received_on, p.payment_number`;
  return rows.map((r) => ({ ...r, currency: r.currency.trim(), amount: D(r.amount), allocated: D(r.allocated) })).filter((r) => r.amount.greaterThan(r.allocated));
}

export interface ArAgingFilter {
  asOf?: string; // YYYY-MM-DD, default today
  branchId?: string;
  customerId?: string;
}

function parseFilter(session: AuthenticatedSession, filter: ArAgingFilter) {
  const asOf = filter.asOf ? parseIsoDate(filter.asOf) : todayUtc();
  if (!asOf) throw new ValidationError("asOf must be a real date in the format YYYY-MM-DD");
  const uuid = z.string().uuid();
  if (filter.branchId && !uuid.safeParse(filter.branchId).success) throw new ValidationError("Invalid branchId");
  if (filter.customerId && !uuid.safeParse(filter.customerId).success) throw new ValidationError("Invalid customerId");
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  return { asOf, branchIds: branchIdsFor(session, filter.branchId) };
}

/**
 * Outstanding receivables by customer and currency, bucketed by days past due
 * (current / 1-30 / 31-60 / 61-90 / 90+), with unapplied cash alongside.
 */
export async function getArAging(session: AuthenticatedSession, filter: ArAgingFilter = {}) {
  assertCapability(session.role, "invoice:read");
  const { asOf, branchIds } = parseFilter(session, filter);
  const [invoices, unapplied] = await Promise.all([
    loadOpenInvoices(session.orgId, asOf, branchIds, filter.customerId),
    loadUnapplied(session.orgId, asOf, branchIds, filter.customerId),
  ]);

  type Acc = { customerId: string; customerName: string; currency: string; buckets: BucketTotals; unapplied: Prisma.Decimal; invoiceCount: number; oldestDueDate: Date | null };
  const rows = new Map<string, Acc>();
  const acc = (customerId: string, customerName: string, currency: string): Acc => {
    const k = `${customerId}|${currency}`;
    let a = rows.get(k);
    if (!a) {
      a = { customerId, customerName, currency, buckets: emptyBuckets(), unapplied: ZERO, invoiceCount: 0, oldestDueDate: null };
      rows.set(k, a);
    }
    return a;
  };

  for (const inv of invoices) {
    const a = acc(inv.customer_id, inv.customer_name, inv.currency);
    const balance = balanceOf(inv);
    if (balance.lessThan(0)) {
      // Credited/paid beyond the total: money owed TO the customer, reported with unapplied cash.
      a.unapplied = a.unapplied.add(balance.neg());
      continue;
    }
    const bucket: AgingBucket = agingBucket(inv.due_date, asOf);
    a.buckets[bucket] = a.buckets[bucket].add(balance);
    a.invoiceCount += 1;
    if (!a.oldestDueDate || inv.due_date < a.oldestDueDate) a.oldestDueDate = inv.due_date;
  }
  for (const p of unapplied) {
    const a = acc(p.customer_id, p.customer_name, p.currency);
    a.unapplied = a.unapplied.add(p.amount.sub(p.allocated));
  }

  const outRows = [...rows.values()]
    .sort((x, y) => x.customerName.localeCompare(y.customerName) || x.currency.localeCompare(y.currency))
    .map((a) => {
      const outstanding = sumBuckets(a.buckets);
      return {
        customer: { id: a.customerId, name: a.customerName },
        currency: a.currency,
        buckets: bucketsToStrings(a.buckets),
        outstanding: outstanding.toString(),
        unapplied: a.unapplied.toString(),
        // Positive = the customer owes; negative = we hold more of their money than they owe.
        netBalance: outstanding.sub(a.unapplied).toString(),
        invoiceCount: a.invoiceCount,
        oldestDueDate: a.oldestDueDate ? isoDate(a.oldestDueDate) : null,
      };
    });

  // Totals per currency -- never across currencies.
  const totals = new Map<string, { buckets: BucketTotals; unapplied: Prisma.Decimal }>();
  for (const a of rows.values()) {
    const t = totals.get(a.currency) ?? { buckets: emptyBuckets(), unapplied: ZERO };
    for (const k of Object.keys(t.buckets) as AgingBucket[]) t.buckets[k] = t.buckets[k].add(a.buckets[k]);
    t.unapplied = t.unapplied.add(a.unapplied);
    totals.set(a.currency, t);
  }

  return {
    asOf: isoDate(asOf),
    rows: outRows,
    totalsByCurrency: [...totals.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([currency, t]) => {
        const outstanding = sumBuckets(t.buckets);
        return { currency, buckets: bucketsToStrings(t.buckets), outstanding: outstanding.toString(), unapplied: t.unapplied.toString(), netBalance: outstanding.sub(t.unapplied).toString() };
      }),
  };
}

/** One customer's receivables position today: open invoices and unapplied payments, per currency. */
export async function getCustomerAccount(session: AuthenticatedSession, customerId: string) {
  assertCapability(session.role, "invoice:read");
  if (!z.string().uuid().safeParse(customerId).success) throw new NotFoundError("Customer");
  const customer = await prisma.customer.findFirst({ where: { orgId: session.orgId, id: customerId }, select: { id: true, name: true } });
  if (!customer) throw new NotFoundError("Customer");
  const asOf = todayUtc();
  const branchIds = branchIdsFor(session);
  const [invoices, unapplied] = await Promise.all([
    loadOpenInvoices(session.orgId, asOf, branchIds, customerId),
    loadUnapplied(session.orgId, asOf, branchIds, customerId),
  ]);

  const currencies = [...new Set([...invoices.map((i) => i.currency), ...unapplied.map((p) => p.currency)])].sort();
  return {
    customer,
    asOf: isoDate(asOf),
    balances: currencies.map((currency) => {
      const all = invoices.filter((i) => i.currency === currency);
      const inv = all.filter((i) => balanceOf(i).greaterThan(0));
      const inCredit = all.filter((i) => balanceOf(i).lessThan(0)).reduce((t, i) => t.add(balanceOf(i).neg()), ZERO);
      const pay = unapplied.filter((p) => p.currency === currency);
      const outstanding = inv.reduce((t, i) => t.add(balanceOf(i)), ZERO);
      const unappliedTotal = pay.reduce((t, p) => t.add(p.amount.sub(p.allocated)), ZERO).add(inCredit);
      const overdue = inv.filter((i) => i.due_date.getTime() < asOf.getTime()).reduce((t, i) => t.add(balanceOf(i)), ZERO);
      return {
        currency,
        outstanding: outstanding.toString(),
        overdue: overdue.toString(),
        unapplied: unappliedTotal.toString(),
        netBalance: outstanding.sub(unappliedTotal).toString(),
        openInvoices: inv.map((i) => ({
          id: i.id,
          invoiceNumber: i.invoice_number,
          branchId: i.branch_id,
          issueDate: isoDate(i.issue_date),
          dueDate: isoDate(i.due_date),
          total: i.total.toString(),
          credited: i.credited.toString(),
          paid: i.paid.toString(),
          creditApplied: i.applied_net.toString(),
          outstanding: balanceOf(i).toString(),
          daysOverdue: daysOverdue(i.due_date, asOf),
        })),
        // Invoices the customer is in credit on: a source for applying credit or a refund.
        invoicesInCredit: all.filter((i) => balanceOf(i).lessThan(0)).map((i) => ({ id: i.id, invoiceNumber: i.invoice_number, branchId: i.branch_id, creditBalance: balanceOf(i).neg().toString() })),
        unappliedPayments: pay.map((p) => ({
          id: p.id,
          paymentNumber: p.payment_number,
          branchId: p.branch_id,
          receivedOn: isoDate(p.received_on),
          amount: p.amount.toString(),
          unallocated: p.amount.sub(p.allocated).toString(),
        })),
      };
    }),
  };
}
