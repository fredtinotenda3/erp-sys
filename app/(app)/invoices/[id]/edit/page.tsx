import { redirect } from "next/navigation";

import { getInvoice, getInvoiceableLines } from "../../../../../src/server/modules/receivables/invoice-service";
import { loadTaxRateOptions } from "../../../../../lib/server/lookups";
import { InvoiceForm } from "../../../../../components/features/receivables/invoice-form";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import type { Invoiceable, InvoiceView } from "../../../../../lib/receivables-types";

export const metadata = { title: "Edit draft invoice · Operis" };

export default async function EditInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:create")) return <AccessDenied what="editing invoices" />;
  const { id } = await params;
  const res = await load<InvoiceView>(() => getInvoice(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this invoice" />;
  const inv = res.data;
  if (inv.status !== "draft") redirect(`/invoices/${id}`); // only drafts are editable
  const order = inv.salesOrder;
  if (!order) redirect(`/invoices/${id}`); // opening balances come from data import, not edited here

  const billing = await load<Invoiceable>(() => getInvoiceableLines(ctx.session, order.id));
  if (!billing.ok) return <LoadFailure status={billing.status} message={billing.message} what="the order's billing position" />;

  // This draft's own quantities count as "already invoiced" in the order's position; add them back
  // so the form shows what THIS draft may bill (the server does the same by replacing its lines).
  const own = new Map(inv.lines.map((l) => [l.salesOrderLineId, l.quantity]));
  // Quantities have at most 4 decimals; work in integer ten-thousandths so 0.1 + 0.2 stays 0.3.
  const q4 = (v: string | number) => Math.round(Number(v) * 1e4);
  const lines = billing.data.lines.map((l) => {
    const mine = q4(own.get(l.salesOrderLineId) ?? 0);
    return { ...l, invoicedQty: String((q4(l.invoicedQty) - mine) / 1e4), billableQty: String((q4(l.billableQty) + mine) / 1e4) };
  });

  return (
    <>
      <PageHeader
        title="Edit draft invoice"
        crumbs={[{ label: "Invoices", href: "/invoices" }, { label: "Draft invoice", href: `/invoices/${id}` }, { label: "Edit" }]}
        description={`For ${inv.customer.name}, order ${order.orderNumber}.`}
      />
      <InvoiceForm
        mode="edit"
        invoiceId={inv.id}
        salesOrderId={order.id}
        currency={inv.currency}
        lines={lines}
        taxRates={await loadTaxRateOptions(ctx)}
        pricesIncludeTax={inv.pricesIncludeTax}
        initial={{
          quantities: Object.fromEntries(own),
          discounts: Object.fromEntries(inv.lines.map((l) => [l.salesOrderLineId, l.discountPercent])),
          taxes: Object.fromEntries(inv.lines.map((l) => [l.salesOrderLineId, l.taxes.map((t) => t.taxRateId)])),
          customerReference: inv.customerReference,
          notes: inv.notes,
        }}
      />
    </>
  );
}
