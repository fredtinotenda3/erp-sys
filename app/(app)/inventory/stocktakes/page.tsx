import Link from "next/link";
import { Plus } from "lucide-react";

import { listStocktakes, STOCKTAKE_STATUS_VALUES, type StocktakeView } from "../../../../src/server/modules/inventory/stocktake-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Select } from "../../../../components/ui/select";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { StocktakeStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Pagination } from "../../../../components/features/shared/pagination";
import { formatDateTimeLocal, humanize } from "../../../../lib/format";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Stocktakes · Operis" };
const PAGE_SIZE = 25;

export default async function StocktakesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("stock:read")) return <AccessDenied what="stocktakes" />;
  const sp = await searchParams;
  const sParam = param(sp.status);
  const status = sParam && (STOCKTAKE_STATUS_VALUES as readonly string[]).includes(sParam) ? sParam : undefined;
  const page = Math.max(1, Number.parseInt(param(sp.page) ?? "1", 10) || 1);
  const res = await load<{ total: number; rows: StocktakeView[] }>(() => listStocktakes(ctx.session, { status, limit: PAGE_SIZE, offset: (page - 1) * PAGE_SIZE }));
  return (
    <>
      <PageHeader
        title="Stocktakes"
        description="Count what is physically there. Starting a count snapshots what the system expects; posting turns each difference into a stock adjustment in the ledger."
        actions={ctx.can("stocktake:count") ? <Link href="/inventory/stocktakes/new" className={buttonVariants()}><Plus /> New stocktake</Link> : null}
      />
      <FilterBar resetHref="/inventory/stocktakes">
        <FilterField id="status" label="Status">
          <Select id="status" name="status" defaultValue={status ?? ""}>
            <option value="">All statuses</option>
            {STOCKTAKE_STATUS_VALUES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}
          </Select>
        </FilterField>
      </FilterBar>
      {!res.ok ? (
        <LoadFailure status={res.status} message={res.message} what="stocktakes" />
      ) : res.data.rows.length === 0 ? (
        <EmptyState title="No stocktakes yet">Create one to count a whole warehouse or just a few items.</EmptyState>
      ) : (
        <>
          <Card>
            <Table>
              <THead><tr><TH>Stocktake</TH><TH>Warehouse</TH><TH>Type</TH><TH>Status</TH><TH className="text-right">Counted</TH><TH>Created</TH></tr></THead>
              <TBody>
                {res.data.rows.map((s) => (
                  <TR key={s.id}>
                    <TD><Link href={`/inventory/stocktakes/${s.id}`} className="font-medium text-primary hover:underline">{s.stocktakeNumber}</Link></TD>
                    <TD>{s.warehouse.name}</TD>
                    <TD>{s.isFullCount ? "Full count" : "Cycle count"}</TD>
                    <TD><StocktakeStatusBadge status={s.status} /></TD>
                    <TD className="text-right">{s.progress.counted} / {s.progress.total}</TD>
                    <TD>{formatDateTimeLocal(new Date(s.createdAt).toISOString())}</TD>
                  </TR>
                ))}
              </TBody>
            </Table>
          </Card>
          <Pagination basePath="/inventory/stocktakes" params={{ status }} page={page} pageSize={PAGE_SIZE} total={res.data.total} />
        </>
      )}
    </>
  );
}
