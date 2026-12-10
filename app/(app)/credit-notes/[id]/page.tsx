import Link from "next/link";
import { Ban, Pencil, Send } from "lucide-react";

import { getCreditNote, type CreditNoteView } from "../../../../src/server/modules/receivables/credit-note-service";
import { PostAction } from "../../../../components/features/shared/post-action";
import { PrintButton } from "../../../../components/features/shared/print-button";
import { AttachmentsPanel } from "../../../../components/features/attachments/attachments-panel";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money, Quantity } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { CreditNoteStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, formatDateTimeLocal } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Credit note · Operis" };

export default async function CreditNotePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:read")) return <AccessDenied what="credit notes" />;
  const { id } = await params;
  const res = await load<CreditNoteView>(() => getCreditNote(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this credit note" />;
  const cn = res.data;
  const title = cn.creditNoteNumber ?? "Draft credit note";
  const isDraft = cn.status === "draft";

  return (
    <>
      <PageHeader
        title={<>{title} <CreditNoteStatusBadge status={cn.status} /></>}
        crumbs={[{ label: "Credit notes", href: "/credit-notes" }, { label: title }]}
        meta={<>
          <span>Invoice: <Link href={`/invoices/${cn.invoice.id}`} className="text-primary hover:underline">{cn.invoice.invoiceNumber}</Link></span>
          <span>Customer: {cn.customer.name}</span>
          <span>Branch: {ctx.branchName(cn.branchId)}</span>
          {cn.issueDate ? <span>Issued: {formatDate(cn.issueDate)}</span> : null}
        </>}
        actions={<>
          {isDraft && ctx.can("credit_note:create") ? <Link href={`/credit-notes/${cn.id}/edit`} className={buttonVariants({ variant: "outline" })}><Pencil /> Edit draft</Link> : null}
          {isDraft && ctx.can("credit_note:issue") ? (
            <PostAction
              path={`/api/v1/credit-notes/${cn.id}/issue`}
              label="Issue credit note"
              icon={<Send />}
              title="Issue this credit note?"
              description={<>It gets the next credit-note number, becomes permanent and reduces what {cn.customer.name} owes by <strong><Money amount={cn.total} currency={cn.currency} /></strong>.</>}
              approval={{ entityType: "credit_note", entityId: cn.id }}
            />
          ) : null}
          {cn.status !== "void" && ctx.can("credit_note:void") ? (
            <PostAction
              path={`/api/v1/credit-notes/${cn.id}/void`}
              label="Void"
              icon={<Ban />}
              variant="outline"
              title="Void this credit note?"
              description={cn.status === "issued" ? "The invoice will be owed again by this amount. The credit note keeps its number on record." : "The draft is kept on record and no longer holds any credit."}
              reason={{ field: "reason", label: "Reason", minLength: 5 }}
              confirmLabel="Void credit note"
            />
          ) : null}
          {cn.status === "issued" ? <PrintButton /> : null}
        </>}
      />
      {isDraft ? <Notice tone="info" className="mb-4">A draft doesn&apos;t reduce what is owed yet, but it does hold these amounts so they can&apos;t be credited twice.</Notice> : null}
      {cn.status === "void" ? <Notice tone="warning" className="mb-4">Voided{cn.voidedAt ? ` on ${formatDateTimeLocal(new Date(cn.voidedAt).toISOString())}` : ""}: {cn.voidReason}</Notice> : null}

      <Card className="mb-5 p-4 text-sm"><h2 className="mb-1 font-semibold">Reason</h2><p className="whitespace-pre-wrap">{cn.reason}</p></Card>
      <Card>
        <Table>
          <THead><tr><TH>Invoice line</TH><TH className="text-right">Quantity</TH><TH className="text-right">Unit price</TH><TH className="text-right">Net</TH><TH className="text-right">Tax</TH><TH className="text-right">Total</TH><TH>Stock</TH></tr></THead>
          <TBody>
            {cn.lines.map((l) => (
              <TR key={l.id}>
                <TD><span className="font-medium">{l.invoiceLineNo}. {l.description}</span><span className="block text-xs text-muted-foreground">{l.sku}{Number(l.discountPercent) > 0 ? ` · ${l.discountPercent}% discount` : ""}</span></TD>
                <TD className="text-right"><Quantity value={l.quantity} uom={l.uom} /></TD>
                <TD className="text-right"><Money amount={l.unitPrice} currency={cn.currency} /></TD>
                <TD className="text-right"><Money amount={l.netAmount} currency={cn.currency} /></TD>
                <TD className="text-right">{l.taxes.length === 0 ? <span className="text-muted-foreground">No tax</span> : l.taxes.map((t) => <span key={t.seq} className="block">{t.taxCode} {t.taxPercent}% · <Money amount={t.taxAmount} currency={cn.currency} /></span>)}</TD>
                <TD className="text-right"><Money amount={l.lineTotal} currency={cn.currency} /></TD>
                <TD className="text-xs">
                  {!l.returnToStock ? <span className="text-muted-foreground">Financial only</span> : l.returned.length === 0 ? "Returns to stock when issued" : l.returned.map((x, k) => (
                    <span key={k} className={x.reversed ? "block text-muted-foreground line-through" : "block"}>{x.quantity} {l.uom} back at {x.unitCost} {x.currency}</span>
                  ))}
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
        <dl className="grid justify-end gap-x-6 gap-y-1 border-t border-border px-4 py-3 text-sm sm:grid-cols-[auto_auto]">
          <dt className="text-right text-muted-foreground">Net</dt><dd className="text-right"><Money amount={cn.netTotal} currency={cn.currency} /></dd>
          <dt className="text-right text-muted-foreground">Tax</dt><dd className="text-right"><Money amount={cn.taxTotal} currency={cn.currency} /></dd>
          <dt className="text-right text-muted-foreground">Total credit</dt><dd className="text-right font-semibold"><Money amount={cn.total} currency={cn.currency} /></dd>
        </dl>
      </Card>
      <AttachmentsPanel entityType="credit_note" entityId={cn.id} canUpload={ctx.can("credit_note:create")} />
    </>
  );
}
