import { getBillablePurchaseOrderLines } from "../../../../../src/server/modules/payables/supplier-invoice-service";
import { BillForm } from "../../../../../components/features/payables/payables-forms";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Notice } from "../../../../../components/ui/notice";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load, param } from "../../../../../lib/server/page-context";
import { loadCostCentreOptions, loadCurrencies, loadLedgerAccountOptions, loadSuppliers, loadTaxRateOptions } from "../../../../../lib/server/lookups";

export const metadata = { title: "New bill · Operis" };

export default async function NewBillPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bill:create")) return <AccessDenied what="entering bills" />;
  const poId = param((await searchParams).purchaseOrderId);
  const [suppliers, currencies, taxRates, accounts] = await Promise.all([loadSuppliers(ctx), loadCurrencies(), loadTaxRateOptions(ctx), loadLedgerAccountOptions(ctx, ["expense", "asset"])]);
  const pickable = accounts.filter((a) => !["accounts_receivable", "accounts_payable", "tax_input", "tax_output", "purchases"].includes(a.systemKey ?? ""));
  let po: Parameters<typeof BillForm>[0]["po"];
  if (poId) {
    const res = await load<Awaited<ReturnType<typeof getBillablePurchaseOrderLines>>>(() => getBillablePurchaseOrderLines(ctx.session, poId));
    if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the purchase order" />;
    if (!res.data.billable) {
      return (<><PageHeader title="New bill" crumbs={[{ label: "Bills", href: "/payables/bills" }, { label: "New" }]} /><Notice tone="info">Nothing on {res.data.purchaseOrder.poNumber} is billable: everything accepted at goods receipt has already been billed (drafts included), or nothing has been received yet.</Notice></>);
    }
    po = { id: res.data.purchaseOrder.id, poNumber: res.data.purchaseOrder.poNumber, supplierName: res.data.purchaseOrder.supplier.name, currency: res.data.currency, lines: res.data.lines };
  }
  return (
    <>
      <PageHeader title="New bill" crumbs={[{ label: "Bills", href: "/payables/bills" }, { label: "New" }]} description={po ? undefined : "A bill without a purchase order: services, freight, utilities, rent. To bill received goods, start from the purchase order."} />
      <BillForm
        mode="create"
        po={po}
        suppliers={suppliers.list.filter((s) => s.status === "active").map((s) => ({ id: s.id, label: s.name }))}
        branches={ctx.me.branches.map((b) => ({ id: b.id, label: b.name }))}
        currencies={currencies.map((c) => c.code)}
        taxRates={taxRates.map((t) => ({ id: t.id, code: t.code, ratePercent: String(t.ratePercent) }))}
        accounts={pickable.map((a) => ({ id: a.id, label: a.label }))}
        costCentres={await loadCostCentreOptions(ctx)}
      />
    </>
  );
}
