import Link from "next/link";
import { Ban, Check, Play, Undo2 } from "lucide-react";

import { getPaymentRun, type PaymentRunView } from "../../../../../src/server/modules/payables/payment-run-service";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { PaymentRunStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, humanize } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";

export const metadata = { title: "Payment run · Operis" };

export default async function PaymentRunPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="payment runs" />;
  const { id } = await params;
  const res = await load<PaymentRunView>(() => getPaymentRun(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this payment run" />;
  const r = res.data;
  const mine = r.createdById === ctx.session.userId;
  const nothingPaid = r.lines.every((l) => !l.payment);
  return (
    <>
      <PageHeader
        title={<span className="flex items-center gap-2">{r.runNumber} <PaymentRunStatusBadge status={r.status} /></span>}
        crumbs={[{ label: "Payment runs", href: "/payables/payment-runs" }, { label: r.runNumber }]}
        meta={<>
          <span>{ctx.branchName(r.branchId)}</span><span>Pay date {formatDate(r.payDate)}</span><span>{humanize(r.method)}{r.bankAccount ? ` from ${r.bankAccount.name}` : ""}</span>
          <span>Total <Money amount={r.total} currency={r.currency} /></span><span>{r.lines.length} bills · {r.supplierCount} suppliers</span>
        </>}
        actions={<>
          {r.status === "draft" && ctx.can("payment_run:approve") && !mine ? <PostAction path={`/api/v1/payables/payment-runs/${r.id}/approve`} label="Approve" icon={<Check />} title={`Approve ${r.runNumber}?`} description="Balances are checked again; nothing is paid until the run is executed." confirmLabel="Approve" /> : null}
          {r.status === "approved" && ctx.can("payment_run:approve") ? <PostAction path={`/api/v1/payables/payment-runs/${r.id}/execute`} label="Execute" icon={<Play />} title={`Pay ${r.supplierCount} suppliers?`} description="One supplier payment per supplier is recorded and posted, allocated to its bills. Bills paid meanwhile are skipped." confirmLabel="Execute" /> : null}
          {r.status === "approved" && nothingPaid && ctx.can("payment_run:prepare") ? <PostAction path={`/api/v1/payables/payment-runs/${r.id}/status`} label="Back to draft" icon={<Undo2 />} variant="outline" title="Return to draft for changes?" extraBody={{ action: "revise" }} reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Return to draft" /> : null}
          {(r.status === "draft" || r.status === "approved") && nothingPaid && ctx.can("payment_run:prepare") ? <PostAction path={`/api/v1/payables/payment-runs/${r.id}/status`} label="Cancel" icon={<Ban />} variant="outline" title="Cancel this run?" extraBody={{ action: "cancel" }} reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Cancel run" /> : null}
        </>}
      />
      {r.status === "draft" && mine ? <Notice tone="info" className="mb-4">Waiting for approval by someone other than you.</Notice> : null}
      {r.status === "cancelled" ? <Notice tone="warning" className="mb-4">Cancelled: {r.cancelledReason}</Notice> : null}
      <Card><Table>
        <THead><tr><TH>Supplier</TH><TH>Bill</TH><TH>Due</TH><TH className="text-right">To pay</TH><TH className="text-right">Open now</TH><TH>Payment</TH><TH>Outcome</TH></tr></THead>
        <TBody>{r.lines.map((l) => (
          <TR key={l.id}>
            <TD>{l.supplier}</TD>
            <TD><Link className="text-primary hover:underline" href={`/payables/bills/${l.supplierInvoiceId}`}>{l.billNumber}</Link> <span className="text-muted-foreground">({l.supplierReference})</span></TD>
            <TD>{l.dueDate ? formatDate(l.dueDate) : "—"}</TD>
            <TD className="text-right"><Money amount={l.amount} currency={r.currency} /></TD>
            <TD className="text-right"><Money amount={l.openBalance} currency={r.currency} /></TD>
            <TD>{l.payment ? <Link className="text-primary hover:underline" href={`/payables/payments/${l.payment.id}`}>{l.payment.paymentNumber ?? "draft"}</Link> : "—"}</TD>
            <TD>{l.outcome ?? "—"}</TD>
          </TR>
        ))}</TBody>
      </Table></Card>
    </>
  );
}
