import { redirect } from "next/navigation";

import { getInvoiceableLines } from "../../../../../src/server/modules/receivables/invoice-service";
import { loadPricesIncludeTaxDefault, loadTaxRateOptions } from "../../../../../lib/server/lookups";
import { InvoiceForm } from "../../../../../components/features/receivables/invoice-form";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import type { Invoiceable } from "../../../../../lib/receivables-types";

export const metadata = { title: "Create invoice · Operis" };

// Drafts an invoice for what has shipped on this order and not been invoiced yet.
export default async function CreateInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:create")) return <AccessDenied what="creating invoices" />;
  const { id } = await params;
  const res = await load<Invoiceable>(() => getInvoiceableLines(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this order" />;
  const inv = res.data;
  // Nothing billable (stale link, or everything already invoiced): the order page explains why.
  if (!inv.billable) redirect(`/orders/${id}`);

  return (
    <>
      <PageHeader
        title={`Invoice ${inv.salesOrder.orderNumber}`}
        crumbs={[{ label: "Orders", href: "/orders" }, { label: inv.salesOrder.orderNumber, href: `/orders/${id}` }, { label: "Create invoice" }]}
        description={`Bill ${inv.salesOrder.customer.name} for goods already shipped. Everything billable is pre-selected; untick or reduce lines to bill less. This saves a draft — it gets a number when it's issued.`}
      />
      <InvoiceForm mode="create" salesOrderId={id} currency={inv.currency} lines={inv.lines} taxRates={await loadTaxRateOptions(ctx)} pricesIncludeTax={await loadPricesIncludeTaxDefault(ctx)} />
    </>
  );
}
