import Link from "next/link";
import { Ban, BookOpen, CheckCheck, FileMinus, HandCoins, Pencil } from "lucide-react";

import { getBill, type BillView } from "../../../../../src/server/modules/payables/supplier-invoice-service";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { buttonVariants } from "../../../../../components/ui/button";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { BillStatusBadge, DebitNoteStatusBadge, InvoiceOverdueBadge, PaymentStateBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS } from "../../../../../lib/receivables-types";

export const metadata = { title: "Bill · Operis" };

export default async function BillPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="supplier bills" />;
  const { id } = await params;
  const res = await load<BillView>(() => getBill(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this bill" />;
  const b = res.data;
  const title = b.billNumber ?? "Draft bill";
  const owes = b.outstanding !== null && Number(b.outstanding) > 0;
  return (
    <>
      <PageHeader
        title={<>{title} <BillStatusBadge status={b.status} /> {b.paymentState ? <PaymentStateBadge state={b.paymentState} /> : null} {b.overdue ? <InvoiceOverdueBadge days={b.daysOverdue} /> : null}</>}
        crumbs={[{ label: "Bills", href: "/payables/bills" }, { label: title }]}
        meta={<>
          <span>Supplier: {ctx.can("supplier:read") ? <Link href={`/suppliers/${b.supplier.id}`} className="text-primary hover:underline">{b.supplier.name}</Link> : b.supplier.name}</span>
          <span>Their invoice: {b.supplierReference}</span>
          {b.purchaseOrder ? <span>PO: <Link href={`/purchasing/orders/${b.purchaseOrder.id}`} className="text-primary hover:underline">{b.purchaseOrder.poNumber}</Link></span> : b.isOpeningBalance ? <span>Opening balance (imported)</span> : null}
          <span>Branch: {ctx.branchName(b.branchId)}</span>
          {b.invoiceDate ? <span>Dated: {formatDate(b.invoiceDate)}</span> : null}
          {b.dueDate ? <span>Due: {formatDate(b.dueDate)}</span> : null}
        </>}
        actions={<>
          {b.status === "draft" && !b.isOpeningBalance && ctx.can("bill:create") ? <Link href={`/payables/bills/${b.id}/edit`} className={buttonVariants({ variant: "outline" })}><Pencil /> Edit draft</Link> : null}
          {b.status === "draft" && ctx.can("bill:post") ? (
            <PostAction path={`/api/v1/payables/bills/${b.id}/post`} label="Post bill" icon={<CheckCheck />} title="Post this bill?"
              description={<>It gets the next bill number, becomes payable (<strong><Money amount={b.total} currency={b.currency} /></strong>) and is posted to the ledger. A posted bill can&apos;t be edited — correct it with a debit note.</>}
              approval={{ entityType: "supplier_invoice", entityId: b.id }} />
          ) : null}
          {b.status === "posted" && owes && ctx.can("supplier_payment:record") ? <Link href={`/payables/payments/new?supplierId=${b.supplier.id}&currency=${b.currency}&branchId=${b.branchId}&amount=${b.outstanding}`} className={buttonVariants()}><HandCoins /> Pay</Link> : null}
          {b.status === "posted" && ctx.can("debit_note:create") ? <Link href={`/payables/debit-notes/new?billId=${b.id}`} className={buttonVariants({ variant: "outline" })}><FileMinus /> Debit note</Link> : null}
          {b.status === "posted" && b.billNumber && ctx.can("gl:read") ? <Link href={`/ledger/journals?q=${b.billNumber}`} className={buttonVariants({ variant: "ghost" })}><BookOpen /> Ledger</Link> : null}
          {b.status !== "void" && ctx.can("bill:void") ? (
            <PostAction path={`/api/v1/payables/bills/${b.id}/void`} label="Void" icon={<Ban />} variant="outline" title="Void this bill?"
              description={b.status === "posted" ? "Only for a bill entered by mistake (e.g. a duplicate). Payments and debit notes against it must be voided first. The ledger posting is reversed." : "The draft is kept on record."}
              reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Void bill" />
          ) : null}
        </>}
      />
      {b.status === "void" ? <Notice tone="warning" className="mb-4">Voided: {b.voidReason}</Notice> : null}
      {b.supplierOwes && Number(b.supplierOwes) > 0 ? <Notice tone="info" className="mb-4">Debit notes and payments exceed this bill: the supplier owes you <Money amount={b.supplierOwes} currency={b.currency} />.</Notice> : null}
      <Card className="mb-4">
        <Table>
          <THead><tr><TH>#</TH><TH>Description</TH><TH className="text-right">Qty</TH><TH className="text-right">Unit price</TH><TH className="text-right">Net</TH><TH>Tax</TH><TH className="text-right">Total</TH><TH>Account</TH></tr></THead>
          <TBody>
            {b.lines.map((l) => (
              <TR key={l.id}>
                <TD>{l.lineNo}</TD>
                <TD><span className="font-medium">{l.description}</span>{l.sku ? <span className="block text-xs text-muted-foreground">{l.sku}{l.poLineNo ? ` · PO line ${l.poLineNo}` : ""}</span> : null}</TD>
                <TD className="text-right">{l.quantity}{l.uom ? ` ${l.uom}` : ""}</TD>
                <TD className="text-right"><Money amount={l.unitPrice} currency={b.currency} />{l.poUnitPrice && l.poUnitPrice !== l.unitPrice ? <span className="block text-xs text-amber-700">PO: {l.poUnitPrice}</span> : null}</TD>
                <TD className="text-right"><Money amount={l.netAmount} currency={b.currency} /></TD>
                <TD>{l.taxCode ? `${l.taxCode} ${l.taxPercent}%` : <span className="text-muted-foreground">None</span>}</TD>
                <TD className="text-right"><Money amount={l.lineTotal} currency={b.currency} /></TD>
                <TD>{l.account ? `${l.account.code} · ${l.account.name}` : <span className="text-muted-foreground">Purchases</span>}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
        <dl className="ml-auto grid max-w-sm grid-cols-2 gap-x-6 gap-y-1 border-t border-border p-4 text-sm">
          {b.pricesIncludeTax ? <p className="col-span-2 text-right text-xs text-muted-foreground">Prices include tax.</p> : null}
          <dt className="text-right text-muted-foreground">Net</dt><dd className="text-right"><Money amount={b.netTotal} currency={b.currency} /></dd>
          <dt className="text-right text-muted-foreground">Tax</dt><dd className="text-right"><Money amount={b.taxTotal} currency={b.currency} /></dd>
          <dt className="text-right font-medium">Total</dt><dd className="text-right font-semibold"><Money amount={b.total} currency={b.currency} /></dd>
          {b.status === "posted" ? <>
            <dt className="text-right text-muted-foreground">Debited</dt><dd className="text-right">−<Money amount={b.debited!} currency={b.currency} /></dd>
            <dt className="text-right text-muted-foreground">Paid</dt><dd className="text-right">−<Money amount={b.paid!} currency={b.currency} /></dd>
            <dt className="text-right font-medium">Outstanding</dt><dd className="text-right font-semibold"><Money amount={b.outstanding!} currency={b.currency} /></dd>
          </> : null}
        </dl>
      </Card>
      {b.debitNotes.length ? (
        <section className="mb-4"><h2 className="mb-2 text-sm font-semibold">Debit notes</h2>
          <Card><Table><THead><tr><TH>Debit note</TH><TH>Status</TH><TH>Issued</TH><TH className="text-right">Total</TH></tr></THead><TBody>
            {b.debitNotes.map((n) => <TR key={n.id}><TD><Link href={`/payables/debit-notes/${n.id}`} className="text-primary hover:underline">{n.debitNoteNumber ?? "Draft"}</Link></TD><TD><DebitNoteStatusBadge status={n.status} /></TD><TD>{n.issueDate ? formatDate(n.issueDate) : "—"}</TD><TD className="text-right"><Money amount={n.total} currency={b.currency} /></TD></TR>)}
          </TBody></Table></Card>
        </section>
      ) : null}
      <section><h2 className="mb-2 text-sm font-semibold">Payments applied</h2>
        {b.payments.length === 0 ? <Card className="p-4 text-sm text-muted-foreground">No payments have been allocated to this bill.</Card> : (
          <Card><Table><THead><tr><TH>Payment</TH><TH>Paid on</TH><TH>Method</TH><TH className="text-right">Amount</TH><TH>Counts</TH></tr></THead><TBody>
            {b.payments.map((p) => <TR key={p.allocationId}><TD><Link href={`/payables/payments/${p.paymentId}`} className="text-primary hover:underline">{p.paymentNumber ?? "Draft"}</Link></TD><TD>{p.paidOn ? formatDate(p.paidOn) : "—"}</TD><TD>{PAYMENT_METHOD_LABELS[p.method] ?? p.method}</TD><TD className="text-right"><Money amount={p.amount} currency={b.currency} /></TD><TD>{p.counts ? "Yes" : "No (payment void)"}</TD></TR>)}
          </TBody></Table></Card>
        )}
      </section>
    </>
  );
}
