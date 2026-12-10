import { getSpcChart, listSpcCharacteristics, type SpcChart } from "../../../../src/server/modules/quality-management/qms-service";
import { SpcCharts } from "../../../../components/features/quality/spc-chart";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { Input } from "../../../../components/ui/input";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, param, UUID_RE } from "../../../../lib/server/page-context";

export const metadata = { title: "SPC · Operis" };

export default async function SpcPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="SPC" />;
  const sp = await searchParams;
  const c = param(sp.c);
  const limit = Number(param(sp.limit) ?? 100);
  const chars = await load<Awaited<ReturnType<typeof listSpcCharacteristics>>>(() => listSpcCharacteristics(ctx.session));
  const chart = c && UUID_RE.test(c) ? await load<Jsonify<SpcChart>>(() => getSpcChart(ctx.session, c, { limit: Number.isFinite(limit) ? limit : 100 })) : null;
  return (
    <>
      <PageHeader title="Statistical process control" description="Individuals and moving-range charts per characteristic, from job inspections and incoming inspections together. Control limits come from the data (mean ± 2.66 × average moving range); signals flag points beyond the limits, 8 in a row on one side, or 6 in a row rising or falling. Capability (Cp, Cpk) compares the spread with the specification limits." />
      <FilterBar resetHref="/quality/spc">
        <FilterField id="f-c" label="Characteristic" className="min-w-80">
          <Select id="f-c" name="c" defaultValue={c ?? ""}>
            <option value="">Choose…</option>
            {chars.ok ? chars.data.map((x) => <option key={x.id} value={x.id}>{x.sku} · {x.plan} ({humanize(x.stage)}) · {x.name} — {x.points} pts</option>) : null}
          </Select>
        </FilterField>
        <FilterField id="f-limit" label="Last N points"><Input id="f-limit" name="limit" inputMode="numeric" defaultValue={String(limit)} className="w-24" /></FilterField>
      </FilterBar>
      {!chars.ok ? <LoadFailure status={chars.status} message={chars.message} what="characteristics" /> : !chart ? <EmptyState title="Choose a characteristic" /> : !chart.ok ? <LoadFailure status={chart.status} message={chart.message} what="the chart" /> : (
        <>
          <h2 className="mb-2 text-base font-semibold">{chart.data.characteristic.name}{chart.data.characteristic.uom ? ` (${chart.data.characteristic.uom})` : ""} · {chart.data.plan.item.sku}</h2>
          {!chart.data.enoughData ? <Notice tone="info">Only {chart.data.count} measurement(s): control limits need at least 5.</Notice> : (
            <>
              <div className="mb-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
                {[
                  ["In control", chart.data.inControl ? "Yes" : "No — see signals"],
                  ["Points", chart.data.count],
                  ["Mean", chart.data.limits.mean],
                  ["σ (MR̄ / 1.128)", chart.data.capability?.sigma ?? "—"],
                  ["Cp", chart.data.capability?.cp ?? "—"],
                  ["Cpk", chart.data.capability?.cpk ?? "—"],
                ].map(([k, v]) => <Card key={String(k)} className="p-3"><div className="text-xs text-muted-foreground">{k}</div><div className={`text-lg font-semibold tabular-nums ${k === "In control" && !(chart.data.enoughData && chart.data.inControl) ? "text-destructive" : ""}`}>{v}</div></Card>)}
              </div>
              <Card className="mb-4 p-4">
                <SpcCharts points={chart.data.points} limits={chart.data.limits} specMin={chart.data.characteristic.min === null ? null : Number(chart.data.characteristic.min)} specMax={chart.data.characteristic.max === null ? null : Number(chart.data.characteristic.max)} />
              </Card>
              {chart.data.points.some((p) => p.signals.length) ? (
                <Card><Table>
                  <THead><tr><TH>When (UTC)</TH><TH>Source</TH><TH className="text-right">Value</TH><TH>Signal</TH></tr></THead>
                  <TBody>{chart.data.points.filter((p) => p.signals.length).map((p, i) => <TR key={i}><TD>{p.at.slice(0, 16).replace("T", " ")}</TD><TD>{humanize(p.source)}{p.ref ? ` · ${p.ref}` : ""}</TD><TD className="text-right tabular-nums">{p.value}</TD><TD>{p.signals.join("; ")}</TD></TR>)}</TBody>
                </Table></Card>
              ) : null}
            </>
          )}
        </>
      )}
    </>
  );
}
