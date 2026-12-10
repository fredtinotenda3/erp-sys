// Accounts-payable views: the supplier aging report and one supplier's account. The mirror of
// receivables/ar-service.ts, with the same rules:
//
//  - Calculated from posted bills, issued debit notes and allocations of recorded payments; no stored balance.
//  - Per currency, always; nothing is added across currencies.
//  - "As of" a date: a bill counts if its invoice date is on or before it; a debit note if issued by then;
//    a payment reduces it only if paid AND allocated by then. Voids are excluded entirely.
//  - Unapplied payments (advances) and over-debited bills (the supplier owes us) are reported beside the
//    buckets, never netted into them.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import {
  agingBucket, bucketsToStrings, daysOverdue, emptyBuckets, isoDate, parseIsoDate, sumBuckets, todayUtc, ZERO,
  type AgingBucket, type BucketTotals, type DecimalInput,
} from "../receivables/ar-math";

const D = (v: DecimalInput) => new Prisma.Decimal(v);

interface OpenBillRow {
  id: string;
  bill_number: string;
  supplier_reference: string;
  supplier_id: string;
  supplier_name: string;
  branch_id: string;
  currency: string;
  invoice_date: Date;
  due_date: Date;
  total: Prisma.Decimal;
  debited: Prisma.Decimal;
  paid: Prisma.Decimal;
}
const balanceOf = (r: OpenBillRow) => r.total.sub(r.debited).sub(r.paid);

interface UnappliedRow {
  id: string;
  payment_number: string;
  supplier_id: string;
  supplier_name: string;
  branch_id: string;
  currency: string;
  paid_on: Date;
  amount: Prisma.Decimal;
  allocated: Prisma.Decimal;
}

function branchIdsFor(session: AuthenticatedSession, branchId?: string): string[] | null {
  if (branchId) return [branchId];
  return session.role === "OWNER_ADMIN" ? null : [...session.branchIds];
}

async function loadOpenBills(orgId: string, asOf: Date, branchIds: string[] | null, supplierId?: string): Promise<OpenBillRow[]> {
  const a = isoDate(asOf);
  const rows = await prisma.$queryRaw<OpenBillRow[]>`
    SELECT b.id, b.bill_number, b.supplier_reference, b.supplier_id, s.name AS supplier_name, b.branch_id, b.currency, b.invoice_date, b.due_date,
           (SELECT COALESCE(sum(l.line_total), 0) FROM supplier_invoice_line l WHERE l.supplier_invoice_id = b.id) AS total,
           (SELECT COALESCE(sum(nl.line_total), 0) FROM debit_note_line nl JOIN debit_note n ON n.id = nl.debit_note_id
             WHERE n.supplier_invoice_id = b.id AND n.status = 'issued' AND n.issue_date <= ${a}::date) AS debited,
           (SELECT COALESCE(sum(x.amount), 0) FROM supplier_payment_allocation x JOIN supplier_payment p ON p.id = x.payment_id
             WHERE x.supplier_invoice_id = b.id AND p.status = 'recorded' AND p.paid_on <= ${a}::date AND x.created_at::date <= ${a}::date) AS paid
      FROM supplier_invoice b JOIN supplier s ON s.id = b.supplier_id
     WHERE b.org_id = ${orgId}::uuid AND b.status = 'posted' AND b.invoice_date <= ${a}::date
       AND (${branchIds === null} OR b.branch_id = ANY(${branchIds ?? []}::uuid[]))
       AND (${supplierId === undefined} OR b.supplier_id = ${supplierId ?? null}::uuid)
     ORDER BY b.due_date, b.bill_number`;
  return rows
    .map((r) => ({ ...r, currency: r.currency.trim(), total: D(r.total), debited: D(r.debited), paid: D(r.paid) }))
    .filter((r) => !balanceOf(r).isZero());
}

