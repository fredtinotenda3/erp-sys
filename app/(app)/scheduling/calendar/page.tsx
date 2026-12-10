import { Plus, Trash2 } from "lucide-react";

import { getCalendar, type CalendarView } from "../../../../src/server/modules/scheduling/calendar-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { BranchFilter, pickBranch } from "../../../../components/features/scheduling/branch-filter";
import { Card } from "../../../../components/ui/card";
import { LocalTime } from "../../../../components/ui/local-time";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { ActiveBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { humanize } from "../../../../lib/format";
import { loadMachines, loadWorkCentres } from "../../../../lib/server/lookups";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Production calendar · Operis" };

const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export default async function CalendarPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="the production calendar" />;
  const sp = await searchParams;
  const branchId = pickBranch(ctx, param(sp.branch));
  if (!branchId) return <EmptyState title="You have no branch" />;
  const [res, wcs, machines] = await Promise.all([
    load<Jsonify<CalendarView>>(() => getCalendar(ctx.session, branchId)),
    loadWorkCentres(ctx, { branchId }),
    loadMachines(ctx, { branchId }),
  ]);
  const manage = ctx.can("schedule:manage");
  const scopeName = (e: { workCentreId: string | null; machineId: string | null }) =>
    e.machineId ? `Machine ${machines.byId.get(e.machineId)?.code ?? "?"}` : e.workCentreId ? `Work centre ${wcs.byId.get(e.workCentreId)?.code ?? "?"}` : "Whole branch";
  return (
    <>
      <PageHeader title="Production calendar" crumbs={[{ label: "Schedules", href: `/scheduling?branch=${branchId}` }]}
        description="When machines can run: shifts on their weekdays, in the branch's time zone, minus holidays and shutdowns. The scheduler, OEE and maintenance KPIs all use it." />
      <BranchFilter ctx={ctx} branchId={branchId} resetHref="/scheduling/calendar" />
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="the calendar" /> : (
        <div className="space-y-4">
          <Card className="p-4">
            <h2 className="mb-2 text-sm font-semibold">Time zone: {res.data.timeZone}</h2>
            {manage ? <ApiForm path={`/api/v1/scheduling/calendars/${branchId}`} method="PATCH" inline submitLabel="Set time zone" resetOnSuccess={false}
              fields={[{ name: "timeZone", label: "IANA time zone", required: true, defaultValue: res.data.timeZone, placeholder: "Africa/Harare" }]} /> : null}
          </Card>

          <Card className="p-4">
            <h2 className="mb-3 text-sm font-semibold">Shifts</h2>
            {res.data.shifts.length === 0 ? <p className="mb-3 text-sm text-muted-foreground">No shifts yet: without shifts there is no planned time, so nothing can be scheduled and availability is unavailable.</p> : (
              <Table>
                <THead><tr><TH>Shift</TH><TH>Hours</TH><TH>Days</TH><TH>Status</TH><TH /></tr></THead>
                <TBody>{res.data.shifts.map((s) => (
                  <TR key={s.id}>
                    <TD className="font-medium">{s.name}</TD><TD className="tabular-nums">{s.start}–{s.end}{s.overnight ? " (overnight)" : ""}</TD>
                    <TD>{s.weekdays.map((d) => DAYS[d - 1]).join(", ")}</TD><TD><ActiveBadge active={s.isActive} /></TD>
                    <TD>{manage ? <ApiForm path={`/api/v1/scheduling/shifts/${s.id}`} method="PATCH" extraBody={{ isActive: !s.isActive }} submitLabel={s.isActive ? "Deactivate" : "Activate"} /> : null}</TD>
                  </TR>
                ))}</TBody>
              </Table>
            )}
            {manage ? (
              <div className="mt-4 border-t border-border pt-4">
                <ApiForm path={`/api/v1/scheduling/calendars/${branchId}/shifts`} submitLabel={<><Plus /> Add shift</>}
                  fields={[
                    { name: "name", label: "Name", required: true, placeholder: "Day" },
                    { name: "start", label: "Start (HH:MM)", required: true, placeholder: "06:00" },
                    { name: "end", label: "End (HH:MM, 24:00 = midnight)", required: true, placeholder: "14:00" },
                    { name: "weekdays", label: "Weekdays (1 = Mon … 7 = Sun)", type: "weekdays", required: true, defaultValue: "1,2,3,4,5" },
                  ]} />
              </div>
            ) : null}
          </Card>

          <Card className="p-4">
            <h2 className="mb-3 text-sm font-semibold">Holidays and shutdowns</h2>
            {res.data.exceptions.length === 0 ? <p className="mb-3 text-sm text-muted-foreground">None in the coming four months.</p> : (
              <Table>
                <THead><tr><TH>Kind</TH><TH>Applies to</TH><TH>From</TH><TH>To</TH><TH>Reason</TH><TH /></tr></THead>
                <TBody>{res.data.exceptions.map((e) => (
                  <TR key={e.id}>
                    <TD>{humanize(e.kind)}</TD><TD>{scopeName(e)}</TD><TD><LocalTime iso={e.startsAt} /></TD><TD><LocalTime iso={e.endsAt} /></TD><TD>{e.reason}</TD>
                    <TD>{manage ? <ApiForm path={`/api/v1/scheduling/calendar-exceptions/${e.id}`} method="DELETE" variant="destructive" confirm="Remove this exception?" submitLabel={<Trash2 aria-label="Remove" />} /> : null}</TD>
                  </TR>
                ))}</TBody>
              </Table>
            )}
            {manage ? (
              <div className="mt-4 border-t border-border pt-4">
                <ApiForm path={`/api/v1/scheduling/calendars/${branchId}/exceptions`} submitLabel={<><Plus /> Add</>}
                  fields={[
                    { name: "kind", label: "Kind", type: "select", required: true, defaultValue: "holiday", options: [{ value: "holiday", label: "Holiday" }, { value: "shutdown", label: "Shutdown" }, { value: "other", label: "Other" }] },
                    { name: "startsAt", label: "From", type: "datetime", required: true },
                    { name: "endsAt", label: "To", type: "datetime", required: true },
                    { name: "workCentreId", label: "Only this work centre", type: "select", options: wcs.list.map((w) => ({ value: w.id, label: `${w.code} · ${w.name}` })) },
                    { name: "machineId", label: "Only this machine", type: "select", options: machines.list.map((m) => ({ value: m.id, label: `${m.code} · ${m.name}` })) },
                    { name: "reason", label: "Reason", required: true, minLength: 3, placeholder: "Public holiday" },
                  ]} />
              </div>
            ) : null}
          </Card>
        </div>
      )}
    </>
  );
}
