import { getInvoice } from "../../../../src/server/modules/receivables/invoice-service";
import { loadBankAccountOptions } from "../../../../lib/server/lookups";
import { getPayment } from "../../../../src/server/modules/receivables/payment-service";
import { NewRefundForm } from "../../../../components/features/receivables/customer-credit-forms";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { isUuid } from "../../../../lib/validate";
import { getPageContext, load, param } from "../../../../lib/server/page-context";
import type { InvoiceView, PaymentView } from "../../../../lib/receivables-types";

export const metadata = { title: "New refund · Operis" };

export default async function NewRefundPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("refund:record")) return <AccessDenied what="refunds" />;
  const sp = await searchParams;
  const paymentId = param(sp.paymentId);
  const invoiceId = param(sp.invoiceId);
  let source: { paymentId?: string; invoiceId?: string; label: string } | null = null;
  let currency = "";
  let available = "0";
  let customer = "";
  if (paymentId && isUuid(paymentId)) {
    const p = await load<PaymentView>(() => getPayment(ctx.session, paymentId));
    if (!p.ok) return <LoadFailure status={p.status} message={p.message} what="the payment" />;
    source = { paymentId, label: `payment ${p.data.paymentNumber}` };
    currency = p.data.currency;
    available = p.data.unallocated;
    customer = p.data.customer.name;
  } else if (invoiceId && isUuid(invoiceId)) {
    const i = await load<InvoiceView>(() => getInvoice(ctx.session, invoiceId));
    if (!i.ok) return <LoadFailure status={i.status} message={i.message} what="the invoice" />;
    source = { invoiceId, label: `the credit on ${i.data.invoiceNumber}` };
    currency = i.data.currency;
    available = i.data.creditBalance ?? "0";
    customer = i.data.customer.name;
  }
  if (!source) return <LoadFailure status={404} message="Start a refund from a payment with unallocated cash or an invoice in credit." what="the refund source" />;
  return (
    <>
      <PageHeader title="New refund" crumbs={[{ label: "Refunds", href: "/refunds" }, { label: "New" }]} description={`Money paid back to ${customer}. It is saved as a draft; recording it numbers it and takes the money off the customer's credit.`} />
      {Number(available) > 0 ? <NewRefundForm source={source} currency={currency} available={available} bankAccounts={await loadBankAccountOptions(ctx)} /> : <Notice tone="info">Nothing is available to refund from {source.label}.</Notice>}
    </>
  );
}
