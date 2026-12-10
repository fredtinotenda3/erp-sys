import Link from "next/link";
import { Ban, CheckCheck } from "lucide-react";

import { getRefund } from "../../../../src/server/modules/receivables/customer-credit-service";
import { PostAction } from "../../../../components/features/shared/post-action";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { RefundStatusBadge } from "../../../../components/ui/status-badge";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS, type RefundView } from "../../../../lib/receivables-types";

export const metadata = { title: "Refund · Operis" };

export default async function RefundPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payment:read")) return <AccessDenied what="refunds" />;
  const { id } = await params;
  const res = await load<RefundView>(() => getRefund(ctx.session, id));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="this refund" />;
  const r = res.data;
  const title = r.refundNumber ?? "Draft refund";
  return (
    <>
      <PageHeader
        title={<>{title} <RefundStatusBadge status={r.status} /></>}
        crumbs={[{ label: "Refunds", href: "/refunds" }, { label: title }]}
        meta={<>
          <span>Customer: {ctx.can("customer:read") ? <Link href={`/customers/${r.customer.id}`} className="text-primary hover:underline">{r.customer.name}</Link> : r.customer.name}</span>
          <span>Out of: <Link href={r.source.type === "payment" ? `/payments/${r.source.id}` : `/invoices/${r.source.id}`} className="text-primary hover:underline">{r.source.number}</Link></span>
          <span>Branch: {ctx.branchName(r.branchId)}</span>
          {r.refundedOn ? <span>Refunded: {formatDate(r.refundedOn)}</span> : null}
        </>}
        actions={<>
          {r.status === "draft" && ctx.can("refund:record") ? (
            <PostAction
              path={`/api/v1/refunds/${r.id}/record`}
              label="Record refund"
              icon={<CheckCheck />}
              title="Record this refund as paid?"
              description={<>Only once the money has actually gone to the customer. It gets the next refund number and takes <strong><Money amount={r.amount} currency={r.currency} /></strong> off their credit.</>}
              approval={{ entityType: "customer_refund", entityId: r.id }}
            />
          ) : null}
          {r.status !== "void" && ctx.can("refund:void") ? (
            <PostAction path={`/api/v1/refunds/${r.id}/void`} label="Void" icon={<Ban />} variant="outline" title="Void this refund?" description={r.status === "recorded" ? "Use this if the money never reached the customer (e.g. the transfer bounced). The credit comes back." : "The draft is kept on record."} reason={{ field: "reason", label: "Reason", minLength: 5 }} confirmLabel="Void refund" />
          ) : null}
        </>}
      />
      {r.status === "draft" ? <Notice tone="info" className="mb-4">A draft doesn&apos;t hold the credit; recording it re-checks what is available at that moment.</Notice> : null}
      {r.status === "void" ? <Notice tone="warning" className="mb-4">Voided: {r.voidReason}</Notice> : null}
      <Card className="max-w-2xl p-4 text-sm">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2">
          <dt className="text-muted-foreground">Amount</dt><dd className="font-semibold"><Money amount={r.amount} currency={r.currency} /></dd>
          <dt className="text-muted-foreground">Paid back by</dt><dd>{PAYMENT_METHOD_LABELS[r.method] ?? r.method}</dd>
          <dt className="text-muted-foreground">Reference</dt><dd>{r.reference ?? <span className="text-muted-foreground">None</span>}</dd>
          {r.notes ? <><dt className="text-muted-foreground">Notes</dt><dd className="whitespace-pre-wrap">{r.notes}</dd></> : null}
        </dl>
      </Card>
    </>
  );
}