async function loadUnapplied(orgId: string, asOf: Date, branchIds: string[] | null, supplierId?: string): Promise<UnappliedRow[]> {
  const a = isoDate(asOf);
  const rows = await prisma.$queryRaw<UnappliedRow[]>`
    SELECT p.id, p.payment_number, p.supplier_id, s.name AS supplier_name, p.branch_id, p.currency, p.paid_on, p.amount,
           (SELECT COALESCE(sum(x.amount), 0) FROM supplier_payment_allocation x WHERE x.payment_id = p.id AND x.created_at::date <= ${a}::date) AS allocated
      FROM supplier_payment p JOIN supplier s ON s.id = p.supplier_id
     WHERE p.org_id = ${orgId}::uuid AND p.status = 'recorded' AND p.paid_on <= ${a}::date
       AND (${branchIds === null} OR p.branch_id = ANY(${branchIds ?? []}::uuid[]))
       AND (${supplierId === undefined} OR p.supplier_id = ${supplierId ?? null}::uuid)
     ORDER BY p.paid_on, p.payment_number`;
  return rows.map((r) => ({ ...r, currency: r.currency.trim(), amount: D(r.amount), allocated: D(r.allocated) })).filter((r) => r.amount.greaterThan(r.allocated));
}

export interface ApAgingFilter {
  asOf?: string;
  branchId?: string;
  supplierId?: string;
}

function parseFilter(session: AuthenticatedSession, filter: ApAgingFilter) {
  const asOf = filter.asOf ? parseIsoDate(filter.asOf) : todayUtc();
  if (!asOf) throw new ValidationError("asOf must be a real date in the format YYYY-MM-DD");
  const uuid = z.string().uuid();
  if (filter.branchId && !uuid.safeParse(filter.branchId).success) throw new ValidationError("Invalid branchId");
  if (filter.supplierId && !uuid.safeParse(filter.supplierId).success) throw new ValidationError("Invalid supplierId");
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  return { asOf, branchIds: branchIdsFor(session, filter.branchId) };
}

/** What we owe, by supplier and currency, bucketed by days past due, with advances beside. */
export async function getApAging(session: AuthenticatedSession, filter: ApAgingFilter = {}) {
  assertCapability(session.role, "payable:read");
  const { asOf, branchIds } = parseFilter(session, filter);
  const [bills, unapplied] = await Promise.all([loadOpenBills(session.orgId, asOf, branchIds, filter.supplierId), loadUnapplied(session.orgId, asOf, branchIds, filter.supplierId)]);

  type Acc = { supplierId: string; supplierName: string; currency: string; buckets: BucketTotals; advances: Prisma.Decimal; billCount: number; oldestDueDate: Date | null };
  const rows = new Map<string, Acc>();
  const acc = (id: string, name: string, currency: string): Acc => {
    const k = `${id}|${currency}`;
    let a = rows.get(k);
    if (!a) rows.set(k, (a = { supplierId: id, supplierName: name, currency, buckets: emptyBuckets(), advances: ZERO, billCount: 0, oldestDueDate: null }));
    return a;
  };
  for (const b of bills) {
    const a = acc(b.supplier_id, b.supplier_name, b.currency);
    const bal = balanceOf(b);
    if (bal.lessThan(0)) {
      a.advances = a.advances.add(bal.neg()); // over-debited: the supplier owes us
      continue;
    }
    const k: AgingBucket = agingBucket(b.due_date, asOf);
    a.buckets[k] = a.buckets[k].add(bal);
    a.billCount += 1;
    if (!a.oldestDueDate || b.due_date < a.oldestDueDate) a.oldestDueDate = b.due_date;
  }
  for (const p of unapplied) {
    const a = acc(p.supplier_id, p.supplier_name, p.currency);
    a.advances = a.advances.add(p.amount.sub(p.allocated));
  }
  const out = [...rows.values()]
    .sort((x, y) => x.supplierName.localeCompare(y.supplierName) || x.currency.localeCompare(y.currency))
    .map((a) => {
      const outstanding = sumBuckets(a.buckets);
      return {
        supplier: { id: a.supplierId, name: a.supplierName },
        currency: a.currency,
        buckets: bucketsToStrings(a.buckets),
        outstanding: outstanding.toString(),
        advances: a.advances.toString(),
        // Positive = we owe the supplier; negative = the supplier holds more of our money than we owe.
        netBalance: outstanding.sub(a.advances).toString(),
        billCount: a.billCount,
        oldestDueDate: a.oldestDueDate ? isoDate(a.oldestDueDate) : null,
      };
    });
  const totals = new Map<string, { buckets: BucketTotals; advances: Prisma.Decimal }>();
  for (const a of rows.values()) {
    const t = totals.get(a.currency) ?? { buckets: emptyBuckets(), advances: ZERO };
    for (const k of Object.keys(t.buckets) as AgingBucket[]) t.buckets[k] = t.buckets[k].add(a.buckets[k]);
    t.advances = t.advances.add(a.advances);
    totals.set(a.currency, t);
  }
  return {
    asOf: isoDate(asOf),
    rows: out,
    totalsByCurrency: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => {
      const outstanding = sumBuckets(t.buckets);
      return { currency, buckets: bucketsToStrings(t.buckets), outstanding: outstanding.toString(), advances: t.advances.toString(), netBalance: outstanding.sub(t.advances).toString() };
    }),
  };
}

