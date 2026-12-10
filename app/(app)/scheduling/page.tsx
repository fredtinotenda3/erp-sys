import Link from "next/link";
import { CalendarClock, Play } from "lucide-react";

import { listSchedules } from "../../../src/server/modules/scheduling/scheduler-service";
import { ApiForm } from "../../../components/features/shared/api-form";
import { BranchFilter, pickBranch } from "../../../components/features/scheduling/branch-filter";
import { Card } from "../../../components/ui/card";
import { PageHeader } from "../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../components/ui/states";
import { ScheduleStatusBadge } from "../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../components/ui/table";
import { formatDateTimeUtc, humanize } from "../../../lib/format";
import type { Jsonify } from "../../../lib/jsonify";
import { getPageContext, load, param } from "../../../lib/server/page-context";

export const metadata = { title: "Schedules · Operis" };

export default async function SchedulesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="production schedules" />;
  const sp = await searchParams;
  const branchId = pickBranch(ctx, param(sp.branch));
  if (!branchId) return <EmptyState title="You have no branch to schedule" />;
  const res = await load<Jsonify<Awaited<ReturnType<typeof listSchedules>>>>(() => listSchedules(ctx.session, { branchId }));
  return (
    <>
      <PageHeader
        title="Production schedules"
        description="Finite-capacity schedules: every open job's routing placed on real machine time from the production calendar. Run the scheduler, review the draft, then publish it as the shop floor's dispatch list."
        actions={<Link href={`/scheduling/calendar?branch=${branchId}`} className="text-sm text-primary hover:underline"><CalendarClock className="mr-1 inline size-4" />Production calendar</Link>}
      />
      <BranchFilter ctx={ctx} branchId={branchId} resetHref="/scheduling" />
      {ctx.can("schedule:manage") ? (
        <Card className="mb-4 p-4">
          <h2 className="mb-3 text-sm font-semibold">Run the scheduler for {ctx.branchName(branchId)}</h2>
          <ApiForm
            path="/api/v1/scheduling/schedules"
            extraBody={{ branchId }}
            redirectTo="/scheduling/{id}"
            submitLabel={<><Play /> Run scheduler</>}
            pendingLabel="Scheduling…"
            inline
            fields={[
              { name: "rule", label: "Sequence by", type: "select", required: true, defaultValue: "due_date", options: [{ value: "due_date", label: "Due date" }, { value: "priority", label: "Priority" }, { value: "shortest", label: "Shortest work first" }] },
              { name: "horizonDays", label: "Horizon (days)", type: "number", defaultValue: 28, className: "w-32" },
              { name: "start", label: "Start (blank = now)", type: "datetime" },
              { name: "groupByProduct", label: "Group jobs of the same product (save setups)", type: "checkbox" },
            ]}
          />
        </Card>
      ) : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="schedules" /> : res.data.length === 0 ? <EmptyState title="No schedules yet">Set up shifts in the production calendar and an active routing per product, then run the scheduler.</EmptyState> : (
        <Card><Table>
          <THead><tr><TH>Created</TH><TH>Status</TH><TH>Rule</TH><TH>Horizon</TH><TH className="text-right">Operations</TH><TH className="text-right">Unscheduled</TH></tr></THead>
          <TBody>{res.data.map((s) => (
            <TR key={s.id}>
              <TD><Link className="font-medium text-primary hover:underline" href={`/scheduling/${s.id}`}>{formatDateTimeUtc(s.createdAt)}</Link></TD>
              <TD><ScheduleStatusBadge status={s.status} /></TD>
              <TD>{humanize(s.rule)}{s.groupByProduct ? " · grouped" : ""}</TD>
              <TD>{formatDateTimeUtc(s.horizonStart)} → {formatDateTimeUtc(s.horizonEnd)}</TD>
              <TD className="text-right tabular-nums">{s.operations}</TD>
              <TD className="text-right tabular-nums">{s.unscheduled}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
