import Link from "next/link";

import { getInvoicedProfitability } from "../../../../src/server/modules/costing/invoiced-profitability";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money, Unavailable } from "../../../../components/ui/provenance";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Profitability (invoiced) · Operis" };
type Report = Awaited<ReturnType<typeof getInvoicedProfitability>>;
const GROUPS = [["order_line", "Order line"], ["customer", "Customer"], ["product", "Product"]] as const;

export default async function InvoicedProfitabilityPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("cost:read") || !ctx.can("invoice:read")) return <AccessDenied what="profitability on invoiced revenue" />;
  const sp = await searchParams;
  const from = param(sp.from) || undefined;
  const to = param(sp.to) || undefined;
  const g = param(sp.groupBy);
  const groupBy = GROUPS.some(([k]) => k === g) ? (g as "order_line" | "customer" | "product") : "order_line";
  const res = await load<Report>(() => getInvoicedProfitability(ctx.session, { from, to, groupBy, ...(ctx.selectedBranchId ? { branchId: ctx.selectedBranchId } : {}) }));
  return (
    <>
      <PageHeader title="Profitability on invoiced revenue" crumbs={[{ label: "Reports", href: "/reports" }, { label: "Profitability (invoiced)" }]} description="What was actually billed (less credit notes) against what the goods cost when they left stock. The quote-based job view stays in Profitability." />
      <FilterBar resetHref="/reports/profitability-invoiced">
        <FilterField id="from" label="Invoiced from"><Input id="from" name="from" type="date" defaultValue={from ?? ""} /></FilterField>
        <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={to ?? ""} /></FilterField>
        <FilterField id="groupBy" label="Group by"><Select id="groupBy" name="groupBy" defaultValue={groupBy}>{GROUPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select></FilterField>
      </FilterBar>
      <Notice tone="info" className="mb-4">Revenue excludes tax. Cost is the recorded cost of the dispatched goods (average per order line); returned goods come off at their recorded return cost. A margin is shown only when the cost is known and in the same currency as the revenue — never converted or estimated.</Notice>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the report" /> : res.data.lines.length === 0 ? <EmptyState title="Nothing invoiced">No invoices or credit notes were issued between {formatDate(res.data.from)} and {formatDate(res.data.to)}.</EmptyState> : (
        <>
          <div className="mb-4 grid gap-3 sm:grid-cols-3">
            {res.data.totalsByCurrency.map((t) => (
              <Card key={t.currency} className="p-4 text-sm">
                <p className="text-muted-foreground">{t.currency} revenue</p><p className="text-lg font-semibold"><Money amount={t.revenue} currency={t.currency} /></p>
                <p className="mt-2">Margin <strong><Money amount={t.margin} currency={t.currency} /></strong>{t.marginPercent ? ` (${t.marginPercent}%)` : ""} on <Money amount={t.revenueWithKnownCost} currency={t.currency} /> of revenue with known cost</p>
                {t.linesWithoutMargin ? <p className="mt-1 text-xs text-muted-foreground">{t.linesWithoutMargin} line{t.linesWithoutMargin === 1 ? "" : "s"} without a margin (see below)</p> : null}
              </Card>
            ))}
          </div>
          {res.data.groups ? (
            <Card><Table>
              <THead><tr><TH>{groupBy === "customer" ? "Customer" : "Product"}</TH><TH>Currency</TH><TH className="text-right">Revenue</TH><TH className="text-right">Cost (lines with margin)</TH><TH className="text-right">Margin</TH><TH className="text-right">Lines without margin</TH></tr></THead>
              <TBody>{res.data.groups.map((gr, i) => {
                const key = (gr as Record<string, { name: string }>)[groupBy];
                return <TR key={i}><TD>{key?.name}</TD><TD>{gr.currency as string}</TD><TD className="text-right"><Money amount={gr.revenue as string} currency={gr.currency as string} /></TD><TD className="text-right"><Money amount={gr.costOfLinesWithMargin as string} currency={gr.currency as string} /></TD><TD className="text-right"><Money amount={gr.margin as string} currency={gr.currency as string} /></TD><TD className="text-right">{gr.linesWithoutMargin as number}</TD></TR>;
              })}</TBody>
            </Table></Card>
          ) : (
            <Card><Table>
              <THead><tr><TH>Order</TH><TH>Customer</TH><TH>Product</TH><TH className="text-right">Invoiced qty</TH><TH className="text-right">Revenue</TH><TH className="text-right">Cost</TH><TH className="text-right">Margin</TH></tr></THead>
              <TBody>{res.data.lines.map((l) => (
                <TR key={`${l.salesOrderLineId}${l.currency}`}>
                  <TD><Link href={`/orders/${l.salesOrder.id}`} className="text-primary hover:underline">{l.salesOrder.orderNumber}</Link> <span className="text-xs text-muted-foreground">line {l.lineNo}</span></TD>
                  <TD>{l.customer.name}</TD>
                  <TD>{l.item.sku}<span className="block text-xs text-muted-foreground">{l.item.name}</span></TD>
                  <TD className="text-right">{l.invoicedQty}</TD>
                  <TD className="text-right"><Money amount={l.revenue} currency={l.currency} />{Number(l.creditedNet) ? <span className="block text-xs text-muted-foreground">after {l.creditedNet} credited</span> : null}</TD>
                  <TD className="text-right">{l.cost !== null ? <Money amount={l.cost} currency={l.costCurrency ?? l.currency} /> : <Unavailable />}</TD>
                  <TD className="text-right">{l.margin !== null ? <><Money amount={l.margin} currency={l.currency} />{l.marginPercent ? <span className="block text-xs text-muted-foreground">{l.marginPercent}%</span> : null}</> : <Unavailable reason={l.unavailableReason ?? undefined} />}</TD>
                </TR>
              ))}</TBody>
            </Table></Card>
          )}
        </>
      )}
    </>
  );
}
