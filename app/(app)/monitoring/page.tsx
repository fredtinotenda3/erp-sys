import Link from "next/link";

import { getProductionBoard, getScheduleAdherence, type ProductionBoard, type ScheduleAdherence } from "../../../src/server/modules/scheduling/oee-service";
import { BranchFilter, formatMinutes, formatPct, pickBranch } from "../../../components/features/scheduling/branch-filter";
import { Card } from "../../../components/ui/card";
import { LocalTime } from "../../../components/ui/local-time";
import { PageHeader } from "../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { MachineStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { formatQuantity, humanize } from "../../../lib/format";
import type { Jsonify } from "../../../lib/jsonify";
import { getPageContext, load, param } from "../../../lib/server/page-context";

export const metadata = { title: "Live production board · Operis" };
export const dynamic = "force-dynamic";

const STATE_LABEL: Record<string, string> = { on_time: "Finished on time", late: "Finished late", overdue: "Overdue", in_progress: "In progress", not_started: "Should have started", upcoming: "Upcoming", cancelled: "Cancelled" };

export default async function BoardPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="the production board" />;
  const sp = await searchParams;
  const branchId = pickBranch(ctx, param(sp.branch));
  if (!branchId) return <EmptyState title="You have no branch" />;
  const [board, adh] = await Promise.all([
    load<Jsonify<ProductionBoard>>(() => getProductionBoard(ctx.session, branchId)),
    load<Jsonify<ScheduleAdherence>>(() => getScheduleAdherence(ctx.session, branchId)),
  ]);
  return (
    <>
      <PageHeader title="Live production board" description="Each machine now: status, open downtime, the job running, the next scheduled operation, and today's output against what the published schedule planned to finish by now. Reload for the latest." actions={<Link href={`/monitoring/oee?branch=${branchId}`} className="text-sm text-primary hover:underline">OEE →</Link>} />
      <BranchFilter ctx={ctx} branchId={branchId} resetHref="/monitoring" />
      {!board.ok ? <LoadFailure status={board.status} message={board.message} what="the board" /> : board.data.machines.length === 0 ? <EmptyState title="No machines in this branch" /> : (
        <>
          <p className="mb-3 text-xs text-muted-foreground">As of <LocalTime iso={board.data.asOf} /> · “Today” runs from midnight in {board.data.timeZone}.{board.data.scheduleId ? null : " No published schedule, so there is no plan to compare with."}</p>
          <div className="mb-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {board.data.machines.map((m) => (
              <Card key={m.machine.id} className={`p-4 ${m.openDowntime ? "border-status-danger" : ""}`}>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <div><div className="font-semibold">{m.machine.code}</div><div className="text-xs text-muted-foreground">{m.machine.name} · {m.workCentre.code}</div></div>
                  <MachineStatusBadge status={m.machine.status} />
                </div>
                {m.openDowntime ? <p className="mb-2 rounded bg-status-danger-bg p-2 text-sm text-status-danger">Down {formatMinutes(m.openDowntime.minutes)}: {humanize(m.openDowntime.category)} — {m.openDowntime.reason}</p> : null}
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm">
                  <dt className="text-muted-foreground">Running</dt>
                  <dd>{m.current ? <><Link className="text-primary hover:underline" href={`/production/jobs/${m.current.jobId}`}>{m.current.jobNumber}</Link> · {m.current.stage} ({m.current.product.sku})</> : "—"}</dd>
                  <dt className="text-muted-foreground">Next</dt>
                  <dd>{m.next ? <>{m.next.jobNumber ?? "?"} · {m.next.operationName} at <LocalTime iso={m.next.plannedStart} /></> : "—"}</dd>
                  <dt className="text-muted-foreground">Today</dt>
                  <dd className="tabular-nums">{formatQuantity(m.today.good)} good of {formatQuantity(m.today.total)}{m.today.plannedToFinishByNow !== null ? ` · plan by now ${formatQuantity(m.today.plannedToFinishByNow)}` : ""}</dd>
                </dl>
                <Link className="mt-2 inline-block text-xs text-primary hover:underline" href={`/scheduling/dispatch/${m.machine.id}`}>Dispatch list →</Link>
              </Card>
            ))}
          </div>
        </>
      )}
      <h2 className="mb-2 text-base font-semibold">Schedule adherence</h2>
      {!adh.ok ? <LoadFailure status={adh.status} message={adh.message} what="schedule adherence" /> : !adh.data.scheduleId ? <EmptyState title="No published schedule" /> : (
        <>
          <p className="mb-3 text-sm">Published <LocalTime iso={adh.data.publishedAt} /> · on-time completion <strong>{formatPct(adh.data.adherence)}</strong> of jobs due so far.</p>
          <Card><Table>
            <THead><tr><TH>Job</TH><TH>State</TH><TH>Planned start</TH><TH>Actual start</TH><TH>Planned finish</TH><TH>Actual finish</TH><TH className="text-right">Finish delay</TH></tr></THead>
            <TBody>{adh.data.jobs.map((j) => (
              <TR key={j.jobId}>
                <TD><Link className="font-medium text-primary hover:underline" href={`/production/jobs/${j.jobId}`}>{j.jobNumber}</Link></TD>
                <TD className={j.state === "late" || j.state === "overdue" || j.state === "not_started" ? "text-destructive" : undefined}>{STATE_LABEL[j.state] ?? humanize(j.state)}</TD>
                <TD><LocalTime iso={j.plannedStart} /></TD><TD><LocalTime iso={j.actualStart} /></TD><TD><LocalTime iso={j.plannedEnd} /></TD><TD><LocalTime iso={j.actualEnd} /></TD>
                <TD className="text-right tabular-nums">{j.finishDelayMinutes === null ? "—" : formatMinutes(Math.max(j.finishDelayMinutes, 0))}</TD>
              </TR>
            ))}</TBody>
          </Table></Card>
        </>
      )}
    </>
  );
}
