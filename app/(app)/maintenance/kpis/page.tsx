import { getMaintenanceKpis, type MaintenanceKpis } from "../../../../src/server/modules/maintenance/maintenance-service";
import { BranchFilter, formatPct, pickBranch } from "../../../../components/features/scheduling/branch-filter";
import { FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Maintenance KPIs · Operis" };
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export default async function KpisPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("maintenance:read")) return <AccessDenied what="maintenance KPIs" />;
  const sp = await searchParams;
  const branchId = pickBranch(ctx, param(sp.branch));
  if (!branchId) return <EmptyState title="You have no branch" />;
  const from = DATE.test(param(sp.from) ?? "") ? param(sp.from) : undefined;
  const to = DATE.test(param(sp.to) ?? "") ? param(sp.to) : undefined;
  const res = await load<Jsonify<MaintenanceKpis>>(() => getMaintenanceKpis(ctx.session, { branchId, from, to }));
  const h = (v: number | null) => (v === null ? "—" : `${v} h`);
  return (
    <>
      <PageHeader title="Maintenance KPIs" crumbs={[{ label: "Work orders", href: "/maintenance/work-orders" }]}
        description="Per machine over the period (default: the last 90 days): availability against planned time, mean time to repair and between failures (breakdowns only), preventive compliance (done by the due date) and maintenance cost per currency." />
      <BranchFilter ctx={ctx} branchId={branchId} resetHref="/maintenance/kpis">
        <FilterField id="f-from" label="From"><Input id="f-from" name="from" type="date" defaultValue={from ?? (res.ok ? res.data.from : "")} /></FilterField>
        <FilterField id="f-to" label="To (exclusive)"><Input id="f-to" name="to" type="date" defaultValue={to ?? (res.ok ? res.data.to : "")} /></FilterField>
      </BranchFilter>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="KPIs" /> : res.data.machines.length === 0 ? <EmptyState title="No machines in this branch" /> : (
        <Card><Table>
          <THead><tr><TH>Machine</TH><TH className="text-right">Planned</TH><TH className="text-right">Operating</TH><TH className="text-right">Availability</TH><TH className="text-right">Breakdowns</TH><TH className="text-right">MTTR</TH><TH className="text-right">MTBF</TH><TH className="text-right">PM compliance</TH><TH className="text-right">Cost</TH></tr></THead>
          <TBody>{res.data.machines.map((m) => (
            <TR key={m.machine.id}>
              <TD className="font-medium">{m.machine.code} <span className="font-normal text-muted-foreground">{m.machine.name}</span></TD>
              <TD className="text-right tabular-nums">{h(m.plannedHours || null)}</TD><TD className="text-right tabular-nums">{m.plannedHours ? h(m.operatingHours) : "—"}</TD>
              <TD className="text-right tabular-nums">{formatPct(m.availabilityPercent)}</TD><TD className="text-right tabular-nums">{m.breakdowns}</TD>
              <TD className="text-right tabular-nums">{h(m.mttrHours)}</TD><TD className="text-right tabular-nums">{h(m.mtbfHours)}</TD>
              <TD className="text-right tabular-nums">{m.preventiveDue ? `${formatPct(m.compliancePercent)} (${m.preventiveOnTime}/${m.preventiveDue})` : "—"}</TD>
              <TD className="text-right">{m.cost.length ? m.cost.map((c) => <div key={c.currency}><Money amount={c.amount} currency={c.currency} /></div>) : "—"}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
