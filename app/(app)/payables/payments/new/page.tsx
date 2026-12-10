import { NewSupplierPaymentForm } from "../../../../../components/features/payables/payables-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied } from "../../../../../components/ui/states";
import { getPageContext, param } from "../../../../../lib/server/page-context";
import { loadBankAccountOptions, loadCurrencies, loadSuppliers } from "../../../../../lib/server/lookups";

export const metadata = { title: "New supplier payment · Operis" };

export default async function NewSupplierPaymentPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("supplier_payment:record")) return <AccessDenied what="paying suppliers" />;
  const sp = await searchParams;
  const [suppliers, currencies, bankAccounts] = await Promise.all([loadSuppliers(ctx), loadCurrencies(), loadBankAccountOptions(ctx)]);
  return (
    <>
      <PageHeader title="New supplier payment" crumbs={[{ label: "Supplier payments", href: "/payables/payments" }, { label: "New" }]} />
      <NewSupplierPaymentForm
        suppliers={suppliers.list.map((s) => ({ id: s.id, label: s.name }))}
        branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))}
        currencies={currencies.map((c) => c.code)}
        bankAccounts={bankAccounts}
        defaults={{ supplierId: param(sp.supplierId), currency: param(sp.currency), branchId: param(sp.branchId), amount: param(sp.amount) }}
      />
    </>
  );
}
