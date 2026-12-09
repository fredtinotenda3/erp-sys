import Link from "next/link";
import { Download } from "lucide-react";

import { runMrp } from "../../../../src/server/modules/planning/mrp-service";
import { buttonVariants } from "../../../../components/ui/button";
import { Card } from "../../../../components/ui/card";
import { Notice } from "../../../../components/ui/notice";
import { Select } from "../../../../components/ui/select";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Material planning · Operis" };
type Mrp = Awaited<ReturnType<typeof runMrp>>;

export default async function MrpPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("mrp:read")) return <AccessDenied what="material planning" />;
  const sp = await searchParams;
  const only = param(sp.show) !== "all";
  const branchId = ctx.selectedBranchId ?? undefined;
  const res = await load<Mrp>(() => runMrp(ctx.session, { ...(branchId ? { branchId } : {}), onlySuggestions: only }));
  if (!res.ok) return <LoadFailure status={res.status} message={res.message} what="the plan" />;
  const r = res.data;
  const csvHref = `/api/v1/mrp?format=csv${branchId ? `&branchId=${branchId}` : ""}${only ? "&onlySuggestions=true" : ""}`;
  return (
    <>
      <PageHeader
        title="Material planning"
        description="What to make and what to buy to cover open orders, open jobs and reorder levels, from today's stock and open purchase orders. Calculated now; nothing is created for you."
        actions={<a href={csvHref} className={buttonVariants({ variant: "outline" })}><Download /> Export CSV</a>}
        meta={<><span>{r.summary.itemsToMake} to make</span><span>{r.summary.itemsToBuy} to buy</span>{branchId ? <span>Branch: {ctx.branchName(branchId)}</span> : <span>All your branches</span>}</>}
      />
      <Notice tone="info" className="mb-4">{r.notes.join(" ")}</Notice>
      {r.summary.bomCycles.length ? <Notice tone="warning" className="mb-4">These items are in a bill-of-materials loop and were not exploded: {r.summary.bomCycles.join(", ")}.</Notice> : null}
      <FilterBar resetHref="/planning/mrp">
        <FilterField id="show" label="Show">
          <Select id="show" name="show" defaultValue={only ? "suggestions" : "all"}>
            <option value="suggestions">Only items needing action</option>
            <option value="all">All planned items</option>
          </Select>
        </FilterField>
      </FilterBar>
      {r.rows.length === 0 ? (
        <EmptyState title="Nothing to do">Open orders, jobs and reorder levels are all covered by stock and open supply.</EmptyState>
      ) : (
        <Card>
          <Table>
            <THead>
              <tr>
                <TH>Item</TH><TH>Action</TH>
                <TH className="text-right">Demand</TH><TH className="text-right">On hand</TH><TH className="text-right">Incoming</TH>
                <TH className="text-right">Projected</TH><TH className="text-right">Reorder level</TH><TH className="text-right">Suggested</TH><TH>For</TH>
              </tr>
            </THead>
            <TBody>
              {r.rows.map((x) => (
                <TR key={x.itemId}>
                  <TD><Link href={`/catalog/items/${x.itemId}`} className="font-medium text-primary hover:underline">{x.sku}</Link><span className="block text-xs text-muted-foreground">{x.name}{x.level > 0 ? ` · level ${x.level}` : ""}</span></TD>
                  <TD>{x.suggestedQty === "0" ? <span className="text-muted-foreground">—</span> : x.action === "make" ? "Make" : "Buy"}</TD>
                  <TD className="text-right" title={`Orders ${x.demand.salesOrders} · open jobs ${x.demand.jobMaterials} · planned production ${x.demand.plannedProduction}`}>{x.demand.total}</TD>
                  <TD className="text-right">{x.supply.onHand}{x.reservedOnHand !== "0" ? <span className="block text-xs text-muted-foreground">{x.reservedOnHand} reserved</span> : null}</TD>
                  <TD className="text-right" title={`Purchase orders ${x.supply.openPurchaseOrders} · jobs ${x.supply.openJobs}`}>{x.supply.incoming}</TD>
                  <TD className={Number(x.projected) < 0 ? "text-right text-status-danger" : "text-right"}>{x.projected}</TD>
                  <TD className="text-right">{x.reorderThreshold ?? "—"}</TD>
                  <TD className="text-right font-semibold">{x.suggestedQty === "0" ? "—" : `${x.suggestedQty} ${x.uom}`}{x.reason === "below_reorder_threshold" ? <span className="block text-xs font-normal text-muted-foreground">to reorder level</span> : null}</TD>
                  <TD className="text-xs text-muted-foreground">{[...x.references.salesOrders, ...x.references.jobs].slice(0, 4).join(", ")}</TD>
                </TR>
              ))}
            </TBody>
          </Table>
        </Card>
      )}
    </>
  );
}
