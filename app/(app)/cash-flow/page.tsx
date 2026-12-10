import Link from "next/link";

import { getCashForecast, listForecastItems, type CashForecast, type CashForecastItemView } from "../../../src/server/modules/planning-finance/cash-flow-service";
import { ForecastItemForm, ForecastItemToggle } from "../../../components/features/cash-flow/forecast-item-forms";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { Card } from "../../../components/ui/card";
import { Notice } from "../../../components/ui/notice";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { Select } from "../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { formatDate, humanize } from "../../../lib/format";
import { getPageContext, load, param } from "../../../lib/server/page-context";
import { loadCurrencies } from "../../../lib/server/lookups";

export const metadata = { title: "Cash-flow forecast · Operis" };

export default async function CashFlowPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("cashflow:read")) return <AccessDenied what="the cash-flow forecast" />;
  const sp = await searchParams;
  const weeks = Number.parseInt(param(sp.weeks) ?? "13", 10) || 13;
  const res = await load<CashForecast>(() => getCashForecast(ctx.session, { weeks }));
  const items = await load<CashForecastItemView[]>(() => listForecastItems(ctx.session));
  const currencies = ctx.can("cashflow:manage") ? await loadCurrencies() : [];
  return (
    <>
      <PageHeader title="Cash-flow forecast" description="Today's cash and bank balances, plus open invoices and bills by due date, plus the items you plan. Per currency, never converted; it assumes customers and you pay on the due date." />
      <FilterBar resetHref="/cash-flow">
        <FilterField id="weeks" label="Horizon"><Select id="weeks" name="weeks" defaultValue={String(weeks)}><option value="4">4 weeks</option><option value="13">13 weeks</option><option value="26">26 weeks</option><option value="52">52 weeks</option></Select></FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the forecast" /> : res.data.currencies.length === 0 ? <EmptyState title="Nothing to forecast yet">No cash balances, open documents or planned items.</EmptyState> : res.data.currencies.map((c) => (
        <section key={c.currency} className="mb-8">
          <h2 className="mb-2 text-base font-semibold">{c.currency}: <Money amount={c.openingBalance} currency={c.currency} /> today → <Money amount={c.closingBalance} currency={c.currency} /> by {formatDate(res.data.horizonEnd)}</h2>
          {c.lowest?.negative ? <Notice tone="warning" className="mb-3">Cash goes below zero: lowest <Money amount={c.lowest.balance} currency={c.currency} /> in week {c.lowest.week}.</Notice> : null}
          <Card className="mb-3"><Table>
            <THead><tr><TH>Week</TH><TH className="text-right">Opening</TH><TH className="text-right">Customer receipts</TH><TH className="text-right">Planned in</TH><TH className="text-right">Supplier payments</TH><TH className="text-right">Planned out</TH><TH className="text-right">Net</TH><TH className="text-right">Closing</TH></tr></THead>
            <TBody>{c.weeks.map((w) => (
              <TR key={w.week}>
                <TD>{w.week} · {formatDate(w.from)}</TD>
                <TD className="text-right"><Money amount={w.opening} currency={c.currency} /></TD>
                <TD className="text-right"><Money amount={w.receipts} currency={c.currency} />{Number(w.overdueReceipts) ? <div className="text-xs text-amber-700">incl. <Money amount={w.overdueReceipts} currency={c.currency} /> overdue</div> : null}</TD>
                <TD className="text-right"><Money amount={w.plannedIn} currency={c.currency} /></TD>
                <TD className="text-right"><Money amount={w.payments} currency={c.currency} />{Number(w.overduePayments) ? <div className="text-xs text-amber-700">incl. <Money amount={w.overduePayments} currency={c.currency} /> overdue</div> : null}</TD>
                <TD className="text-right"><Money amount={w.plannedOut} currency={c.currency} /></TD>
                <TD className="text-right"><Money amount={w.net} currency={c.currency} /></TD>
                <TD className={`text-right font-medium ${Number(w.closing) < 0 ? "text-destructive" : ""}`}><Money amount={w.closing} currency={c.currency} /></TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <div className="mb-3 grid gap-2 text-sm sm:grid-cols-2">
            <div>Not in the weeks (no due date): receivables <Money amount={c.outsideWeeks.undatedReceivables.amount} currency={c.currency} /> ({c.outsideWeeks.undatedReceivables.count}), payables <Money amount={c.outsideWeeks.undatedPayables.amount} currency={c.currency} /> ({c.outsideWeeks.undatedPayables.count})</div>
            <div>Committed, timing unknown (before tax): sales orders not yet invoiced <Money amount={c.outsideWeeks.uninvoicedSalesOrders.amount} currency={c.currency} /> ({c.outsideWeeks.uninvoicedSalesOrders.orders}), purchase orders not yet billed <Money amount={c.outsideWeeks.unbilledPurchaseOrders.amount} currency={c.currency} /> ({c.outsideWeeks.unbilledPurchaseOrders.orders})</div>
          </div>
          {c.detail.length ? (
            <details><summary className="cursor-pointer text-sm text-primary">Show the {c.detail.length} items behind the weeks</summary>
              <Card className="mt-2"><Table>
                <THead><tr><TH>Week</TH><TH>Date</TH><TH>Type</TH><TH>Reference</TH><TH>Party</TH><TH className="text-right">Amount</TH></tr></THead>
                <TBody>{c.detail.map((d, i) => (
                  <TR key={i}><TD>{d.week}</TD><TD>{formatDate(d.date)}{d.overdue ? " (overdue)" : ""}</TD><TD>{humanize(d.kind)}</TD><TD>{d.link ? <Link className="text-primary hover:underline" href={d.link}>{d.ref}</Link> : d.ref}</TD><TD>{d.party ?? "—"}</TD><TD className="text-right"><Money amount={d.amount} currency={c.currency} /></TD></TR>
                ))}</TBody>
              </Table></Card>
            </details>
          ) : null}
        </section>
      ))}
      <section>
        <h2 className="mb-2 text-sm font-semibold">Planned items</h2>
        {ctx.can("cashflow:manage") ? <div className="mb-3"><ForecastItemForm currencies={currencies.map((c) => c.code)} /></div> : null}
        {!items.ok ? <LoadFailure status={items.status} message={items.message} what="planned items" /> : items.data.length === 0 ? <EmptyState title="No planned items">Add payroll, rent, loan repayments and other known amounts.</EmptyState> : (
          <Card><Table>
            <THead><tr><TH>Description</TH><TH>Direction</TH><TH className="text-right">Amount</TH><TH>From</TH><TH>Repeats</TH><TH>Until</TH><TH>Status</TH><TH /></tr></THead>
            <TBody>{items.data.map((i) => (
              <TR key={i.id}><TD>{i.description}</TD><TD>{i.direction === "in" ? "In" : "Out"}</TD><TD className="text-right"><Money amount={i.amount} currency={i.currency} /></TD><TD>{formatDate(i.firstDate)}</TD><TD>{humanize(i.recurrence)}</TD><TD>{i.endDate ? formatDate(i.endDate) : "—"}</TD><TD>{i.isActive ? "Active" : "Stopped"}</TD><TD>{ctx.can("cashflow:manage") ? <ForecastItemToggle id={i.id} isActive={i.isActive} /> : null}</TD></TR>
            ))}</TBody>
          </Table></Card>
        )}
      </section>
    </>
  );
}
