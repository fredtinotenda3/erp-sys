import Link from "next/link";
import { Plus } from "lucide-react";

import { listBills, type BillView } from "../../../../src/server/modules/payables/supplier-invoice-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Select } from "../../../../components/ui/select";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { BillStatusBadge, InvoiceOverdueBadge, PaymentStateBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Bills · Operis" };
const PAGE_SIZE = 25;
const STATUSES = ["draft", "posted", "void"] as const;

export default async function BillsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("payable:read")) return <AccessDenied what="supplier bills" />;
  const sp = await searchParams;
  const s = param(sp.status);
  const status = s && (STATUSES as readonly string[]).includes(s) ? s : undefined;
  const show = param(sp.show);
  const search = param(sp.q)?.trim() || undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: BillView[] }>(() => listBills(ctx.session, { status, search, open: show === "open", overdue: show === "overdue", limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader
        title="Bills"
        description="What suppliers say you owe: from purchase orders (only what was accepted at goods receipt) or standalone (services, freight, utilities)."
        actions={ctx.can("bill:create") ? <Link href="/payables/bills/new" className={buttonVariants()}><Plus /> New bill</Link> : null}
      />
      <FilterBar resetHref="/payables/bills">
        <FilterField id="q" label="Search"><Input id="q" name="q" defaultValue={search ?? ""} placeholder="Bill, supplier invoice no., supplier, PO" /></FilterField>
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {STATUSES.map((x) => <option key={x} value={x}>{x[0]!.toUpperCase() + x.slice(1)}</option>)}
          </Select>
        </FilterField>
        <FilterField id="show" label="Show">
          <Select id="show" name="show" defaultValue={show ?? ""}>
            <option value="">Everything</option>
            <option value="open">Still owed</option>
            <option value="overdue">Overdue</option>
          </Select>
        </FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="bills" /> : res.data.rows.length === 0 ? (
        <EmptyState title="No bills">Bills you enter appear here.</EmptyState>
      ) : (
        <>
          <Card>
            <Table>
              <THead><tr><TH>Bill</TH><TH>Supplier</TH><TH>Their invoice</TH><TH>Due</TH><TH>Status</TH><TH className="text-right">Total</TH><TH className="text-right">Outstanding</TH></tr></THead>
              <TBody>
                {res.data.rows.map((b) => (
                  <TR key={b.id}>
                    <TD><Link href={`/payables/bills/${b.id}`} className="font-medium text-primary hover:underline">{b.billNumber ?? "Draft"}</Link>{b.purchaseOrder ? <span className="block text-xs text-muted-foreground">{b.purchaseOrder.poNumber}</span> : b.isOpeningBalance ? <span className="block text-xs text-muted-foreground">Opening balance</span> : null}</TD>
                    <TD>{b.supplier.name}</TD>
                    <TD>{b.supplierReference}</TD>
                    <TD>{b.dueDate ? formatDate(b.dueDate) : "—"}</TD>
                    <TD className="space-x-1"><BillStatusBadge status={b.status} />{b.paymentState ? <PaymentStateBadge state={b.paymentState} /> : null}{b.overdue ? <InvoiceOverdueBadge days={b.daysOverdue} /> : null}</TD>
                    <TD className="text-right"><Money amount={b.total} currency={b.currency} /></TD>
                    <TD className="text-right">{b.outstanding !== null ? <Money amount={b.outstanding} currency={b.currency} /> : "—"}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
          <Pagination basePath="/payables/bills" params={{ status, show, q: search }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}
