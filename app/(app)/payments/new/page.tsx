import { PaymentForm } from "../../../../components/features/receivables/payment-form";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, ErrorState } from "../../../../components/ui/states";
import { isUuid } from "../../../../lib/validate";
import { getPageContext, param } from "../../../../lib/server/page-context";
import { loadBankAccountOptions, loadCurrencies, loadCustomers } from "../../../../lib/server/lookups";

export const metadata = { title: "Record payment · Operis" };

export default async function NewPaymentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payment:record")) return <AccessDenied what="recording payments" />;
  const sp = await searchParams;
  const cParam = param(sp.customerId);
  const [customers, currencies, bankAccounts] = await Promise.all([loadCustomers(ctx), loadCurrencies(), loadBankAccountOptions(ctx)]);
  if (!customers.available) return <ErrorState message="The customer list couldn't be loaded. Try again in a moment." />;

  return (
    <>
      <PageHeader
        title="Record payment"
        crumbs={[{ label: "Payments", href: "/payments" }, { label: "Record payment" }]}
        description="Record money the customer has actually paid. Apply it to open invoices now, or leave it on their account and allocate it later."
      />
      <PaymentForm
        bankAccounts={bankAccounts}
        customers={customers.list.map((c) => ({ id: c.id, name: c.name }))}
        branches={ctx.me.branches}
        currencies={currencies}
        defaultBranchId={ctx.selectedBranchId}
        defaultCustomerId={cParam && isUuid(cParam) ? cParam : undefined}
      />
    </>
  );
}
