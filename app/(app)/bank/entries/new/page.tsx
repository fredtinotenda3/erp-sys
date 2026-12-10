import { listBankAccounts, type BankAccountView } from "../../../../../src/server/modules/bank/bank-service";
import { BankEntryForm } from "../../../../../components/features/bank/bank-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";
import { loadCostCentreOptions, loadLedgerAccountOptions } from "../../../../../lib/server/lookups";

export const metadata = { title: "New bank entry · Operis" };
const CONTROL = ["accounts_receivable", "accounts_payable"];

export default async function NewBankEntryPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bank:entry")) return <AccessDenied what="posting bank entries" />;
  const sp = await searchParams;
  const res = await load<BankAccountView[]>(() => listBankAccounts(ctx.session));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="bank accounts" />;
  const ledger = await loadLedgerAccountOptions(ctx);
  const bankLedgers = new Set(res.data.map((a) => a.ledgerAccount.id));
  const counter = ledger.filter((a) => !CONTROL.includes(a.systemKey ?? "") && !bankLedgers.has(a.id));
  return (
    <>
      <PageHeader title="New bank entry" crumbs={[{ label: "Bank & cash", href: "/bank" }, { label: "Entries", href: "/bank/entries" }, { label: "New" }]} />
      {res.data.length === 0 ? <EmptyState title="No bank accounts">Add a bank or cash account first.</EmptyState> : (
        <BankEntryForm accounts={res.data.map((a) => ({ id: a.id, name: a.name, currency: a.currency }))} counterAccounts={counter.map((a) => ({ id: a.id, label: a.label }))} defaultAccountId={param(sp.bankAccountId)} costCentres={await loadCostCentreOptions(ctx)} />
      )}
    </>
  );
}
