import Link from "next/link";

import { INVOICE_STATUS_VALUES, listInvoices, type InvoiceStatus } from "../../../src/server/modules/receivables/invoice-service";
import { Card } from "../../../components/ui/card";
import { Input } from "../../../components/ui/input";
import { Select } from "../../../components/ui/select";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { InvoiceOverdueBadge, InvoiceStatusBadge, PaymentStateBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { Pagination } from "../../../components/features/shared/pagination";
import { formatDate, humanize } from "../../../lib/format";
import { isUuid } from "../../../lib/validate";
import { getPageContext, load, param } from "../../../lib/server/page-context";
import { loadCustomers } from "../../../lib/server/lookups";
import type { InvoicePage } from "../../../lib/receivables-types";

export const metadata = { title: "Invoices · Operis" };
const PAGE_SIZE = 25;
const SHOW = ["open", "overdue"] as const;

export default async function InvoicesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("invoice:read")) return <AccessDenied what="invoices" />;

  const sp = await searchParams;
  const sParam = param(sp.status);
  const status = sParam && (INVOICE_STATUS_VALUES as readonly string[]).includes(sParam) ? (sParam as InvoiceStatus) : undefined;
  const showParam = param(sp.show);
  const show = showParam && (SHOW as readonly string[]).includes(showParam) ? (showParam as (typeof SHOW)[number]) : undefined;
  const cParam = param(sp.customerId);
  const customerId = cParam && isUuid(cParam) ? cParam : undefined;
  const search = param(sp.q)?.trim() || undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);

  const [invoices, customers] = await Promise.all([
    load<InvoicePage>(() =>
      listInvoices(ctx.session, {
        status,
        customerId,
        search,
        open: show === "open" ? true : undefined,
        overdue: show === "overdue" ? true : undefined,
        branchId: ctx.selectedBranchId ?? undefined,
        limit: PAGE_SIZE,
        offset: (page - 1) * PAGE_SIZE,
      }),
    ),
    ctx.can("customer:read") ? loadCustomers(ctx) : Promise.resolve(null),
  ]);
  const filtered = Boolean(status || customerId || search || show);
  const multiBranch = ctx.me.branches.length > 1;

  return (
    <>
      <PageHeader
        title="Invoices"
        description="Invoices bill customers for goods that have been shipped. Raise one from a sales order; issuing it assigns the invoice number and makes it permanent."
      />
      <FilterBar resetHref="/invoices">
        <FilterField id="q" label="Invoice, order or customer"><Input id="q" name="q" defaultValue={search ?? ""} /></FilterField>
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {INVOICE_STATUS_VALUES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
          </Select>
        </FilterField>
        <FilterField id="show" label="Payment">
          <Select id="show" name="show" defaultValue={show ?? ""}>
            <option value="">Any</option>
            <option value="open">Not fully paid</option>
            <option value="overdue">Overdue</option>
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

      {!invoices.ok ? (
        <LoadFailure status={invoices.status} message={invoices.message} what="invoices" />
      ) : invoices.data.total === 0 ? (
        <EmptyState title={filtered ? "No invoices match these filters" : "No invoices yet"}>
          {filtered ? "Clear the filters to see every invoice." : "Open a sales order with shipped goods and choose “Create invoice”."}
        </EmptyState>
      ) : (
        <Card>
          <Table>
            <THead>
              <tr>
                <TH>Invoice</TH><TH>Customer</TH><TH>Order</TH>{multiBranch ? <TH>Branch</TH> : null}<TH>Status</TH><TH>Issued</TH><TH>Due</TH>
                <TH className="text-right">Total</TH><TH className="text-right">Outstanding</TH>
              </tr>
            </THead>
            <TBody>
              {invoices.data.rows.map((i) => (
                <TR key={i.id}>
                  <TD><Link href={`/invoices/${i.id}`} className="font-medium text-primary underline-offset-2 hover:underline">{i.invoiceNumber ?? "Draft"}</Link></TD>
                  <TD>{i.customer.name}</TD>
                  <TD>{!i.salesOrder ? <span className="text-muted-foreground">Opening balance</span> : ctx.can("sales_order:read") ? <Link href={`/orders/${i.salesOrder.id}`} className="text-primary hover:underline">{i.salesOrder.orderNumber}</Link> : i.salesOrder.orderNumber}</TD>
                  {multiBranch ? <TD>{ctx.branchName(i.branchId)}</TD> : null}
                  <TD>
                    <span className="flex flex-wrap items-center gap-1">
                      <InvoiceStatusBadge status={i.status} />
                      {i.paymentState ? <PaymentStateBadge state={i.paymentState} /> : null}
                      {i.overdue ? <InvoiceOverdueBadge days={i.daysOverdue} /> : null}
                    </span>
                  </TD>
                  <TD>{formatDate(i.issueDate)}</TD>
                  <TD>{formatDate(i.dueDate)}</TD>
                  <TD className="text-right"><Money amount={i.total} currency={i.currency} /></TD>
                  <TD className="text-right">{i.outstanding === null ? <span className="text-muted-foreground">—</span> : <Money amount={i.outstanding} currency={i.currency} />}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <Pagination basePath="/invoices" params={{ q: search, status, show, customerId }} page={page} pageSize={PAGE_SIZE} total={invoices.data.total} />
        </Card>
      )}
    </>
  );
}
