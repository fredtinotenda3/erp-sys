// Profitability on INVOICED revenue (core, industry-agnostic) -- beside the quote-based job
// profitability report, not instead of it.
//
//  Revenue  = net amount (excluding tax) of ISSUED invoices issued in the period
//             - net amount of ISSUED credit notes issued in the period (price corrections and returns).
//             Void documents never count. Per sales-order line, in the invoice's currency.
//  Cost     = what the goods cost when they left stock: the unit cost the ledger stamped on the
//             sale_delivery movements of that order line's dispatches (dispatch allocation -> FG batch
//             movement -> stock movement). The invoiced quantity is costed at the line's average
//             dispatched unit cost (invoices bill only dispatched quantity, so those are the goods billed);
//             goods returned on a credit note in the period come off at their own recorded return cost.
//  Margin   = revenue - cost, ONLY when the cost is known for every unit and is in the revenue's
//             currency. Otherwise the margin is null with the reason (no conversion, no guessing).
//
// Opening-balance invoices (data import) carry no goods and are left out.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc, ZERO, type DecimalInput } from "../receivables/ar-math";

const D = (v: DecimalInput) => new Prisma.Decimal(v);

const filterSchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  branchId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  productItemId: z.string().uuid().optional(),
  groupBy: z.enum(["order_line", "customer", "product"]).optional(),
}).strict();

interface RevenueRow {
  sales_order_line_id: string;
  sales_order_id: string;
  order_number: string;
  line_no: number;
  customer_id: string;
  customer_name: string;
  item_id: string;
  sku: string;
  item_name: string;
  currency: string;
  invoiced_qty: Prisma.Decimal;
  invoiced_net: Prisma.Decimal;
  credited_net: Prisma.Decimal;
}

interface CostRow {
  sales_order_line_id: string;
  currency: string | null;
  qty: Prisma.Decimal;
  value: Prisma.Decimal | null;
  uncosted_qty: Prisma.Decimal;
}

interface ReturnRow {
  sales_order_line_id: string;
  currency: string;
  qty: Prisma.Decimal;
  value: Prisma.Decimal;
}

