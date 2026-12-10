import { CheckCheck, Copy } from "lucide-react";

import { getBudget, getBudgetVsActual, type BudgetVsActual, type BudgetView } from "../../../../src/server/modules/planning-finance/budget-service";
import { BudgetGrid } from "../../../../components/features/budgets/budget-forms";
import { PostAction } from "../../../../components/features/shared/post-action";
import { DeleteBudgetButton } from "../../../../components/features/budgets/delete-budget";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { BudgetStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadLedgerAccountOptions } from "../../../../lib/server/lookups";

export const metadata = { title: "Budget · Operis" };
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export default async function BudgetPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("budget:read")) return <AccessDenied what="budgets" />;
  const { id } = await params;
  const res = await load<BudgetView>(() => getBudget(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this budget" />;
  const b = res.data;
  const editable = b.status === "draft" && ctx.can("budget:manage");
  const accounts = editable ? (await loadLedgerAccountOptions(ctx, ["income", "expense"])).map((a) => ({ id: a.id, label: a.label, type: a.type })) : [];
  const bva = ctx.can("gl:read") ? await load<BudgetVsActual>(() => getBudgetVsActual(ctx.session, id)) : null;
  return (
    <>
      <PageHeader
        title={<>{b.name} <BudgetStatusBadge status={b.status} /></>}
        crumbs={[{ label: "Budgets", href: "/budgets" }, { label: b.name }]}
        meta={<>
          <span>{b.fiscalYear} · {b.currency} · {b.branchId ? ctx.branchName(b.branchId) : "Organization-wide"} · v{b.version}</span>
          <span>Income <Money amount={b.totals.income} currency={b.currency} /></span>
          <span>Expense <Money amount={b.totals.expense} currency={b.currency} /></span>
          <span>Net <Money amount={b.totals.net} currency={b.currency} /></span>
        </>}
        actions={ctx.can("budget:manage") ? <>
          {b.status === "draft" ? <PostAction path={`/api/v1/budgets/${b.id}/approve`} label="Approve" icon={<CheckCheck />} title="Approve and lock this budget?" description="It replaces any approved budget for the same year, currency and branch. Later changes need a new version." confirmLabel="Approve" /> : null}
          <PostAction path={`/api/v1/budgets/${b.id}/copy`} label="New version" icon={<Copy />} variant="outline" title="Copy to a new draft version?" extraBody={{ clientRequestId: crypto.randomUUID() }} confirmLabel="Copy" />
          {b.status === "draft" ? <DeleteBudgetButton id={b.id} /> : null}
        </> : null}
      />
      {editable ? <Card className="mb-6 p-4"><BudgetGrid budgetId={b.id} currency={b.currency} accounts={accounts} initial={b.lines.map((l) => ({ accountId: l.account.id, months: l.months }))} /></Card> : null}
      {bva && !bva.ok ? <LoadFailure status={bva.status} message={bva.message} what="budget versus actual" /> : null}
      {bva?.ok ? (
        <section>
          <h2 className="mb-2 text-sm font-semibold">Budget versus actual{bva.data.throughMonth ? ` — to the end of ${MONTHS[bva.data.throughMonth - 1]}` : " — the year hasn't started"}</h2>
          <Card><Table>
            <THead><tr><TH>Account</TH><TH className="text-right">Budget to date</TH><TH className="text-right">Actual to date</TH><TH className="text-right">Variance</TH><TH className="text-right">%</TH><TH className="text-right">Full-year budget</TH></tr></THead>
            <TBody>
              {bva.data.lines.map((l) => (
                <TR key={l.account.id}>
                  <TD>{l.account.code} · {l.account.name} <span className="text-xs text-muted-foreground">{l.account.type}{l.budgeted ? "" : " · not budgeted"}</span></TD>
                  <TD className="text-right"><Money amount={l.budgetToDate} currency={b.currency} /></TD>
                  <TD className="text-right"><Money amount={l.actualToDate} currency={b.currency} /></TD>
                  <TD className={`text-right ${Number(l.varianceToDate) < 0 ? "text-destructive" : ""}`}><Money amount={l.varianceToDate} currency={b.currency} /></TD>
                  <TD className="text-right">{l.variancePercent === null ? "—" : `${l.variancePercent}%`}</TD>
                  <TD className="text-right"><Money amount={l.budgetYearTotal} currency={b.currency} /></TD>
                </TR>
              ))}
              <TR className="font-medium"><TD>Net (income − expense)</TD><TD className="text-right"><Money amount={bva.data.totals.net.budget} currency={b.currency} /></TD><TD className="text-right"><Money amount={bva.data.totals.net.actual} currency={b.currency} /></TD><TD className="text-right"><Money amount={bva.data.totals.net.variance} currency={b.currency} /></TD><TD /><TD /></TR>
            </TBody>
          </Table></Card>
          <p className="mt-2 text-xs text-muted-foreground">Variance is favourable (positive) when income is above, or spending below, budget. Actuals are posted ledger activity in {b.currency}{b.branchId ? " for this branch" : ""}.</p>
        </section>
      ) : null}
    </>
  );
}
