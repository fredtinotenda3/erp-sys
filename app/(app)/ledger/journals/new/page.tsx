import { ManualJournalForm } from "../../../../../components/features/ledger/ledger-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied } from "../../../../../components/ui/states";
import { getPageContext } from "../../../../../lib/server/page-context";
import { loadCostCentreOptions, loadCurrencies, loadLedgerAccountOptions } from "../../../../../lib/server/lookups";

export const metadata = { title: "New journal · Operis" };

export default async function NewJournalPage() {
  const ctx = await getPageContext();
  if (!ctx.can("gl:journal")) return <AccessDenied what="posting journals" />;
  const [accounts, currencies, costCentres] = await Promise.all([loadLedgerAccountOptions(ctx), loadCurrencies(), loadCostCentreOptions(ctx)]);
  return (
    <>
      <PageHeader title="New journal" crumbs={[{ label: "Journals", href: "/ledger/journals" }, { label: "New" }]} description="For what no document records: rent, wages, depreciation, bank charges, the period-end stock valuation, opening trial balance. Accounts receivable and payable can only change through their documents." />
      <ManualJournalForm
        accounts={accounts.filter((a) => a.systemKey !== "accounts_receivable" && a.systemKey !== "accounts_payable").map((a) => ({ id: a.id, label: a.label }))}
        currencies={currencies.map((c) => ({ code: c.code, decimals: c.decimals }))}
        branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))}
        costCentres={costCentres}
      />
    </>
  );
}
