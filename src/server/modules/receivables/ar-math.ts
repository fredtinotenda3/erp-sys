// Pure receivables arithmetic: rounding, payment state, overdue and aging.
// No I/O, so every rule is unit-testable and the invoice view, the customer
// account and the aging report all judge an invoice the same way.
//
// Rules:
//  - Money is Prisma.Decimal end to end; never a float.
//  - A line total is rounded to the currency's minor units (ROUND_HALF_UP) once,
//    at creation, and frozen (the DB trigger verifies the same formula).
//  - Amounts are only ever combined within one currency. Nothing here converts.
//  - Payment state is derived from allocations, never stored.
import { Prisma } from "../../../generated/prisma/client";

export type DecimalInput = Prisma.Decimal | string | number;

const D = (v: DecimalInput) => new Prisma.Decimal(v);
export const ZERO = D(0);

/** round(quantity x unitPrice) to the currency's minor units, half-up -- the frozen line total. */
export function lineTotal(quantity: DecimalInput, unitPrice: DecimalInput, currencyDecimals: number): Prisma.Decimal {
  return D(quantity).mul(D(unitPrice)).toDecimalPlaces(currencyDecimals, Prisma.Decimal.ROUND_HALF_UP);
}

export interface LineAmounts {
  gross: Prisma.Decimal;
  discount: Prisma.Decimal;
  net: Prisma.Decimal;
  tax: Prisma.Decimal;
  total: Prisma.Decimal;
}

/**
 * The frozen arithmetic of every commercial document line (invoice, credit note).
 * Identical to SQL assert_line_amounts (migration 20261210090000), which verifies it:
 *   gross = round(qty x price); discount = round(gross x discount% / 100);
 *   net = gross - discount; tax = round(net x tax% / 100); total = net + tax.
 * Prices are tax-exclusive; each step rounds half-up to the currency's minor units.
 */
export function computeLine(
  quantity: DecimalInput,
  unitPrice: DecimalInput,
  discountPercent: DecimalInput,
  taxPercent: DecimalInput,
  currencyDecimals: number,
): LineAmounts {
  const r = (v: Prisma.Decimal) => v.toDecimalPlaces(currencyDecimals, Prisma.Decimal.ROUND_HALF_UP);
  const gross = r(D(quantity).mul(D(unitPrice)));
  const discount = r(gross.mul(D(discountPercent)).div(100));
  const net = gross.sub(discount);
  const tax = r(net.mul(D(taxPercent)).div(100));
  return { gross, discount, net, tax, total: net.add(tax) };
}

export interface TaxedLineAmounts extends LineAmounts {
  /** One amount per tax, in the order given (sums to `tax`). */
  taxes: Prisma.Decimal[];
}

/**
 * Line arithmetic with any number of taxes, tax-exclusive or tax-inclusive. Identical to SQL
 * assert_line_amounts_v2 + assert_line_taxes (migration 20261211090000), which verify it:
 *   EXCLUSIVE  gross = round(q x p); discount = round(gross x d%); net = gross - discount;
 *              tax_i = round(net x t_i%); total = net + sum(tax_i)
 *   INCLUSIVE  gross = round(q x p); discount = round(gross x d%); total = gross - discount;
 *              net = round(total x 100 / (100 + sum t_i)); tax = total - net;
 *              tax_i = round(net x t_i%) except the last, which takes the remainder.
 */
export function computeTaxedLine(
  quantity: DecimalInput,
  unitPrice: DecimalInput,
  discountPercent: DecimalInput,
  taxPercents: DecimalInput[],
  currencyDecimals: number,
  inclusive: boolean,
): TaxedLineAmounts {
  const r = (v: Prisma.Decimal) => v.toDecimalPlaces(currencyDecimals, Prisma.Decimal.ROUND_HALF_UP);
  const pcts = taxPercents.map(D);
  const gross = r(D(quantity).mul(D(unitPrice)));
  const discount = r(gross.mul(D(discountPercent)).div(100));
  if (!inclusive) {
    const net = gross.sub(discount);
    const taxes = pcts.map((t) => r(net.mul(t).div(100)));
    const tax = taxes.reduce((a, b) => a.add(b), ZERO);
    return { gross, discount, net, taxes, tax, total: net.add(tax) };
  }
  const total = gross.sub(discount);
  const sumPct = pcts.reduce((a, b) => a.add(b), ZERO);
  const net = r(total.mul(100).div(sumPct.add(100)));
  const tax = total.sub(net);
  const taxes = pcts.map((t) => r(net.mul(t).div(100)));
  if (taxes.length > 0) {
    const others = taxes.slice(0, -1).reduce((a, b) => a.add(b), ZERO);
    taxes[taxes.length - 1] = tax.sub(others);
  }
  return { gross, discount, net, taxes, tax, total };
}

/** True if `amount` has no more decimal places than the currency allows (e.g. no 10.005 USD). */
export function fitsCurrency(amount: DecimalInput, currencyDecimals: number): boolean {
  const d = D(amount);
  return d.toDecimalPlaces(currencyDecimals).equals(d);
}

export type PaymentState = "unpaid" | "partially_paid" | "paid";

export function paymentState(total: Prisma.Decimal, paid: Prisma.Decimal): PaymentState {
  if (paid.lessThanOrEqualTo(0)) return total.isZero() ? "paid" : "unpaid";
  return paid.greaterThanOrEqualTo(total) ? "paid" : "partially_paid";
}

/** UTC calendar-day difference b - a (dates are DATE columns, stored as UTC midnight). */
export function daysBetween(a: Date, b: Date): number {
  const ua = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const ub = Date.UTC(b.getUTCFullYear(), b.getUTCMonth(), b.getUTCDate());
  return Math.round((ub - ua) / 86_400_000);
}

/** Days past due as of `asOf` (0 when not yet due). Only meaningful while something is outstanding. */
export function daysOverdue(dueDate: Date, asOf: Date): number {
  return Math.max(daysBetween(dueDate, asOf), 0);
}

export const AGING_BUCKETS = ["current", "d1_30", "d31_60", "d61_90", "d90_plus"] as const;
export type AgingBucket = (typeof AGING_BUCKETS)[number];

/** Standard aging by days past due date: not yet due is "current". */
export function agingBucket(dueDate: Date, asOf: Date): AgingBucket {
  const late = daysBetween(dueDate, asOf);
  if (late <= 0) return "current";
  if (late <= 30) return "d1_30";
  if (late <= 60) return "d31_60";
  if (late <= 90) return "d61_90";
  return "d90_plus";
}

export type BucketTotals = Record<AgingBucket, Prisma.Decimal>;

export function emptyBuckets(): BucketTotals {
  return { current: ZERO, d1_30: ZERO, d31_60: ZERO, d61_90: ZERO, d90_plus: ZERO };
}

export function bucketsToStrings(b: BucketTotals): Record<AgingBucket, string> {
  return {
    current: b.current.toString(),
    d1_30: b.d1_30.toString(),
    d31_60: b.d31_60.toString(),
    d61_90: b.d61_90.toString(),
    d90_plus: b.d90_plus.toString(),
  };
}

export function sumBuckets(b: BucketTotals): Prisma.Decimal {
  return AGING_BUCKETS.reduce((t, k) => t.add(b[k]), ZERO);
}

/** Parses YYYY-MM-DD to a UTC-midnight Date, or null when it isn't a real calendar date. */
export function parseIsoDate(s: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(`${s}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return d;
}

export function isoDate(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/** Today as a UTC calendar date (the same convention DATE columns are read back with). */
export function todayUtc(now: Date = new Date()): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}
