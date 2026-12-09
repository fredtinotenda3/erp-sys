import { Fragment } from "react";
import Link from "next/link";
import { FileMinus, HandCoins, Pencil } from "lucide-react";

import { getInvoice } from "../../../../src/server/modules/receivables/invoice-service";
import { IssueInvoiceAction, VoidInvoiceAction } from "../../../../components/features/receivables/receivables-actions";
import { PrintButton } from "../../../../components/features/shared/print-button";
import { AttachmentsPanel } from "../../../../components/features/attachments/attachments-panel";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money, Quantity } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { InvoiceOverdueBadge, InvoiceStatusBadge, PaymentStateBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, formatDateTimeLocal } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS, type InvoiceView } from "../../../../lib/receivables-types";

export const metadata = { title: "Invoice · Operis" };

export default async function InvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:read")) return <AccessDenied what="invoices" />;
  const { id } = await params;
  const res = await load<InvoiceView>(() => getInvoice(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this invoice" />;
  const inv = res.data;
  const title = inv.invoiceNumber ?? "Draft invoice";
  const isDraft = inv.status === "draft";
  const isIssued = inv.status === "issued";
  const canTakePayment = isIssued && inv.outstanding !== null && Number(inv.outstanding) > 0 && ctx.can("payment:record");

  return (
    <>
      <PageHeader
        title={<>{title} <InvoiceStatusBadge status={inv.status} /> {inv.paymentState ? <PaymentStateBadge state={inv.paymentState} /> : null} {inv.overdue ? <InvoiceOverdueBadge days={inv.daysOverdue} /> : null}</>}
        crumbs={[{ label: "Invoices", href: "/invoices" }, { label: title }]}
        meta={<>
          <span>Customer: {ctx.can("customer:read") ? <Link href={`/customers/${inv.customer.id}`} className="text-primary hover:underline">{inv.customer.name}</Link> : inv.customer.name}</span>
          <span>Order: {ctx.can("sales_order:read") ? <Link href={`/orders/${inv.salesOrder.id}`} className="text-primary hover:underline">{inv.salesOrder.orderNumber}</Link> : inv.salesOrder.orderNumber}</span>
          <span>Branch: {ctx.branchName(inv.branchId)}</span>
          {inv.issueDate ? <span>Issued: {formatDate(inv.issueDate)}</span> : null}
          {inv.dueDate ? <span>Due: {formatDate(inv.dueDate)}</span> : null}
          {inv.customerReference ? <span>Customer ref: {inv.customerReference}</span> : null}
        </>}
        actions={<>
          {isDraft && ctx.can("invoice:create") ? <Link href={`/invoices/${inv.id}/edit`} className={buttonVariants({ variant: "outline" })}><Pencil /> Edit draft</Link> : null}
          {isDraft && ctx.can("invoice:issue") ? <IssueInvoiceAction invoiceId={inv.id} total={inv.total} currency={inv.currency} /> : null}
          {canTakePayment ? <Link href={`/payments/new?customerId=${inv.customer.id}`} className={buttonVariants()}><HandCoins /> Record payment</Link> : null}
          {isIssued && ctx.can("credit_note:create") ? <Link href={`/credit-notes/new?invoiceId=${inv.id}`} className={buttonVariants({ variant: "outline" })}><FileMinus /> Credit</Link> : null}
          {(isDraft || isIssued) && ctx.can("invoice:void") ? <VoidInvoiceAction invoiceId={inv.id} issued={isIssued} /> : null}
          {isIssued ? <PrintButton /> : null}
        </>}
      />

      {isDraft ? (
        <Notice tone="info" className="mb-4">
          This is a draft: it has no number and isn&apos;t owed yet, but it does reserve these shipped quantities so they can&apos;t be invoiced twice.
          {ctx.can("invoice:issue") ? " Issue it to make it final." : " Someone with permission to issue invoices (Owner or Finance) must issue it."}
        </Notice>
      ) : null}
      {inv.status === "void" ? <Notice tone="warning" className="mb-4">This invoice was voided{inv.voidedAt ? ` on ${formatDateTimeLocal(inv.voidedAt)}` : ""}: {inv.voidReason}. It is kept on record but nothing is owed on it.</Notice> : null}

      <Card className="mb-5">
        <Table>
          <THead>
            <tr><TH className="w-12">#</TH><TH>Description</TH><TH className="text-right">Quantity</TH><TH className="text-right">Unit price</TH><TH className="text-right">Discount</TH><TH className="text-right">Net</TH><TH className="text-right">Tax</TH><TH className="text-right">Total</TH></tr>
          </THead>
          <TBody>
            {inv.lines.map((l) => (
              <TR key={l.id}>
                <TD className="text-muted-foreground">{l.lineNo}</TD>
                <TD><span className="font-medium">{l.description}</span><span className="block text-xs text-muted-foreground">{l.sku}</span></TD>
                <TD className="text-right"><Quantity value={l.quantity} uom={l.uom} /></TD>
                <TD className="text-right"><Money amount={l.unitPrice} currency={inv.currency} /></TD>
                <TD className="text-right">{Number(l.discountPercent) > 0 ? <>{l.discountPercent}%<span className="block text-xs text-muted-foreground">−<Money amount={l.discountAmount} currency={inv.currency} /></span></> : <span className="text-muted-foreground">—</span>}</TD>
                <TD className="text-right"><Money amount={l.netAmount} currency={inv.currency} /></TD>
                <TD className="text-right">{l.taxCode ? <>{l.taxCode} {l.taxPercent}%<span className="block text-xs"><Money amount={l.taxAmount} currency={inv.currency} /></span></> : <span className="text-muted-foreground">No tax</span>}</TD>
                <TD className="text-right"><Money amount={l.lineTotal} currency={inv.currency} /></TD>
              </TR>
            ))}
          </TBody>
        </Table>
        <dl className="grid justify-end gap-x-6 gap-y-1 border-t border-border px-4 py-3 text-sm sm:grid-cols-[auto_auto]">
          <dt className="text-right text-muted-foreground">Subtotal</dt><dd className="text-right"><Money amount={inv.subtotal} currency={inv.currency} /></dd>
          {Number(inv.discountTotal) > 0 ? <><dt className="text-right text-muted-foreground">Discounts</dt><dd className="text-right">−<Money amount={inv.discountTotal} currency={inv.currency} /></dd></> : null}
          <dt className="text-right text-muted-foreground">Net</dt><dd className="text-right"><Money amount={inv.netTotal} currency={inv.currency} /></dd>
          {inv.taxSummary.filter((t) => t.taxCode).map((t) => (
            <Fragment key={`${t.taxCode}-${t.taxPercent}`}><dt className="text-right text-muted-foreground">{t.taxCode} {t.taxPercent}% on <Money amount={t.taxableAmount} currency={inv.currency} /></dt><dd className="text-right"><Money amount={t.taxAmount} currency={inv.currency} /></dd></Fragment>
          ))}
          <dt className="text-right text-muted-foreground">Total</dt><dd className="text-right font-semibold"><Money amount={inv.total} currency={inv.currency} /></dd>
          {inv.credited !== null && Number(inv.credited) > 0 ? <><dt className="text-right text-muted-foreground">Credited</dt><dd className="text-right">−<Money amount={inv.credited} currency={inv.currency} /></dd></> : null}
          {inv.paid !== null ? <><dt className="text-right text-muted-foreground">Paid</dt><dd className="text-right"><Money amount={inv.paid} currency={inv.currency} /></dd></> : null}
          {inv.outstanding !== null ? <><dt className="text-right text-muted-foreground">Outstanding</dt><dd className="text-right font-semibold"><Money amount={inv.outstanding} currency={inv.currency} /></dd></> : null}
          {inv.creditBalance !== null && Number(inv.creditBalance) > 0 ? <><dt className="text-right text-muted-foreground">Customer in credit</dt><dd className="text-right font-semibold"><Money amount={inv.creditBalance} currency={inv.currency} /></dd></> : null}
        </dl>
      </Card>

      {inv.creditNotes.length > 0 ? (
        <section aria-labelledby="credits-h" className="mb-5" data-print-hide>
          <h2 id="credits-h" className="mb-2 text-sm font-semibold">Credit notes</h2>
          <Card>
            <Table>
              <THead><tr><TH>Credit note</TH><TH>Status</TH><TH>Issued</TH><TH className="text-right">Total</TH></tr></THead>
              <TBody>
                {inv.creditNotes.map((c) => (
                  <TR key={c.id} className={c.status === "void" ? "text-muted-foreground line-through" : undefined}>
                    <TD><Link href={`/credit-notes/${c.id}`} className="font-medium text-primary hover:underline">{c.creditNoteNumber ?? "Draft"}</Link></TD>
                    <TD className="no-underline">{c.status === "draft" ? "Draft — not counted yet" : c.status === "issued" ? "Issued" : "Void"}</TD>
                    <TD>{c.issueDate ? formatDate(c.issueDate) : "—"}</TD>
                    <TD className="text-right"><Money amount={c.total} currency={inv.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
        </section>
      ) : null}

      {inv.notes ? <Card className="mb-5 p-4 text-sm"><h2 className="mb-1 font-semibold">Notes</h2><p className="whitespace-pre-wrap">{inv.notes}</p></Card> : null}

      {inv.payments && inv.status !== "draft" ? (
        <section aria-labelledby="payments-h" data-print-hide>
          <h2 id="payments-h" className="mb-2 text-sm font-semibold">Payments applied</h2>
          {inv.payments.length === 0 ? (
            <Card className="p-4 text-sm text-muted-foreground">No payments have been applied to this invoice.</Card>
          ) : (
            <Card>
              <Table>
                <THead><tr><TH>Receipt</TH><TH>Received</TH><TH>Method</TH><TH className="text-right">Applied</TH><TH>Counts</TH></tr></THead>
                <TBody>
                  {inv.payments.map((p) => (
                    <TR key={p.allocationId} className={p.counts ? undefined : "text-muted-foreground line-through"}>
                      <TD><Link href={`/payments/${p.paymentId}`} className="font-medium text-primary hover:underline">{p.paymentNumber}</Link></TD>
                      <TD>{formatDate(p.receivedOn)}</TD>
                      <TD>{PAYMENT_METHOD_LABELS[p.method] ?? p.method}</TD>
                      <TD className="text-right"><Money amount={p.amount} currency={inv.currency} /></TD>
                      <TD className="no-underline">{p.counts ? "Yes" : "No — payment voided"}</TD>
                    </TR>
                  ))}
                </TBody>
              </Table>
            </Card>
          )}
        </section>
      ) : null}

      <AttachmentsPanel entityType="invoice" entityId={inv.id} canUpload={ctx.can("invoice:create")} />
    </>
  );
}
