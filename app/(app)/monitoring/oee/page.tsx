import { getOee, type OeeReport } from "../../../../src/server/modules/scheduling/oee-service";
import { BranchFilter, formatMinutes, formatPct, pickBranch } from "../../../../components/features/scheduling/branch-filter";
import { FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatQuantity, humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "OEE · Operis" };

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const iso = (d: Date) => d.toISOString().slice(0, 10);

export default async function OeePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="OEE" />;
  const sp = await searchParams;
  const branchId = pickBranch(ctx, param(sp.branch));
  if (!branchId) return <EmptyState title="You have no branch" />;
  const today = new Date();
  const from = DATE.test(param(sp.from) ?? "") ? param(sp.from)! : iso(new Date(today.getTime() - 6 * 86_400_000));
  const to = DATE.test(param(sp.to) ?? "") ? param(sp.to)! : iso(today);
  const res = await load<Jsonify<OeeReport>>(() => getOee(ctx.session, { branchId, from, to }));
  return (
    <>
      <PageHeader title="OEE" crumbs={[{ label: "Live board", href: `/monitoring?branch=${branchId}` }]}
        description="Overall equipment effectiveness per machine = availability × performance × quality, from the production calendar, recorded downtime, stage plans or routings, and recorded output. A dash means there is no basis for the figure, never zero." />
      <BranchFilter ctx={ctx} branchId={branchId} resetHref="/monitoring/oee">
        <FilterField id="f-from" label="From"><Input id="f-from" name="from" type="date" defaultValue={from} /></FilterField>
        <FilterField id="f-to" label="To"><Input id="f-to" name="to" type="date" defaultValue={to} /></FilterField>
      </BranchFilter>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="OEE" /> : (
        <>
          {!res.data.calendarDefined ? <Notice tone="warning" className="mb-4" title="No shifts in the production calendar">Without shifts there is no planned production time, so availability and OEE are unavailable. Performance falls back to the run minutes operators recorded.</Notice> : null}
          {res.data.summary ? (
            <div className="mb-4 grid gap-3 sm:grid-cols-4">
              {[["OEE", res.data.summary.oee], ["Availability", res.data.summary.availability], ["Performance", res.data.summary.performance], ["Quality", res.data.summary.quality]].map(([k, v]) => (
                <Card key={String(k)} className="p-3"><div className="text-xs text-muted-foreground">{k} · {res.data.summary!.machines} machine(s), time-weighted</div><div className="text-2xl font-semibold tabular-nums">{formatPct(v as number | null)}</div></Card>
              ))}
            </div>
          ) : null}
          {res.data.unattributedUnits !== "0" ? <Notice tone="info" className="mb-4">{formatQuantity(res.data.unattributedUnits)} units of output in this period were recorded on stages with no machine and couldn’t be attributed to one, so they’re not in any machine’s figures.</Notice> : null}
          <Card><Table>
            <THead><tr><TH>Machine</TH><TH className="text-right">Planned</TH><TH className="text-right">Unplanned stops</TH><TH className="text-right">Operating</TH><TH className="text-right">Units (good / total)</TH><TH className="text-right">Availability</TH><TH className="text-right">Performance</TH><TH className="text-right">Quality</TH><TH className="text-right">OEE</TH></tr></THead>
            <TBody>{res.data.machines.map((m) => (
              <TR key={m.machine.id}>
                <TD><div className="font-medium">{m.machine.code}</div><div className="text-xs text-muted-foreground">{m.workCentre.code}{m.allocated ? " · some output allocated by machine time" : ""}</div></TD>
                <TD className="text-right tabular-nums">{formatMinutes(m.plannedMinutes)}{m.plannedMaintenanceMinutes ? <div className="text-xs text-muted-foreground">after {formatMinutes(m.plannedMaintenanceMinutes)} planned maintenance</div> : null}</TD>
                <TD className="text-right tabular-nums">{formatMinutes(m.unplannedStopMinutes)}{Object.keys(m.lossByCategory).length ? <div className="text-xs text-muted-foreground">{Object.entries(m.lossByCategory).map(([c, v]) => `${humanize(c)} ${formatMinutes(v)}`).join(", ")}</div> : null}</TD>
                <TD className="text-right tabular-nums">{formatMinutes(m.operatingMinutes)}</TD>
                <TD className="text-right tabular-nums">{formatQuantity(m.units.good)} / {formatQuantity(m.units.total)}</TD>
                <TD className="text-right tabular-nums">{formatPct(m.availability)}</TD>
                <TD className="text-right tabular-nums">{formatPct(m.performance)}{m.performanceNote ? <div className="text-xs text-muted-foreground">{m.performanceNote}</div> : m.runBasis === "recorded run minutes" ? <div className="text-xs text-muted-foreground">vs recorded run minutes</div> : null}</TD>
                <TD className="text-right tabular-nums">{formatPct(m.quality)}</TD>
                <TD className="text-right text-base font-semibold tabular-nums">{formatPct(m.oee)}</TD>
              </TR>
            ))}</TBody>
          </Table></Card>
        </>
      )}
    </>
  );
}
