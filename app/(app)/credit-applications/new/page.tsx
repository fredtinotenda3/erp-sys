import { getInvoice } from "../../../../src/server/modules/receivables/invoice-service";
import { getCustomerAccount } from "../../../../src/server/modules/receivables/ar-service";
import { ApplyCreditForm } from "../../../../components/features/receivables/customer-credit-forms";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { formatMoney } from "../../../../lib/format";
import { isUuid } from "../../../../lib/validate";
import { getPageContext, load, param } from "../../../../lib/server/page-context";
import type { CustomerAccount, InvoiceView } from "../../../../lib/receivables-types";

export const metadata = { title: "Apply credit · Operis" };

export default async function ApplyCreditPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("credit:apply")) return <AccessDenied what="applying customer credit" />;
  const id = param((await searchParams).sourceInvoiceId);
  if (!id || !isUuid(id)) return <LoadFailure status={404} message="Open an invoice the customer is in credit on and choose Apply credit." what="the invoice" />;
  const src = await load<InvoiceView>(() => getInvoice(ctx.session, id));
  if (!src.ok) return <LoadFailure status={src.status} message={src.message} what="the invoice" />;
  const inv = src.data;
  const acct = await load<CustomerAccount>(() => getCustomerAccount(ctx.session, inv.customer.id));
  if (!acct.ok) return <LoadFailure status={acct.status} message={acct.message} what="the customer's account" />;
  const bal = acct.data.balances.find((b) => b.currency === inv.currency);
  const targets = (bal?.openInvoices ?? []).filter((o) => o.id !== inv.id && o.branchId === inv.branchId).map((o) => ({ id: o.id, invoiceNumber: o.invoiceNumber, outstanding: o.outstanding }));
  const credit = inv.creditBalance ?? "0";
  return (
    <>
      <PageHeader
        title="Apply customer credit"
        crumbs={[{ label: "Invoices", href: "/invoices" }, { label: inv.invoiceNumber ?? "Invoice", href: `/invoices/${inv.id}` }, { label: "Apply credit" }]}
        description={`${inv.customer.name} is ${formatMoney(credit, inv.currency)} in credit on ${inv.invoiceNumber}. Move it onto another invoice they owe; it settles that invoice like a payment.`}
      />
      {Number(credit) > 0 ? (
        <ApplyCreditForm source={{ id: inv.id, invoiceNumber: inv.invoiceNumber ?? "", creditBalance: credit }} targets={targets} currency={inv.currency} />
      ) : (
        <Notice tone="info">This invoice has no credit balance to apply.</Notice>
      )}
    </>
  );
}
