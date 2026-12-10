import Link from "next/link";
import { Undo2 } from "lucide-react";
import { buttonVariants } from "../../../../components/ui/button";

import { getPayment } from "../../../../src/server/modules/receivables/payment-service";
import { listInvoices } from "../../../../src/server/modules/receivables/invoice-service";
import { AllocatePaymentAction, VoidPaymentAction } from "../../../../components/features/receivables/receivables-actions";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { PaymentStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, formatDateTimeLocal } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS, type InvoicePage, type PaymentView } from "../../../../lib/receivables-types";

export const metadata = { title: "Payment · Operis" };

export default async function PaymentPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payment:read")) return <AccessDenied what="payments" />;
  const { id } = await params;
  const res = await load<PaymentView>(() => getPayment(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this payment" />;
  const p = res.data;
  const isRecorded = p.status === "recorded";
  const canAllocate = isRecorded && Number(p.unallocated) > 0 && ctx.can("payment:record") && ctx.can("invoice:read");

  // Candidates for "allocate the rest": this customer's open invoices in the same branch and currency.
  const open = canAllocate
    ? await load<InvoicePage>(() => listInvoices(ctx.session, { customerId: p.customer.id, branchId: p.branchId, currency: p.currency, open: true, limit: 100 }))
    : null;
  const candidates = open?.ok
    ? open.data.rows.map((i) => ({ id: i.id, invoiceNumber: i.invoiceNumber ?? "", outstanding: i.outstanding ?? "0", dueDate: i.dueDate ?? "" })).sort((a, b) => a.dueDate.localeCompare(b.dueDate))
    : [];

  return (
    <>
      <PageHeader
        title={<>{p.paymentNumber} <PaymentStatusBadge status={p.status} /></>}
        crumbs={[{ label: "Payments", href: "/payments" }, { label: p.paymentNumber }]}
        meta={<>
          <span>Customer: {ctx.can("customer:read") ? <Link href={`/customers/${p.customer.id}`} className="text-primary hover:underline">{p.customer.name}</Link> : p.customer.name}</span>
          <span>Branch: {ctx.branchName(p.branchId)}</span>
          <span>Received: {formatDate(p.receivedOn)}</span>
          <span>Method: {PAYMENT_METHOD_LABELS[p.method] ?? p.method}</span>
          {p.reference ? <span>Reference: {p.reference}</span> : null}
          <span>Recorded {formatDateTimeLocal(p.createdAt)}</span>
        </>}
        actions={<>
          {isRecorded && Number(p.unallocated) > 0 && ctx.can("refund:record") ? <Link href={`/refunds/new?paymentId=${p.id}`} className={buttonVariants({ variant: "outline" })}><Undo2 /> Refund</Link> : null}
          {canAllocate ? <AllocatePaymentAction paymentId={p.id} currency={p.currency} unallocated={p.unallocated} openInvoices={candidates} /> : null}
          {isRecorded && ctx.can("payment:void") ? <VoidPaymentAction paymentId={p.id} /> : null}
        </>}
      />

      {p.status === "void" ? <Notice tone="warning" className="mb-4">This payment was voided{p.voidedAt ? ` on ${formatDateTimeLocal(p.voidedAt)}` : ""}: {p.voidReason}. Its allocations no longer count, so the invoices it paid are outstanding again.</Notice> : null}

      <Card className="mb-5">
        <dl className="grid gap-x-6 gap-y-1 p-4 text-sm sm:grid-cols-3">
          <div><dt className="text-muted-foreground">Amount</dt><dd className="text-lg font-semibold"><Money amount={p.amount} currency={p.currency} /></dd></div>
          <div><dt className="text-muted-foreground">Applied to invoices</dt><dd className="text-lg"><Money amount={p.allocated} currency={p.currency} /></dd></div>
          <div><dt className="text-muted-foreground">Left on account</dt><dd className="text-lg"><Money amount={p.unallocated} currency={p.currency} /></dd></div>
        </dl>
        {p.notes ? <p className="whitespace-pre-wrap border-t border-border px-4 py-3 text-sm">{p.notes}</p> : null}
      </Card>

      {p.allocations ? (
        <section aria-labelledby="alloc-h">
          <h2 id="alloc-h" className="mb-2 text-sm font-semibold">Applied to</h2>
          {p.allocations.length === 0 ? (
            <Card className="p-4 text-sm text-muted-foreground">This payment hasn&apos;t been applied to any invoice yet.</Card>
          ) : (
            <Card>
              <Table>
                <THead><tr><TH>Invoice</TH><TH>Applied on</TH><TH className="text-right">Amount</TH></tr></THead>
                <TBody>
                  {p.allocations.map((a) => (
                    <TR key={a.id} className={a.counts ? undefined : "text-muted-foreground line-through"}>
                      <TD><Link href={`/invoices/${a.invoiceId}`} className="font-medium text-primary hover:underline">{a.invoiceNumber}</Link></TD>
                      <TD>{formatDateTimeLocal(a.createdAt)}</TD>
                      <TD className="text-right"><Money amount={a.amount} currency={p.currency} /></TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Card>
          )}
        </section>
      ) : null}
      {p.refunds.length > 0 ? (
        <section aria-labelledby="refunds-h" className="mt-5">
          <h2 id="refunds-h" className="mb-2 text-sm font-semibold">Refunded out of this payment</h2>
          <Card>
            <Table>
              <THead><tr><TH>Refund</TH><TH>Refunded</TH><TH className="text-right">Amount</TH></tr></THead>
              <TBody>
                {p.refunds.map((f) => (
                  <TR key={f.id}>
                    <TD><Link href={`/refunds/${f.id}`} className="font-medium text-primary hover:underline">{f.refundNumber}</Link></TD>
                    <TD>{f.refundedOn ? formatDate(f.refundedOn) : "—"}</TD>
                    <TD className="text-right"><Money amount={f.amount} currency={p.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        </section>
      ) : null}
    </>
  );
}
