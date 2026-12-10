import Link from "next/link";

import { getIncomeStatement } from "../../../../src/server/modules/ledger/ledger-reports";
import { listCostCentres } from "../../../../src/server/modules/ledger/cost-centre-service";
import { Select } from "../../../../components/ui/select";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Income statement · Operis" };

export default async function IncomeStatementPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("gl:read")) return <AccessDenied what="the ledger" />;
  const sp = await searchParams;
  const from = param(sp.from) || undefined;
  const to = param(sp.to) || undefined;
  const costCentreId = param(sp.costCentreId) || undefined;
  const res = await load<Awaited<ReturnType<typeof getIncomeStatement>>>(() => getIncomeStatement(ctx.session, { from, to, costCentreId, branchId: ctx.selectedBranchId ?? undefined }));
  const centres = await load<Awaited<ReturnType<typeof listCostCentres>>>(() => listCostCentres(ctx.session, { includeInactive: true }));
  return (
    <>
      <PageHeader title="Income statement" description="Income and expenses for a period, one statement per currency. Default: this year to date." />
      <FilterBar resetHref="/ledger/income-statement">
        <FilterField id="from" label="From"><Input id="from" name="from" type="date" defaultValue={from ?? ""} /></FilterField>
        <FilterField id="to" label="To"><Input id="to" name="to" type="date" defaultValue={to ?? ""} /></FilterField>
        {centres.ok && centres.data.length ? (
          <FilterField id="costCentreId" label="Cost centre"><Select id="costCentreId" name="costCentreId" defaultValue={costCentreId ?? ""}><option value="">All</option>{centres.data.map((c) => <option key={c.id} value={c.id}>{c.code} · {c.name}</option>)}</Select></FilterField>
        ) : null}
      </FilterBar>
      <Notice tone="info" className="mb-4">Inventory is accounted for periodically: purchases are expensed when billed, and stock on hand is brought onto the balance sheet by a period-end journal from the stock valuation. Without that journal, cost of sales here is purchases, not goods sold.</Notice>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the income statement" /> : res.data.currencies.length === 0 ? <EmptyState title="No income or expenses">Nothing was posted between {formatDate(res.data.from)} and {formatDate(res.data.to)}.</EmptyState> : res.data.currencies.map((c) => (
        <section key={c.currency} className="mb-6 max-w-3xl">
          <h2 className="mb-2 text-sm font-semibold">{c.currency} — {formatDate(res.data.from)} to {formatDate(res.data.to)}</h2>
          <Card><Table><TBody>
            <TR className="bg-muted/40 font-medium"><TD colSpan={2}>Income</TD></TR>
            {c.income.map((a) => <TR key={a.accountId}><TD><Link href={`/ledger/accounts/${a.accountId}`} className="hover:underline">{a.code} · {a.name}</Link></TD><TD className="text-right"><Money amount={a.balance} currency={c.currency} /></TD></TR>)}
            <TR className="font-semibold"><TD>Total income</TD><TD className="text-right"><Money amount={c.totalIncome} currency={c.currency} /></TD></TR>
            <TR className="bg-muted/40 font-medium"><TD colSpan={2}>Expenses</TD></TR>
            {c.expenses.map((a) => <TR key={a.accountId}><TD><Link href={`/ledger/accounts/${a.accountId}`} className="hover:underline">{a.code} · {a.name}</Link></TD><TD className="text-right"><Money amount={a.balance} currency={c.currency} /></TD></TR>)}
            <TR className="font-semibold"><TD>Total expenses</TD><TD className="text-right"><Money amount={c.totalExpenses} currency={c.currency} /></TD></TR>
            <TR className="text-base font-bold"><TD>Net income</TD><TD className="text-right"><Money amount={c.netIncome} currency={c.currency} /></TD></TR>
          </TBody></Table></Card>
        </section>
      ))}
    </>
  );
}
