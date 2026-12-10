import Link from "next/link";
import { Plus } from "lucide-react";

import { listFixedAssets } from "../../../src/server/modules/assets/fixed-asset-service";
import { RunDepreciationForm } from "../../../components/features/assets/asset-forms";
import { FilterBar, FilterField } from "../../../components/features/shared/filter-bar";
import { buttonVariants } from "../../../components/ui/button";
import { Card } from "../../../components/ui/card";
import { PageHeader } from "../../../components/ui/page-header";
import { Money } from "../../../components/ui/provenance";
import { Select } from "../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { AssetStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { formatDate } from "../../../lib/format";
import { isoDateFromToday } from "../../../lib/receivables-types";
import { getPageContext, load, param } from "../../../lib/server/page-context";

export const metadata = { title: "Fixed assets · Operis" };

export default async function AssetsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("asset:read")) return <AccessDenied what="the fixed-asset register" />;
  const status = param((await searchParams).status) ?? "active";
  const res = await load<Awaited<ReturnType<typeof listFixedAssets>>>(() => listFixedAssets(ctx.session, { status: status === "all" ? undefined : status }));
  return (
    <>
      <PageHeader title="Fixed assets" description="The register of long-lived assets, depreciated straight-line each month into the ledger." actions={ctx.can("asset:manage") ? <Link href="/assets/new" className={buttonVariants()}><Plus /> Register asset</Link> : null} />
      {ctx.can("asset:manage") ? <Card className="mb-4 p-4"><RunDepreciationForm defaultPeriod={isoDateFromToday().slice(0, 7)} /></Card> : null}
      <FilterBar resetHref="/assets">
        <FilterField id="status" label="Status"><Select id="status" name="status" defaultValue={status}><option value="active">In use</option><option value="disposed">Disposed</option><option value="all">All</option></Select></FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="assets" /> : res.data.rows.length === 0 ? <EmptyState title="No assets">Register machinery, vehicles, buildings and equipment here.</EmptyState> : (
        <>
          {res.data.totals.length ? (
            <div className="mb-4 flex flex-wrap gap-6 text-sm">{res.data.totals.map((t) => (
              <span key={t.currency}>{t.count} in use · cost <Money amount={t.cost} currency={t.currency} /> · depreciated <Money amount={t.accumulated} currency={t.currency} /> · net book value <strong><Money amount={t.netBookValue} currency={t.currency} /></strong></span>
            ))}</div>
          ) : null}
          <Card><Table>
            <THead><tr><TH>Asset</TH><TH>Name</TH><TH>Category</TH><TH>Acquired</TH><TH className="text-right">Cost</TH><TH className="text-right">Accumulated</TH><TH className="text-right">Net book value</TH><TH>Depreciated through</TH><TH>Status</TH></tr></THead>
            <TBody>{res.data.rows.map((a) => (
              <TR key={a.id}>
                <TD><Link href={`/assets/${a.id}`} className="font-medium text-primary hover:underline">{a.assetNumber}</Link></TD>
                <TD>{a.name}</TD>
                <TD>{a.category}</TD>
                <TD>{formatDate(a.acquisitionDate)}</TD>
                <TD className="text-right"><Money amount={a.cost} currency={a.currency} /></TD>
                <TD className="text-right"><Money amount={a.accumulatedDepreciation} currency={a.currency} /></TD>
                <TD className="text-right"><Money amount={a.netBookValue} currency={a.currency} /></TD>
                <TD>{a.depreciationMethod === "none" ? "Not depreciated" : a.depreciatedThrough ?? "—"}{a.fullyDepreciated ? " (fully)" : ""}</TD>
                <TD><AssetStatusBadge status={a.status} /></TD>
              </TR>
            ))}</TBody>
          </Table></Card>
        </>
      )}
    </>
  );
}
