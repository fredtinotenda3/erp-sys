import Link from "next/link";
import { Ban, CheckCheck } from "lucide-react";

import { getDebitNote, type DebitNoteView } from "../../../../../src/server/modules/payables/debit-note-service";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { DebitNoteStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";

export const metadata = { title: "Debit note · Operis" };

export default async function DebitNotePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="debit notes" />;
  const { id } = await params;
  const res = await load<DebitNoteView>(() => getDebitNote(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this debit note" />;
  const n = res.data;
  const title = n.debitNoteNumber ?? "Draft debit note";
  return (
    <>
      <PageHeader
        title={<>{title} <DebitNoteStatusBadge status={n.status} /></>}
        crumbs={[{ label: "Debit notes", href: "/payables/debit-notes" }, { label: title }]}
        meta={<>
          <span>Supplier: {n.supplier.name}</span>
          <span>Bill: <Link href={`/payables/bills/${n.bill.id}`} className="text-primary hover:underline">{n.bill.billNumber}</Link> ({n.bill.supplierReference})</span>
          {n.supplierReference ? <span>Their credit note: {n.supplierReference}</span> : null}
          {n.issueDate ? <span>Issued: {formatDate(n.issueDate)}</span> : null}
        </>}
        actions={<>
          {n.status === "draft" && ctx.can("debit_note:issue") ? <PostAction path={`/api/v1/payables/debit-notes/${n.id}/issue`} label="Issue" icon={<CheckCheck />} title="Issue this debit note?" description={<>It gets the next debit note number and reduces what you owe on {n.bill.billNumber} by <strong><Money amount={n.total} currency={n.currency} /></strong>.</>} /> : null}
          {n.status !== "void" && ctx.can("debit_note:void") ? <PostAction path={`/api/v1/payables/debit-notes/${n.id}/void`} label="Void" icon={<Ban />} variant="outline" title="Void this debit note?" description="What you owe on the bill goes back up; the ledger posting is reversed." reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Void debit note" /> : null}
        </>}
      />
      {n.status === "void" ? <Notice tone="warning" className="mb-4">Voided: {n.voidReason}</Notice> : null}
      <p className="mb-3 text-sm"><span className="text-muted-foreground">Reason:</span> {n.reason}</p>
      <Card>
        <Table>
          <THead><tr><TH>Bill line</TH><TH className="text-right">Qty</TH><TH className="text-right">Unit price</TH><TH className="text-right">Net</TH><TH>Tax</TH><TH className="text-right">Total</TH></tr></THead>
          <TBody>{n.lines.map((l) => (
            <TR key={l.id}><TD>{l.billLineNo}. {l.description}</TD><TD className="text-right">{l.quantity}</TD><TD className="text-right"><Money amount={l.unitPrice} currency={n.currency} />{l.unitPrice !== l.billUnitPrice ? <span className="block text-xs text-muted-foreground">bill: {l.billUnitPrice}</span> : null}</TD><TD className="text-right"><Money amount={l.netAmount} currency={n.currency} /></TD><TD>{l.taxCode ? `${l.taxCode} ${l.taxPercent}%` : "None"}</TD><TD className="text-right"><Money amount={l.lineTotal} currency={n.currency} /></TD></TR>
          ))}</TBody>
        </Table>
        <div className="border-t border-border p-4 text-right text-sm font-semibold">Total <Money amount={n.total} currency={n.currency} /></div>
      </Card>
    </>
  );
}
