import Link from "next/link";
import { Ban, Check, Pencil, Send, Undo2, X } from "lucide-react";

import { getRequisition, type RequisitionView } from "../../../../../src/server/modules/purchasing/requisition-service";
import { ConvertRequisitionForm } from "../../../../../components/features/purchasing/requisition-forms";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { buttonVariants } from "../../../../../components/ui/button";
import { Card } from "../../../../../components/ui/card";
import { Notice } from "../../../../../components/ui/notice";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { RequisitionStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, humanize } from "../../../../../lib/format";
import { getPageContext, load } from "../../../../../lib/server/page-context";
import { loadCurrencies, loadSuppliers } from "../../../../../lib/server/lookups";

export const metadata = { title: "Requisition · Operis" };

export default async function RequisitionPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("requisition:read")) return <AccessDenied what="purchase requisitions" />;
  const { id } = await params;
  const res = await load<RequisitionView>(() => getRequisition(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this requisition" />;
  const r = res.data;
  const mine = r.requestedBy?.id === ctx.session.userId;
  const canDecide = ctx.can("requisition:approve") && !mine && r.status === "submitted";
  const approver = ctx.can("requisition:approve");
  const open = r.lines.filter((l) => Number(l.remainingQuantity) > 0);
  const canConvert = r.status === "approved" && ctx.can("purchase_order:create") && open.length > 0;
  const [suppliers, currencies] = canConvert ? await Promise.all([loadSuppliers(ctx), loadCurrencies()]) : [null, []];
  return (
    <>
      <PageHeader
        title={<>{r.requisitionNumber} <RequisitionStatusBadge status={r.status} /></>}
        crumbs={[{ label: "Requisitions", href: "/purchasing/requisitions" }, { label: r.requisitionNumber }]}
        meta={<>
          <span>Branch: {ctx.branchName(r.branchId)}</span>
          <span>Requested by {r.requestedBy?.name ?? "—"}</span>
          {r.neededBy ? <span>Needed by {formatDate(r.neededBy)}</span> : null}
          {r.estimatedTotals.map((t) => <span key={t.currency}>Estimate <Money amount={t.amount} currency={t.currency} /></span>)}
          {r.linesWithoutEstimate ? <span>{r.linesWithoutEstimate} line(s) without an estimate</span> : null}
          {r.orderState ? <span>{humanize(r.orderState)}</span> : null}
        </>}
        actions={<>
          {mine && r.status === "draft" ? <Link href={`/purchasing/requisitions/${r.id}/edit`} className={buttonVariants({ variant: "outline" })}><Pencil /> Edit</Link> : null}
          {mine && r.status === "draft" ? <PostAction path={`/api/v1/requisitions/${r.id}/submit`} label="Submit for approval" icon={<Send />} title="Submit for approval?" description="It can't be edited while it waits; withdraw it to make changes." confirmLabel="Submit" /> : null}
          {mine && r.status === "submitted" ? <PostAction path={`/api/v1/requisitions/${r.id}/withdraw`} label="Withdraw" icon={<Undo2 />} variant="outline" title="Withdraw to draft?" confirmLabel="Withdraw" /> : null}
          {canDecide ? <PostAction path={`/api/v1/requisitions/${r.id}/decision`} label="Approve" icon={<Check />} title={`Approve ${r.requisitionNumber}?`} description="Its lines can then be ordered from suppliers." extraBody={{ decision: "approve" }} reason={{ field: "note", label: "Note (optional)", minLength: 0 }} confirmLabel="Approve" /> : null}
          {canDecide ? <PostAction path={`/api/v1/requisitions/${r.id}/decision`} label="Reject" icon={<X />} variant="outline" title={`Reject ${r.requisitionNumber}?`} extraBody={{ decision: "reject" }} reason={{ field: "note", label: "Reason", minLength: 5 }} confirmLabel="Reject" /> : null}
          {(r.status === "approved" ? approver : (r.status === "draft" || r.status === "submitted") && (mine || approver)) ? <PostAction path={`/api/v1/requisitions/${r.id}/cancel`} label="Cancel" icon={<Ban />} variant="outline" title="Cancel this requisition?" description={r.status === "approved" ? "Purchase orders already placed are not affected; what is not yet ordered won't be." : undefined} reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Cancel requisition" /> : null}
        </>}
      />
      <p className="mb-4 text-sm">{r.purpose}</p>
      {mine && r.status === "submitted" ? <Notice tone="info" className="mb-4">Waiting for approval by someone other than you.</Notice> : null}
      {r.status === "rejected" ? <Notice tone="warning" className="mb-4">Rejected: {r.decisionNote}</Notice> : null}
      {r.status === "cancelled" ? <Notice tone="warning" className="mb-4">Cancelled: {r.cancelledReason}</Notice> : null}
      {r.status === "approved" && r.decidedBy ? <Notice tone="success" className="mb-4">Approved by {r.decidedBy.name ?? "—"}{r.decisionNote ? `: ${r.decisionNote}` : ""}</Notice> : null}

      <Card className="mb-6"><Table>
        <THead><tr><TH>#</TH><TH>Item</TH><TH className="text-right">Quantity</TH><TH>Needed by</TH><TH className="text-right">Est. unit price</TH><TH className="text-right">Ordered</TH><TH>Purchase orders</TH></tr></THead>
        <TBody>{r.lines.map((l) => (
          <TR key={l.id}>
            <TD>{l.lineNo}</TD>
            <TD>{l.item.sku} · {l.item.name}{l.notes ? <div className="text-xs text-muted-foreground">{l.notes}</div> : null}</TD>
            <TD className="text-right">{l.quantity} {l.uom}</TD>
            <TD>{l.neededBy ? formatDate(l.neededBy) : "—"}</TD>
            <TD className="text-right">{l.estimatedUnitPrice ? <Money amount={l.estimatedUnitPrice} currency={l.estimatedCurrency ?? ""} /> : "—"}</TD>
            <TD className="text-right">{l.orderedQuantity} {l.uom}</TD>
            <TD>{l.orders.length ? l.orders.map((o) => <div key={o.purchaseOrderId}><Link className="text-primary hover:underline" href={`/purchasing/orders/${o.purchaseOrderId}`}>{o.poNumber}</Link> · {o.supplier} · {o.quantity} {o.status === "cancelled" ? "(cancelled)" : ""}</div>) : "—"}</TD>
          </TR>
        ))}</TBody>
      </Table></Card>

      {canConvert && suppliers ? (
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Order from a supplier</h2>
          <ConvertRequisitionForm
            requisitionId={r.id}
            lines={open.map((l) => ({ id: l.id, sku: l.item.sku, name: l.item.name, uom: l.uom, remaining: l.remainingQuantity, estimate: l.estimatedUnitPrice, estimateCurrency: l.estimatedCurrency }))}
            suppliers={suppliers.list.filter((s) => s.status === "active").map((s) => ({ id: s.id, name: s.name, blocked: s.qualificationStatus === "blocked" }))}
            currencies={currencies.map((c) => c.code)}
          />
        </Card>
      ) : null}
    </>
  );
}
