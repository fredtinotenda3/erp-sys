import { redirect } from "next/navigation";

import { getBill, getBillablePurchaseOrderLines } from "../../../../../../src/server/modules/payables/supplier-invoice-service";
import { BillForm } from "../../../../../../components/features/payables/payables-forms";
import { PageHeader } from "../../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../../components/ui/states";
import { getPageContext, load } from "../../../../../../lib/server/page-context";
import { loadCostCentreOptions, loadLedgerAccountOptions, loadTaxRateOptions } from "../../../../../../lib/server/lookups";

export const metadata = { title: "Edit bill · Operis" };

export default async function EditBillPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("bill:create")) return <AccessDenied what="editing bills" />;
  const { id } = await params;
  const res = await load<Awaited<ReturnType<typeof getBill>>>(() => getBill(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this bill" />;
  const b = res.data;
  if (b.status !== "draft" || b.isOpeningBalance) redirect(`/payables/bills/${id}`);
  const [taxRates, accounts] = await Promise.all([loadTaxRateOptions(ctx), loadLedgerAccountOptions(ctx, ["expense", "asset"])]);
  // A PO line can take what is still billable plus what this draft already claims.
  const billable = b.purchaseOrder ? await load<Awaited<ReturnType<typeof getBillablePurchaseOrderLines>>>(() => getBillablePurchaseOrderLines(ctx.session, b.purchaseOrder!.id)) : null;
  const maxFor = (poLineId: string | null, own: string) => {
    if (!poLineId || !billable?.ok) return undefined;
    const l = billable.data.lines.find((x) => x.purchaseOrderLineId === poLineId);
    return l ? String(Number(l.billableQty) + Number(own)) : undefined;
  };
  return (
    <>
      <PageHeader title="Edit draft bill" crumbs={[{ label: "Bills", href: "/payables/bills" }, { label: b.supplierReference, href: `/payables/bills/${id}` }, { label: "Edit" }]} description={`From ${b.supplier.name}${b.purchaseOrder ? `, purchase order ${b.purchaseOrder.poNumber}` : ""}.`} />
      <BillForm
        mode="edit"
        billId={b.id}
        suppliers={[]}
        branches={[]}
        currencies={[b.currency]}
        taxRates={taxRates.map((t) => ({ id: t.id, code: t.code, ratePercent: String(t.ratePercent) }))}
        accounts={accounts.filter((a) => !["accounts_receivable", "accounts_payable", "tax_input", "tax_output", "purchases"].includes(a.systemKey ?? "")).map((a) => ({ id: a.id, label: a.label }))}
        costCentres={await loadCostCentreOptions(ctx)}
        initial={{
          supplierReference: b.supplierReference, invoiceDate: b.invoiceDate, dueDate: b.dueDate, notes: b.notes, currency: b.currency, pricesIncludeTax: b.pricesIncludeTax,
          lines: b.lines.map((l) => ({
            purchaseOrderLineId: l.purchaseOrderLineId ?? undefined, label: l.poLineNo ? `PO line ${l.poLineNo}${l.sku ? ` · ${l.sku}` : ""}` : undefined,
            maxQty: maxFor(l.purchaseOrderLineId, l.quantity), description: l.description, quantity: l.quantity, unitPrice: l.unitPrice,
            discountPercent: Number(l.discountPercent) ? l.discountPercent : "", taxRateId: l.taxRateId ?? "", accountId: l.account?.id ?? "", costCentreId: l.costCentreId ?? "",
          })),
        }}
      />
    </>
  );
}
