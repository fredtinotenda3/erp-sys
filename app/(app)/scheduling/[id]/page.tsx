import Link from "next/link";
import { notFound } from "next/navigation";
import { Send, Trash2 } from "lucide-react";

import { getSchedule, type ScheduleView } from "../../../../src/server/modules/scheduling/scheduler-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { formatMinutes } from "../../../../components/features/scheduling/branch-filter";
import { Card } from "../../../../components/ui/card";
import { LocalTime } from "../../../../components/ui/local-time";
import { Notice } from "../../../../components/ui/notice";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../components/ui/states";
import { ScheduleStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, formatQuantity, humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, UUID_RE } from "../../../../lib/server/page-context";

export const metadata = { title: "Schedule · Operis" };

// A stable colour per job so its operations read as one across machines.
const HUES = [210, 150, 30, 280, 0, 190, 90, 330, 60, 250];
const hue = (jobId: string) => HUES[parseInt(jobId.slice(0, 6), 16) % HUES.length];

export default async function SchedulePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="production schedules" />;
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const res = await load<Jsonify<ScheduleView>>(() => getSchedule(ctx.session, id));
  if (!res.ok) return res.status === 404 ? notFound() : <LoadFailure status={res.status} message={res.message} what="this schedule" />;
  const s = res.data;
  // Scale the timeline to the work actually scheduled (at least 8 hours), not the whole horizon: a few hours of
  // work on a 4-week horizon would otherwise be a sliver.
  const t0 = s.operations.length ? Math.min(...s.operations.map((o) => Date.parse(o.plannedStart))) : Date.parse(s.horizonStart);
  const t1 = s.operations.length ? Math.max(t0 + 8 * 3_600_000, ...s.operations.map((o) => Date.parse(o.plannedEnd))) : Date.parse(s.horizonEnd);
  const span = Math.max(t1 - t0, 1);
  const machines = [...new Map(s.operations.map((o) => [o.machine.id, o.machine])).values()].sort((a, b) => a.code.localeCompare(b.code));
  const manage = ctx.can("schedule:manage");
  return (
    <>
      <PageHeader
        title={<span className="flex items-center gap-2">Schedule <ScheduleStatusBadge status={s.status} /></span>}
        crumbs={[{ label: "Schedules", href: "/scheduling" }]}
        description={`${ctx.branchName(s.branchId)} · sequenced by ${humanize(s.rule).toLowerCase()}${s.groupByProduct ? ", grouped by product" : ""}`}
        actions={manage && s.status === "draft" ? (
          <div className="flex gap-2">
            <ApiForm path={`/api/v1/scheduling/schedules/${s.id}/publish`} submitLabel={<><Send /> Publish</>} pendingLabel="Publishing…" confirm="Publish this schedule? It replaces the branch's current dispatch list." />
            <ApiForm path={`/api/v1/scheduling/schedules/${s.id}`} method="DELETE" variant="destructive" submitLabel={<><Trash2 /> Delete draft</>} confirm="Delete this draft schedule?" redirectTo="/scheduling" />
          </div>
        ) : null}
      />
      <div className="mb-4 grid gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {[["Jobs", s.summary.jobs], ["Late", s.summary.late], ["Operations", s.summary.operations], ["Changeovers saved", s.summary.changeoversSaved], ["Setup", formatMinutes(s.summary.setupMinutes)], ["Run", formatMinutes(s.summary.runMinutes)]].map(([k, v]) => (
          <Card key={String(k)} className="p-3"><div className="text-xs text-muted-foreground">{k}</div><div className="text-lg font-semibold tabular-nums">{v}</div></Card>
        ))}
      </div>
      {s.unscheduled.length > 0 ? (
        <Notice tone="warning" title={`${s.unscheduled.length} job(s) not scheduled`} className="mb-4">
          <ul className="list-disc pl-5">{s.unscheduled.map((u) => <li key={u.jobId}><Link className="text-primary hover:underline" href={`/production/jobs/${u.jobId}`}>{u.jobNumber}</Link>: {u.reason}</li>)}</ul>
        </Notice>
      ) : null}

      <Card className="mb-4 p-4">
        <h2 className="mb-1 text-sm font-semibold">Machine timeline</h2>
        <p className="mb-3 text-xs text-muted-foreground"><LocalTime iso={new Date(t0).toISOString()} /> → <LocalTime iso={new Date(t1).toISOString()} /> (horizon to <LocalTime iso={s.horizonEnd} />). Hover a bar for details.</p>
        {machines.length === 0 ? <p className="text-sm text-muted-foreground">Nothing was scheduled.</p> : (
          <div className="space-y-2">
            {machines.map((m) => (
              <div key={m.id} className="flex items-center gap-3">
                <Link href={`/scheduling/dispatch/${m.id}`} className="w-28 shrink-0 truncate text-sm font-medium text-primary hover:underline" title={m.name}>{m.code}</Link>
                <div className="relative h-7 flex-1 rounded bg-muted" role="list" aria-label={`Operations on ${m.code}`}>
                  {s.operations.filter((o) => o.machine.id === m.id).map((o) => {
                    const left = ((Date.parse(o.plannedStart) - t0) / span) * 100;
                    const width = Math.max(((Date.parse(o.plannedEnd) - Date.parse(o.plannedStart)) / span) * 100, 0.4);
                    return (
                      <div key={o.id} role="listitem" className="absolute top-0.5 h-6 overflow-hidden rounded px-1 text-[10px] leading-6 text-white" style={{ left: `${left}%`, width: `${width}%`, background: `hsl(${hue(o.jobId)} 55% 42%)` }}
                        title={`${o.jobNumber} · ${o.seq} ${o.operationName} · ${o.quantity} units · setup ${o.setupMinutes} min${o.changeoverSaved ? " (saved)" : ""}, run ${o.runMinutes} min`}>
                        {o.jobNumber}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>

      <Card className="mb-4"><Table>
        <THead><tr><TH>#</TH><TH>Job</TH><TH>Product</TH><TH>Priority</TH><TH>Due</TH><TH>Start</TH><TH>Finish</TH><TH>Status</TH>{s.status === "draft" ? <TH>Published finish</TH> : null}</tr></THead>
        <TBody>{s.jobs.map((j) => (
          <TR key={j.jobId}>
            <TD className="tabular-nums">{j.sequence}</TD>
            <TD><Link className="font-medium text-primary hover:underline" href={`/production/jobs/${j.jobId}`}>{j.jobNumber}</Link></TD>
            <TD>{j.product.sku}</TD><TD>{humanize(j.priority)}</TD><TD>{formatDate(j.dueDate)}</TD>
            <TD><LocalTime iso={j.start} /></TD><TD><LocalTime iso={j.end} /></TD>
            <TD>{j.late ? <span className="font-medium text-destructive">Late by {j.lateByHours} h</span> : j.dueDate ? "On time" : "No due date"}</TD>
            {s.status === "draft" ? <TD>{j.previousPublishedEnd ? <LocalTime iso={j.previousPublishedEnd} /> : "—"}</TD> : null}
          </TR>
        ))}</TBody>
      </Table></Card>

      <Card><Table>
        <THead><tr><TH>Machine</TH><TH>Job</TH><TH>Operation</TH><TH className="text-right">Quantity</TH><TH>Start</TH><TH>Finish</TH><TH className="text-right">Setup</TH><TH className="text-right">Run</TH></tr></THead>
        <TBody>{s.operations.map((o) => (
          <TR key={o.id}>
            <TD>{o.machine.code}</TD><TD>{o.jobNumber}</TD><TD>{o.seq} · {o.operationName}</TD><TD className="text-right tabular-nums">{formatQuantity(o.quantity)}</TD>
            <TD><LocalTime iso={o.plannedStart} /></TD><TD><LocalTime iso={o.plannedEnd} /></TD>
            <TD className="text-right tabular-nums">{o.changeoverSaved ? "saved" : formatMinutes(o.setupMinutes)}</TD><TD className="text-right tabular-nums">{formatMinutes(o.runMinutes)}</TD>
          </TR>
        ))}</TBody>
      </Table></Card>
    </>
  );
}
