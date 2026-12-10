import Link from "next/link";

import { listIqcQueue } from "../../../../src/server/modules/quality-management/qms-service";
import { Card } from "../../../../components/ui/card";
import { LocalTime } from "../../../../components/ui/local-time";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatQuantity } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Incoming inspection · Operis" };

export default async function IncomingPage() {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="incoming inspection" />;
  const res = await load<Jsonify<Awaited<ReturnType<typeof listIqcQueue>>>>(() => listIqcQueue(ctx.session, { days: 30 }));
  const manage = ctx.can("qms:manage");
  return (
    <>
      <PageHeader title="Incoming inspection" description="Goods received in the last 30 days for items with an active incoming-inspection plan (set the plan's stage to Incoming on the item). A failed inspection raises a non-conformance against the supplier automatically. Inspection records quality; it doesn't move stock — quarantine or return through the usual stock flows." />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the inspection queue" /> : res.data.length === 0 ? <EmptyState title="Nothing to inspect">Receipts appear here when the item has an active incoming-inspection plan.</EmptyState> : (
        <Card><Table>
          <THead><tr><TH>Received</TH><TH>PO</TH><TH>Supplier</TH><TH>Item</TH><TH className="text-right">Received</TH><TH>Plan</TH><TH /></tr></THead>
          <TBody>{res.data.map((q) => (
            <TR key={q.goodsReceiptLineId}>
              <TD><LocalTime iso={q.receivedAt} /></TD><TD>{q.poNumber}</TD><TD>{q.supplier}</TD><TD>{q.item.sku} · {q.item.name}</TD>
              <TD className="text-right tabular-nums">{formatQuantity(q.receivedQty)}</TD><TD>{q.plan.name}</TD>
              <TD className="text-right">{q.inspected ? <span className="text-sm text-muted-foreground">Inspected</span> : manage ? <Link className="text-sm font-medium text-primary hover:underline" href={`/quality/incoming/record/${q.goodsReceiptLineId}?plan=${q.plan.id}`}>Inspect →</Link> : <span className="text-sm">Awaiting</span>}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
