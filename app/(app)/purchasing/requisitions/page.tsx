import Link from "next/link";
import { Plus } from "lucide-react";

import { listRequisitions, type RequisitionView } from "../../../../src/server/modules/purchasing/requisition-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { RequisitionStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDate, humanize } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Requisitions · Operis" };
const PAGE_SIZE = 50;
const STATUSES = ["draft", "submitted", "approved", "rejected", "cancelled"];

export default async function RequisitionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("requisition:read")) return <AccessDenied what="purchase requisitions" />;
  const sp = await searchParams;
  const status = param(sp.status);
  const mine = param(sp.mine) === "1";
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: RequisitionView[] }>(() => listRequisitions(ctx.session, { status, mine, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader title="Purchase requisitions" description="Internal requests to buy: raised by whoever needs the goods, approved by someone else, then turned into purchase orders." actions={ctx.can("requisition:create") ? <Link href="/purchasing/requisitions/new" className={buttonVariants()}><Plus /> New requisition</Link> : null} />
      <FilterBar resetHref="/purchasing/requisitions">
        <FilterField id="status" label="Status"><Select id="status" name="status" defaultValue={status ?? ""}><option value="">All</option>{STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
        <FilterField id="mine" label="Raised by"><Select id="mine" name="mine" defaultValue={mine ? "1" : ""}><option value="">Anyone</option><option value="1">Me</option></Select></FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="requisitions" /> : res.data.rows.length === 0 ? <EmptyState title="No requisitions">Requisitions you can see appear here.</EmptyState> : (
        <>
          <Card><Table>
            <THead><tr><TH>Requisition</TH><TH>Purpose</TH><TH>Branch</TH><TH>Requested by</TH><TH>Needed by</TH><TH>Status</TH><TH>Ordered</TH></tr></THead>
            <TBody>{res.data.rows.map((r) => (
              <TR key={r.id}>
                <TD><Link href={`/purchasing/requisitions/${r.id}`} className="font-medium text-primary hover:underline">{r.requisitionNumber}</Link></TD>
                <TD>{r.purpose}</TD>
                <TD>{ctx.branchName(r.branchId)}</TD>
                <TD>{r.requestedBy?.name ?? "—"}</TD>
                <TD>{r.neededBy ? formatDate(r.neededBy) : "—"}</TD>
                <TD><RequisitionStatusBadge status={r.status} /></TD>
                <TD>{r.orderState ? humanize(r.orderState) : "—"}</TD>
              </TR>
            ))}</TBody>
          </Table></Card>
          <Pagination basePath="/purchasing/requisitions" params={{ status, mine: mine ? "1" : undefined }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}
