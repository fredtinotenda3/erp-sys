import Link from "next/link";
import { Plus } from "lucide-react";

import { listPayments, PAYMENT_STATUS_VALUES, type PaymentStatus } from "../../../src/server/modules/receivables/payment-service";
import { buttonVariants } from "../../../components/ui/button";
import { Card } from "../../../components/ui/card";
import { Input } from "../../../components/ui/input";
import { Select } from "../../../components/ui/select";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { PaymentStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { Pagination } from "../../../components/features/shared/pagination";
import { formatDate, humanize } from "../../../lib/format";
import { isUuid } from "../../../lib/validate";
import { getPageContext, load, param } from "../../../lib/server/page-context";
import { loadCustomers } from "../../../lib/server/lookups";
import { PAYMENT_METHOD_LABELS, type PaymentPage } from "../../../lib/receivables-types";

export const metadata = { title: "Payments · Operis" };
const PAGE_SIZE = 25;

export default async function PaymentsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payment:read")) return <AccessDenied what="payments" />;

  const sp = await searchParams;
  const sParam = param(sp.status);
  const status = sParam && (PAYMENT_STATUS_VALUES as readonly string[]).includes(sParam) ? (sParam as PaymentStatus) : undefined;
  const unallocated = param(sp.unallocated) === "true" ? true : undefined;
  const cParam = param(sp.customerId);
  const customerId = cParam && isUuid(cParam) ? cParam : undefined;
  const search = param(sp.q)?.trim() || undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);

  const [payments, customers] = await Promise.all([
    load<PaymentPage>(() =>
      listPayments(ctx.session, { status, unallocated, customerId, search, branchId: ctx.selectedBranchId ?? undefined, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }),
    ),
    ctx.can("customer:read") ? loadCustomers(ctx) : Promise.resolve(null),
  ]);
  const filtered = Boolean(status || unallocated || customerId || search);
  const multiBranch = ctx.me.branches.length > 1;

  return (
    <>
      <PageHeader
        title="Payments"
        description="Money received from customers. Each receipt can be applied to that customer's open invoices; anything not applied stays on their account."
        actions={ctx.can("payment:record") ? <Link href="/payments/new" className={buttonVariants()}><Plus /> Record payment</Link> : null}
      />
      <FilterBar resetHref="/payments">
        <FilterField id="q" label="Receipt, reference or customer"><Input id="q" name="q" defaultValue={search ?? ""} /></FilterField>
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {PAYMENT_STATUS_VALUES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
          </Select>
        </FilterField>
        <FilterField id="unallocated" label="Allocation">
          <Select id="unallocated" name="unallocated" defaultValue={unallocated ? "true" : ""}>
            <option value="">Any</option>
            <option value="true">Has money left to allocate</option>
          </Select>
        </FilterField>
        {customers?.available ? (
          <FilterField id="customerId" label="Customer">
            <Select id="customerId" name="customerId" defaultValue={customerId ?? ""}>
              <option value="">All customers</option>
              {customers.list.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
            </Select>
          </FilterField>
        ) : null}
      </FilterBar>

      {!payments.ok ? (
        <LoadFailure status={payments.status} message={payments.message} what="payments" />
      ) : payments.data.total === 0 ? (
        <EmptyState title={filtered ? "No payments match these filters" : "No payments recorded yet"}>
          {filtered ? "Clear the filters to see every payment." : "Record money as it arrives, then apply it to the customer's invoices."}
        </EmptyState>
      ) : (
        <Card>
          <Table>
            <THead>
              <tr>
                <TH>Receipt</TH><TH>Customer</TH>{multiBranch ? <TH>Branch</TH> : null}<TH>Status</TH><TH>Received</TH><TH>Method</TH><TH>Reference</TH>
                <TH className="text-right">Amount</TH><TH className="text-right">Unallocated</TH>
              </tr>
            </THead>
            <TBody>
              {payments.data.rows.map((p) => (
                <TR key={p.id}>
                  <TD><Link href={`/payments/${p.id}`} className="font-medium text-primary underline-offset-2 hover:underline">{p.paymentNumber}</Link></TD>
                  <TD>{p.customer.name}</TD>
                  {multiBranch ? <TD>{ctx.branchName(p.branchId)}</TD> : null}
                  <TD><PaymentStatusBadge status={p.status} /></TD>
                  <TD>{formatDate(p.receivedOn)}</TD>
                  <TD>{PAYMENT_METHOD_LABELS[p.method] ?? p.method}</TD>
                  <TD className="text-muted-foreground">{p.reference ?? "—"}</TD>
                  <TD className="text-right"><Money amount={p.amount} currency={p.currency} /></TD>
                  <TD className="text-right"><Money amount={p.unallocated} currency={p.currency} /></TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <Pagination basePath="/payments" params={{ q: search, status, unallocated: unallocated ? "true" : undefined, customerId }} page={page} pageSize={PAGE_SIZE} total={payments.data.total} />
        </Card>
      )}
    </>
  );
}
