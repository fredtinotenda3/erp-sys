import { NewPaymentRunForm } from "../../../../../components/features/payables/payment-run-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied } from "../../../../../components/ui/states";
import { getPageContext } from "../../../../../lib/server/page-context";
import { loadBankAccountOptions, loadCurrencies } from "../../../../../lib/server/lookups";

export const metadata = { title: "New payment run · Operis" };

export default async function NewPaymentRunPage() {
  const ctx = await getPageContext();
  if (!ctx.can("payment_run:prepare")) return <AccessDenied what="preparing payment runs" />;
  const [currencies, bankAccounts] = await Promise.all([loadCurrencies(), loadBankAccountOptions(ctx)]);
  return (
    <>
      <PageHeader title="New payment run" crumbs={[{ label: "Payment runs", href: "/payables/payment-runs" }, { label: "New" }]} description="Saved as a draft. Someone other than you approves it before it can be executed." />
      <NewPaymentRunForm branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))} currencies={currencies.map((c) => c.code)} bankAccounts={bankAccounts} defaultBranchId={ctx.selectedBranchId} />
    </>
  );
}
