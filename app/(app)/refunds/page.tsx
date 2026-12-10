import Link from "next/link";

import { listRefunds } from "../../../src/server/modules/receivables/customer-credit-service";
import { Card } from "../../../components/ui/card";
import { Select } from "../../../components/ui/select";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { RefundStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { Pagination } from "../../../components/features/shared/pagination";
import { formatDate } from "../../../lib/format";
import { getPageContext, load, param } from "../../../lib/server/page-context";
import { PAYMENT_METHOD_LABELS, type RefundView } from "../../../lib/receivables-types";

export const metadata = { title: "Refunds · Operis" };
const PAGE_SIZE = 25;
const STATUSES = ["draft", "recorded", "void"] as const;

export default async function RefundsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payment:read")) return <AccessDenied what="refunds" />;
  const sp = await searchParams;
  const s = param(sp.status);
  const status = s && (STATUSES as readonly string[]).includes(s) ? s : undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: RefundView[] }>(() => listRefunds(ctx.session, { status, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Refunds" description="Money paid back to customers, out of overpayments or invoice credit. Start one from a payment with unallocated cash or an invoice in credit." />
      <FilterBar resetHref="/refunds">
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {STATUSES.map((x) => <option key={x} value={x}>{x[0]!.toUpperCase() + x.slice(1)}</option>)}
          </Select>
        </FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="refunds" /> : res.data.rows.length === 0 ? (
        <EmptyState title="No refunds">Refunds you record appear here.</EmptyState>
      ) : (
        <>
          <Card>
            <Table>
              <THead><tr><TH>Refund</TH><TH>Customer</TH><TH>Out of</TH><TH>Method</TH><TH>Status</TH><TH>Refunded</TH><TH className="text-right">Amount</TH></tr></THead>
              <TBody>
                {res.data.rows.map((r) => (
                  <TR key={r.id}>
                    <TD><Link href={`/refunds/${r.id}`} className="font-medium text-primary hover:underline">{r.refundNumber ?? "Draft"}</Link></TD>
                    <TD>{r.customer.name}</TD>
                    <TD>{r.source.type === "payment" ? <Link href={`/payments/${r.source.id}`} className="hover:underline">{r.source.number}</Link> : <Link href={`/invoices/${r.source.id}`} className="hover:underline">{r.source.number}</Link>}</TD>
                    <TD>{PAYMENT_METHOD_LABELS[r.method] ?? r.method}</TD>
                    <TD><RefundStatusBadge status={r.status} /></TD>
                    <TD>{r.refundedOn ? formatDate(r.refundedOn) : "—"}</TD>
                    <TD className="text-right"><Money amount={r.amount} currency={r.currency} /></TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
          <Pagination basePath="/refunds" params={{ status }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}
