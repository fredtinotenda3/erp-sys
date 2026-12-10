import Link from "next/link";
import { Plus } from "lucide-react";

import { listSupplierPayments, type SupplierPaymentView } from "../../../../src/server/modules/payables/supplier-payment-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { SupplierPaymentStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS } from "../../../../lib/receivables-types";

export const metadata = { title: "Supplier payments · Operis" };
const PAGE_SIZE = 25;

export default async function SupplierPaymentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="supplier payments" />;
  const page = Math.max(1, Number.parseInt(param((await searchParams).page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: SupplierPaymentView[] }>(() => listSupplierPayments(ctx.session, { limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Supplier payments" description="Money paid to suppliers and the bills it settles. Payments are drafted, (where required) approved, then recorded." actions={ctx.can("supplier_payment:record") ? <Link href="/payables/payments/new" className={buttonVariants()}><Plus /> New payment</Link> : null} />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="supplier payments" /> : res.data.rows.length === 0 ? <EmptyState title="No supplier payments">Payments you record appear here.</EmptyState> : (
        <>
          <Card><Table>
            <THead><tr><TH>Payment</TH><TH>Supplier</TH><TH>Method</TH><TH>Status</TH><TH>Paid on</TH><TH className="text-right">Amount</TH><TH className="text-right">Unallocated</TH></tr></THead>
            <TBody>{res.data.rows.map((p) => (
              <TR key={p.id}>
                <TD><Link href={`/payables/payments/${p.id}`} className="font-medium text-primary hover:underline">{p.paymentNumber ?? "Draft"}</Link></TD>
                <TD>{p.supplier.name}</TD>
                <TD>{PAYMENT_METHOD_LABELS[p.method] ?? p.method}</TD>
                <TD><SupplierPaymentStatusBadge status={p.status} /></TD>
                <TD>{p.paidOn ? formatDate(p.paidOn) : "—"}</TD>
                <TD className="text-right"><Money amount={p.amount} currency={p.currency} /></TD>
                <TD className="text-right">{p.unallocated !== null ? <Money amount={p.unallocated} currency={p.currency} /> : "—"}</TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <Pagination basePath="/payables/payments" params={{}} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}
