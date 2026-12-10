import { Check, Copy, Trash2 } from "lucide-react";

import { listRoutings, type RoutingView } from "../../../../src/server/modules/scheduling/calendar-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { RoutingEditor } from "../../../../components/features/scheduling/routing-editor";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { RoutingStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDateTimeUtc } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { loadItems, loadWorkCentres } from "../../../../lib/server/lookups";
import { getPageContext, load, param, UUID_RE } from "../../../../lib/server/page-context";

export const metadata = { title: "Routings · Operis" };

export default async function RoutingsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="routings" />;
  const sp = await searchParams;
  const [fg, wip, wcs] = await Promise.all([loadItems(ctx, { itemType: "finished_good", isActive: true }), loadItems(ctx, { itemType: "wip", isActive: true }), loadWorkCentres(ctx)]);
  const made = [...fg.list, ...wip.list].sort((a, b) => a.sku.localeCompare(b.sku));
  const item = param(sp.item);
  const productItemId = item && UUID_RE.test(item) ? item : undefined;
  const res = productItemId ? await load<Jsonify<RoutingView>[]>(() => listRoutings(ctx.session, productItemId)) : null;
  const manage = ctx.can("routing:manage");
  const wcOptions = wcs.list.filter((w) => w.isActive).map((w) => ({ id: w.id, label: `${w.code} · ${w.name}` }));
  const active = res?.ok ? res.data.find((r) => r.status === "active") : undefined;
  const hasDraft = res?.ok ? res.data.some((r) => r.status === "draft") : false;
  return (
    <>
      <PageHeader title="Routings" description="How a product is made: operations in order, each on a work centre with setup minutes and run minutes per unit. Versioned: edit a draft, activate it, and the previous active version is archived. The scheduler uses the active routing." />
      <FilterBar resetHref="/scheduling/routings">
        <FilterField id="f-item" label="Product" className="min-w-72">
          <Select id="f-item" name="item" defaultValue={productItemId ?? ""}>
            <option value="">Choose a product…</option>
            {made.map((i) => <option key={i.id} value={i.id}>{i.sku} · {i.name}</option>)}
          </Select>
        </FilterField>
      </FilterBar>
      {!productItemId ? <EmptyState title="Choose a product to see its routings" /> : !res!.ok ? <LoadFailure status={res!.status} message={res!.message} what="routings" /> : (
        <div className="space-y-4">
          {res!.data.length === 0 ? <EmptyState title="No routing yet">Without an active routing the scheduler lists this product’s jobs as unscheduled.</EmptyState> : res!.data.map((r) => (
            <Card key={r.id} className="p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-2 text-sm font-semibold">Version {r.version} <RoutingStatusBadge status={r.status} /> <span className="font-normal text-muted-foreground">{r.activatedAt ? `active since ${formatDateTimeUtc(r.activatedAt)}` : ""}</span></h2>
                {manage && r.status === "draft" ? (
                  <div className="flex gap-2">
                    <ApiForm path={`/api/v1/scheduling/routings/${r.id}/activate`} submitLabel={<><Check /> Activate</>} confirm={active ? `Activate version ${r.version}? Version ${active.version} will be archived.` : undefined} />
                    <ApiForm path={`/api/v1/scheduling/routings/${r.id}`} method="DELETE" variant="destructive" confirm="Delete this draft routing?" submitLabel={<Trash2 aria-label="Delete draft" />} />
                  </div>
                ) : manage && r.status === "active" && !hasDraft ? (
                  <ApiForm path="/api/v1/scheduling/routings" extraBody={{ productItemId, copyFromId: r.id }} submitLabel={<><Copy /> Copy to new draft</>} />
                ) : null}
              </div>
              {manage && r.status === "draft" ? (
                <RoutingEditor productItemId={productItemId} routingId={r.id} workCentres={wcOptions} initial={r.operations.map((o) => ({ seq: o.seq, name: o.name, workCentreId: o.workCentre.id, setupMinutes: o.setupMinutes, runMinutesPerUnit: o.runMinutesPerUnit }))} />
              ) : (
                <Table>
                  <THead><tr><TH>Seq</TH><TH>Operation</TH><TH>Work centre</TH><TH className="text-right">Setup (min)</TH><TH className="text-right">Run (min / unit)</TH></tr></THead>
                  <TBody>{r.operations.map((o) => <TR key={o.id}><TD className="tabular-nums">{o.seq}</TD><TD>{o.name}</TD><TD>{o.workCentre.code} · {o.workCentre.name}</TD><TD className="text-right tabular-nums">{o.setupMinutes}</TD><TD className="text-right tabular-nums">{o.runMinutesPerUnit}</TD></TR>)}</TBody>
                </Table>
              )}
            </Card>
          ))}
          {manage && !hasDraft && res!.data.length === 0 ? <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">New routing</h2><RoutingEditor productItemId={productItemId} workCentres={wcOptions} /></Card> : null}
        </div>
      )}
    </>
  );
}
