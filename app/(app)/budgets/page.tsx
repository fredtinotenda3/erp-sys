import Link from "next/link";

import { listBudgets, type BudgetView } from "../../../src/server/modules/planning-finance/budget-service";
import { NewBudgetForm } from "../../../components/features/budgets/budget-forms";
import { Card } from "../../../components/ui/card";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { BudgetStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { getPageContext, load } from "../../../lib/server/page-context";
import { loadCostCentreOptions, loadCurrencies } from "../../../lib/server/lookups";
import { listCostCentres } from "../../../src/server/modules/ledger/cost-centre-service";

export const metadata = { title: "Budgets · Operis" };

export default async function BudgetsPage() {
  const ctx = await getPageContext();
  if (!ctx.can("budget:read")) return <AccessDenied what="budgets" />;
  const res = await load<BudgetView[]>(() => listBudgets(ctx.session));
  const currencies = ctx.can("budget:manage") ? await loadCurrencies() : [];
  const costCentres = await loadCostCentreOptions(ctx);
  const ccAll = await load<Awaited<ReturnType<typeof listCostCentres>>>(() => listCostCentres(ctx.session, { includeInactive: true }));
  const ccName = new Map((ccAll.ok ? ccAll.data : []).map((c) => [c.id, `${c.code} · ${c.name}`]));
  return (
    <>
      <PageHeader title="Budgets" description="Income and expense plans per account and month, in one currency, compared with what the ledger actually shows." />
      {ctx.can("budget:manage") ? <div className="mb-6"><NewBudgetForm currencies={currencies.map((c) => c.code)} branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))} defaultYear={new Date().getUTCFullYear()} costCentres={costCentres} /></div> : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="budgets" /> : res.data.length === 0 ? <EmptyState title="No budgets yet" /> : (
        <Card><Table>
          <THead><tr><TH>Budget</TH><TH>Year</TH><TH>Scope</TH><TH>Version</TH><TH>Status</TH><TH className="text-right">Income</TH><TH className="text-right">Expense</TH><TH className="text-right">Net</TH></tr></THead>
          <TBody>{res.data.map((b) => (
            <TR key={b.id}>
              <TD><Link href={`/budgets/${b.id}`} className="font-medium text-primary hover:underline">{b.name}</Link></TD>
              <TD>{b.fiscalYear}</TD>
              <TD>{b.branchId ? ctx.branchName(b.branchId) : "Organization"}{b.costCentreId ? ` · ${ccName.get(b.costCentreId) ?? "cost centre"}` : ""} · {b.currency}</TD>
              <TD>v{b.version}</TD>
              <TD><BudgetStatusBadge status={b.status} /></TD>
              <TD className="text-right"><Money amount={b.totals.income} currency={b.currency} /></TD>
              <TD className="text-right"><Money amount={b.totals.expense} currency={b.currency} /></TD>
              <TD className="text-right"><Money amount={b.totals.net} currency={b.currency} /></TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
