import { Plus } from "lucide-react";

import { listPlans, type PlanView } from "../../../../src/server/modules/maintenance/maintenance-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { MaintenancePlanStateBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { loadMachines } from "../../../../lib/server/lookups";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Preventive maintenance plans · Operis" };

export default async function PlansPage() {
  const ctx = await getPageContext();
  if (!ctx.can("maintenance:read")) return <AccessDenied what="maintenance plans" />;
  const [res, machines] = await Promise.all([load<Jsonify<PlanView>[]>(() => listPlans(ctx.session)), loadMachines(ctx)]);
  const manage = ctx.can("maintenance:manage");
  return (
    <>
      <PageHeader title="Preventive maintenance plans" crumbs={[{ label: "Work orders", href: "/maintenance/work-orders" }]}
        description="Recurring service per machine, every N days and/or every N running hours (from recorded machine time). A plan raises one work order per due date; completing it moves the plan on." />
      {manage ? (
        <Card className="mb-4 p-4"><h2 className="mb-3 text-sm font-semibold">New plan</h2>
          <ApiForm path="/api/v1/maintenance/plans" submitLabel={<><Plus /> Create plan</>}
            fields={[
              { name: "machineId", label: "Machine", type: "select", required: true, options: machines.list.map((m) => ({ value: m.id, label: `${m.code} · ${m.name}` })) },
              { name: "name", label: "Name", required: true, placeholder: "Monthly service" },
              { name: "intervalDays", label: "Every (days)", type: "number" },
              { name: "intervalRunHours", label: "Every (running hours)", type: "number" },
              { name: "estimatedMinutes", label: "Takes (minutes)", type: "number", required: true },
              { name: "startDate", label: "Counting from", type: "date", hint: "Blank = today" },
              { name: "tasks", label: "Tasks", type: "textarea", required: true, minLength: 3, placeholder: "Grease guides, check heater bands, replace filters" },
            ]} />
        </Card>
      ) : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="plans" /> : res.data.length === 0 ? <EmptyState title="No preventive plans yet" /> : (
        <Card><Table>
          <THead><tr><TH>Plan</TH><TH>Machine</TH><TH>Interval</TH><TH>Last done</TH><TH>Next due</TH><TH>State</TH><TH /></tr></THead>
          <TBody>{res.data.map((p) => (
            <TR key={p.id}>
              <TD><div className="font-medium">{p.name}</div><div className="max-w-md truncate text-xs text-muted-foreground" title={p.tasks}>{p.tasks}</div></TD>
              <TD>{p.machine.code}</TD>
              <TD>{[p.intervalDays ? `${p.intervalDays} days` : null, p.intervalRunHours ? `${p.intervalRunHours} run h (${p.hoursRemaining} left)` : null].filter(Boolean).join(" / ")}</TD>
              <TD>{formatDate(p.lastDoneOn)}</TD><TD>{formatDate(p.nextDueDate)}</TD>
              <TD><MaintenancePlanStateBadge status={p.state} /></TD>
              <TD>{manage ? <ApiForm path={`/api/v1/maintenance/plans/${p.id}`} method="PATCH" extraBody={{ isActive: !p.isActive }} submitLabel={p.isActive ? "Deactivate" : "Activate"} /> : null}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
