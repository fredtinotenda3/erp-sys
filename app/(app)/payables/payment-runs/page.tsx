import Link from "next/link";
import { Plus } from "lucide-react";

import { listPaymentRuns } from "../../../../src/server/modules/payables/payment-run-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { PaymentRunStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Payment runs · Operis" };

export default async function PaymentRunsPage() {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="payment runs" />;
  const res = await load<Awaited<ReturnType<typeof listPaymentRuns>>>(() => listPaymentRuns(ctx.session));
  return (
    <>
      <PageHeader title="Payment runs" description="Pay many bills in one approved batch: prepared by one person, approved by another, executed as ordinary supplier payments." actions={ctx.can("payment_run:prepare") ? <Link href="/payables/payment-runs/new" className={buttonVariants()}><Plus /> New payment run</Link> : null} />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="payment runs" /> : res.data.length === 0 ? <EmptyState title="No payment runs yet" /> : (
        <Card><Table>
          <THead><tr><TH>Run</TH><TH>Branch</TH><TH>Pay date</TH><TH>Status</TH><TH className="text-right">Bills</TH><TH className="text-right">Suppliers</TH><TH className="text-right">Total</TH></tr></THead>
          <TBody>{res.data.map((r) => (
            <TR key={r.id}><TD><Link className="font-medium text-primary hover:underline" href={`/payables/payment-runs/${r.id}`}>{r.runNumber}</Link></TD><TD>{ctx.branchName(r.branchId)}</TD><TD>{formatDate(r.payDate)}</TD><TD><PaymentRunStatusBadge status={r.status} /></TD><TD className="text-right">{r.bills}</TD><TD className="text-right">{r.suppliers}</TD><TD className="text-right"><Money amount={r.total} currency={r.currency} /></TD></TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
