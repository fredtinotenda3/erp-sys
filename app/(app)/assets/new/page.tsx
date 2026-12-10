import { listBills } from "../../../../src/server/modules/payables/supplier-invoice-service";
import { NewAssetForm } from "../../../../components/features/assets/asset-forms";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied } from "../../../../components/ui/states";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { loadCurrencies, loadLedgerAccountOptions, loadMachines } from "../../../../lib/server/lookups";

export const metadata = { title: "Register asset · Operis" };
const CONTROL_OR_TAX = ["accounts_receivable", "accounts_payable", "tax_input", "tax_output"];

export default async function NewAssetPage() {
  const ctx = await getPageContext();
  if (!ctx.can("asset:manage")) return <AccessDenied what="registering assets" />;
  const [currencies, accounts, machines] = await Promise.all([loadCurrencies(), loadLedgerAccountOptions(ctx), loadMachines(ctx)]);
  // The most recent posted bills (the 100 newest); older bills: register as "paid another way" or search by number later.
  const bills = ctx.can("payable:read") ? await load<Awaited<ReturnType<typeof listBills>>>(() => listBills(ctx.session, { status: "posted", limit: 100 })) : null;
  const usable = accounts.filter((a) => !CONTROL_OR_TAX.includes(a.systemKey ?? ""));
  return (
    <>
      <PageHeader title="Register asset" crumbs={[{ label: "Fixed assets", href: "/assets" }, { label: "Register" }]} description="Registering posts the acquisition to the ledger. Cost, life and accounts can't be changed afterwards." />
      <NewAssetForm
        currencies={currencies.map((c) => c.code)}
        branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))}
        machines={machines.list.map((m) => ({ id: m.id, label: m.name }))}
        bills={bills?.ok ? bills.data.rows.map((b) => ({ id: b.id, label: `${b.billNumber ?? "—"} · ${b.supplier.name}`, currency: b.currency })) : []}
        creditAccounts={usable.filter((a) => ["asset", "liability", "equity"].includes(a.type)).map((a) => ({ id: a.id, label: a.label }))}
        assetAccounts={usable.filter((a) => a.type === "asset").map((a) => ({ id: a.id, label: a.label }))}
        expenseAccounts={usable.filter((a) => a.type === "expense").map((a) => ({ id: a.id, label: a.label }))}
      />
    </>
  );
}