export async function getInvoicedProfitability(session: AuthenticatedSession, input: unknown = {}) {
  assertCapability(session.role, "invoice:read");
  assertCapability(session.role, "cost:read");
  const parsed = filterSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid report filter", parsed.error.issues);
  const f = parsed.data;
  const to = f.to ? parseIsoDate(f.to) : todayUtc();
  const from = f.from ? parseIsoDate(f.from) : to ? new Date(Date.UTC(to.getUTCFullYear(), to.getUTCMonth(), 1)) : null;
  if (!from || !to) throw new ValidationError("from and to must be real dates in the format YYYY-MM-DD");
  if (from.getTime() > to.getTime()) throw new ValidationError("from can't be after to");
  if (f.branchId) assertBranchAccess(session, f.branchId);
  const branchIds = f.branchId ? [f.branchId] : session.role === "OWNER_ADMIN" ? null : [...session.branchIds];
  const F = isoDate(from);
  const T = isoDate(to);

  // Revenue per order line: invoices issued in the period, less credit notes issued in the period.
  const revenue = await prisma.$queryRaw<RevenueRow[]>`
    WITH inv AS (
      SELECT il.sales_order_line_id, i.currency, sum(il.quantity) AS qty, sum(il.net_amount) AS net
        FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id
       WHERE i.org_id = ${session.orgId}::uuid AND i.status = 'issued' AND il.sales_order_line_id IS NOT NULL
         AND i.issue_date BETWEEN ${F}::date AND ${T}::date
         AND (${branchIds === null} OR i.branch_id = ANY(${branchIds ?? []}::uuid[]))
       GROUP BY il.sales_order_line_id, i.currency
    ), cred AS (
      SELECT il.sales_order_line_id, c.currency, sum(cl.net_amount) AS net
        FROM credit_note_line cl JOIN credit_note c ON c.id = cl.credit_note_id JOIN invoice_line il ON il.id = cl.invoice_line_id
       WHERE c.org_id = ${session.orgId}::uuid AND c.status = 'issued' AND il.sales_order_line_id IS NOT NULL
         AND c.issue_date BETWEEN ${F}::date AND ${T}::date
         AND (${branchIds === null} OR c.branch_id = ANY(${branchIds ?? []}::uuid[]))
       GROUP BY il.sales_order_line_id, c.currency
    ), keys AS (SELECT sales_order_line_id, currency FROM inv UNION SELECT sales_order_line_id, currency FROM cred)
    SELECT k.sales_order_line_id, so.id AS sales_order_id, so.order_number, sol.line_no, cu.id AS customer_id, cu.name AS customer_name,
           it.id AS item_id, it.sku, it.name AS item_name, k.currency,
           COALESCE(inv.qty, 0) AS invoiced_qty, COALESCE(inv.net, 0) AS invoiced_net, COALESCE(cred.net, 0) AS credited_net
      FROM keys k
      JOIN sales_order_line sol ON sol.id = k.sales_order_line_id
      JOIN sales_order so ON so.id = sol.sales_order_id
      JOIN customer cu ON cu.id = so.customer_id
      JOIN item it ON it.id = sol.item_id
      LEFT JOIN inv ON inv.sales_order_line_id = k.sales_order_line_id AND inv.currency = k.currency
      LEFT JOIN cred ON cred.sales_order_line_id = k.sales_order_line_id AND cred.currency = k.currency
     WHERE (${f.customerId === undefined} OR so.customer_id = ${f.customerId ?? null}::uuid)
       AND (${f.productItemId === undefined} OR sol.item_id = ${f.productItemId ?? null}::uuid)
     ORDER BY so.order_number, sol.line_no`;
  const lineIds = [...new Set(revenue.map((r) => r.sales_order_line_id))];

  // Cost of everything dispatched on those lines (all time): quantity and stamped value per currency.
  const costs = lineIds.length
    ? await prisma.$queryRaw<CostRow[]>`
        SELECT dl.sales_order_line_id, sm.currency, sum(a.quantity) AS qty,
               sum(a.quantity * sm.unit_cost) FILTER (WHERE sm.unit_cost IS NOT NULL) AS value,
               COALESCE(sum(a.quantity) FILTER (WHERE sm.unit_cost IS NULL), 0) AS uncosted_qty
          FROM dispatch_batch_allocation a
          JOIN dispatch_line dl ON dl.id = a.dispatch_line_id
          JOIN fg_batch_movement fm ON fm.id = a.fg_batch_movement_id
          JOIN stock_movement sm ON sm.id = fm.movement_id
         WHERE dl.sales_order_line_id = ANY(${lineIds}::uuid[])
         GROUP BY dl.sales_order_line_id, sm.currency`
    : [];
  // Goods returned to stock on credit notes issued in the period (not reversed), at their recorded cost.
  const returns = lineIds.length
    ? await prisma.$queryRaw<ReturnRow[]>`
        SELECT dl.sales_order_line_id, r.currency, sum(r.quantity) AS qty, sum(r.quantity * r.unit_cost) AS value
          FROM credit_note_return r
          JOIN credit_note c ON c.id = r.credit_note_id
          JOIN dispatch_batch_allocation a ON a.id = r.dispatch_batch_allocation_id
          JOIN dispatch_line dl ON dl.id = a.dispatch_line_id
         WHERE dl.sales_order_line_id = ANY(${lineIds}::uuid[]) AND r.reversed_at IS NULL AND c.status = 'issued'
           AND c.issue_date BETWEEN ${F}::date AND ${T}::date
         GROUP BY dl.sales_order_line_id, r.currency`
    : [];

  const decimals = new Map((await prisma.currency.findMany()).map((c) => [c.code.trim(), c.decimals]));
  const lines = revenue.map((r) => {
    const currency = r.currency.trim();
    const dp = decimals.get(currency) ?? 2;
    const revenueNet = D(r.invoiced_net).sub(D(r.credited_net));
    const invoicedQty = D(r.invoiced_qty);
    const lineCosts = costs.filter((c) => c.sales_order_line_id === r.sales_order_line_id);
    const lineReturns = returns.filter((x) => x.sales_order_line_id === r.sales_order_line_id);
    let cost: Prisma.Decimal | null = null;
    let costCurrency: string | null = null;
    let reason: string | null = null;
    const currencies = [...new Set(lineCosts.map((c) => c.currency?.trim() ?? null))];
    if (invoicedQty.isZero() && lineReturns.length === 0) {
      cost = ZERO; // only a price correction in the period: no goods moved
      costCurrency = currency;
    } else if (lineCosts.length === 0) {
      reason = "No dispatch of this line was found to cost the goods";
    } else if (lineCosts.some((c) => D(c.uncosted_qty).greaterThan(0)) || currencies.includes(null)) {
      reason = "Some dispatched units have no recorded cost";
    } else if (currencies.length > 1) {
      reason = `The goods were costed in more than one currency (${currencies.join(", ")})`;
    } else {
      costCurrency = currencies[0]!;
      const qty = lineCosts.reduce((t, c) => t.add(D(c.qty)), ZERO);
      const value = lineCosts.reduce((t, c) => t.add(D(c.value ?? 0)), ZERO);
      const returned = lineReturns.filter((x) => x.currency.trim() === costCurrency).reduce((t, x) => t.add(D(x.value)), ZERO);
      if (lineReturns.some((x) => x.currency.trim() !== costCurrency)) reason = "Returned goods were costed in another currency";
      else cost = invoicedQty.mul(value).div(qty).sub(returned).toDecimalPlaces(dp, Prisma.Decimal.ROUND_HALF_UP);
    }
    if (cost && costCurrency !== currency) {
      reason = `Cost is in ${costCurrency}, revenue in ${currency}: not comparable without an exchange rate`;
    }
    const margin = cost && costCurrency === currency ? revenueNet.sub(cost) : null;
    return {
      salesOrderLineId: r.sales_order_line_id,
      salesOrder: { id: r.sales_order_id, orderNumber: r.order_number },
      lineNo: r.line_no,
      customer: { id: r.customer_id, name: r.customer_name },
      item: { id: r.item_id, sku: r.sku, name: r.item_name },
      currency,
      invoicedQty: invoicedQty.toString(),
      invoicedNet: D(r.invoiced_net).toString(),
      creditedNet: D(r.credited_net).toString(),
      revenue: revenueNet.toString(),
      cost: cost?.toString() ?? null,
      costCurrency,
      margin: margin?.toString() ?? null,
      marginPercent: margin && !revenueNet.isZero() ? margin.div(revenueNet).mul(100).toDecimalPlaces(1).toString() : null,
      unavailableReason: margin ? null : reason,
    };
  });

  // Optional grouping (within one currency only).
  const groupBy = f.groupBy ?? "order_line";
  const groups = groupBy === "order_line" ? null : (() => {
    const m = new Map<string, { key: { id: string; name: string }; currency: string; revenue: Prisma.Decimal; cost: Prisma.Decimal; margin: Prisma.Decimal; lines: number; linesWithoutMargin: number }>();
    for (const l of lines) {
      const key = groupBy === "customer" ? { id: l.customer.id, name: l.customer.name } : { id: l.item.id, name: `${l.item.sku} — ${l.item.name}` };
      const k = `${key.id}|${l.currency}`;
      const g = m.get(k) ?? { key, currency: l.currency, revenue: ZERO, cost: ZERO, margin: ZERO, lines: 0, linesWithoutMargin: 0 };
      g.lines += 1;
      g.revenue = g.revenue.add(D(l.revenue));
      if (l.margin === null) g.linesWithoutMargin += 1;
      else {
        g.cost = g.cost.add(D(l.cost!));
        g.margin = g.margin.add(D(l.margin));
      }
      m.set(k, g);
    }
    return [...m.values()].sort((a, b) => a.key.name.localeCompare(b.key.name) || a.currency.localeCompare(b.currency)).map((g) => ({
      [groupBy]: g.key, currency: g.currency, revenue: g.revenue.toString(),
      // Cost and margin cover only the lines where both are known; the count says how many don't.
      costOfLinesWithMargin: g.cost.toString(), margin: g.margin.toString(), lines: g.lines, linesWithoutMargin: g.linesWithoutMargin,
    }));
  })();

  const totals = new Map<string, { revenue: Prisma.Decimal; cost: Prisma.Decimal; margin: Prisma.Decimal; revenueWithMargin: Prisma.Decimal; linesWithoutMargin: number }>();
  for (const l of lines) {
    const t = totals.get(l.currency) ?? { revenue: ZERO, cost: ZERO, margin: ZERO, revenueWithMargin: ZERO, linesWithoutMargin: 0 };
    t.revenue = t.revenue.add(D(l.revenue));
    if (l.margin === null) t.linesWithoutMargin += 1;
    else {
      t.cost = t.cost.add(D(l.cost!));
      t.margin = t.margin.add(D(l.margin));
      t.revenueWithMargin = t.revenueWithMargin.add(D(l.revenue));
    }
    totals.set(l.currency, t);
  }

  return {
    basis: "invoiced_revenue" as const,
    from: F,
    to: T,
    groupBy,
    lines,
    groups,
    totalsByCurrency: [...totals.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, t]) => ({
      currency,
      revenue: t.revenue.toString(),
      // Margin totals cover only lines where it is known (never a partial figure presented as the whole).
      revenueWithKnownCost: t.revenueWithMargin.toString(),
      cost: t.cost.toString(),
      margin: t.margin.toString(),
      marginPercent: t.revenueWithMargin.isZero() ? null : t.margin.div(t.revenueWithMargin).mul(100).toDecimalPlaces(1).toString(),
      linesWithoutMargin: t.linesWithoutMargin,
    })),
  };
}