/** One supplier's payables position today, per currency: open bills and unallocated payments. */
export async function getSupplierAccount(session: AuthenticatedSession, supplierId: string) {
  assertCapability(session.role, "payable:read");
  if (!z.string().uuid().safeParse(supplierId).success) throw new NotFoundError("Supplier");
  const supplier = await prisma.supplier.findFirst({ where: { orgId: session.orgId, id: supplierId }, select: { id: true, name: true } });
  if (!supplier) throw new NotFoundError("Supplier");
  const asOf = todayUtc();
  const branchIds = branchIdsFor(session);
  const [bills, unapplied] = await Promise.all([loadOpenBills(session.orgId, asOf, branchIds, supplierId), loadUnapplied(session.orgId, asOf, branchIds, supplierId)]);
  const currencies = [...new Set([...bills.map((b) => b.currency), ...unapplied.map((p) => p.currency)])].sort();
  return {
    supplier,
    asOf: isoDate(asOf),
    balances: currencies.map((currency) => {
      const all = bills.filter((b) => b.currency === currency);
      const open = all.filter((b) => balanceOf(b).greaterThan(0));
      const overDebited = all.filter((b) => balanceOf(b).lessThan(0)).reduce((t, b) => t.add(balanceOf(b).neg()), ZERO);
      const pay = unapplied.filter((p) => p.currency === currency);
      const outstanding = open.reduce((t, b) => t.add(balanceOf(b)), ZERO);
      const advances = pay.reduce((t, p) => t.add(p.amount.sub(p.allocated)), ZERO).add(overDebited);
      const overdue = open.filter((b) => b.due_date.getTime() < asOf.getTime()).reduce((t, b) => t.add(balanceOf(b)), ZERO);
      return {
        currency,
        outstanding: outstanding.toString(),
        overdue: overdue.toString(),
        advances: advances.toString(),
        netBalance: outstanding.sub(advances).toString(),
        openBills: open.map((b) => ({
          id: b.id, billNumber: b.bill_number, supplierReference: b.supplier_reference, branchId: b.branch_id,
          invoiceDate: isoDate(b.invoice_date), dueDate: isoDate(b.due_date), total: b.total.toString(), debited: b.debited.toString(),
          paid: b.paid.toString(), outstanding: balanceOf(b).toString(), daysOverdue: daysOverdue(b.due_date, asOf),
        })),
        unallocatedPayments: pay.map((p) => ({ id: p.id, paymentNumber: p.payment_number, branchId: p.branch_id, paidOn: isoDate(p.paid_on), amount: p.amount.toString(), unallocated: p.amount.sub(p.allocated).toString() })),
      };
    }),
  };
}
