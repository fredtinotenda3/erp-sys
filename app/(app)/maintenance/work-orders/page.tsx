import Link from "next/link";
import { Plus, RefreshCw } from "lucide-react";

import { listWorkOrders, type WorkOrderView } from "../../../../src/server/modules/maintenance/maintenance-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Money } from "../../../../components/ui/provenance";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { MaintenanceWorkOrderStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { loadMachines } from "../../../../lib/server/lookups";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Maintenance work orders · Operis" };
const STATUSES = ["open", "scheduled", "in_progress", "completed", "cancelled"];

export default async function WorkOrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("maintenance:read")) return <AccessDenied what="maintenance" />;
  const sp = await searchParams;
  const status = STATUSES.includes(param(sp.status) ?? "") ? param(sp.status) : undefined;
  const view = param(sp.view) ?? (status ? "all" : "open");
  const machineId = param(sp.machine);
  const [res, machines] = await Promise.all([
    load<Jsonify<WorkOrderView>[]>(() => listWorkOrders(ctx.session, { status, open: view === "open" && !status ? true : undefined, machineId })),
    loadMachines(ctx),
  ]);
  const manage = ctx.can("maintenance:manage");
  return (
    <>
      <PageHeader title="Maintenance work orders" description="Preventive work from plans and corrective work for breakdowns: schedule it (the machine is blocked in the production calendar), start it (the machine goes down), issue spare parts from stock, and complete it with the cost."
        actions={manage ? <ApiForm path="/api/v1/maintenance/plans/generate" extraBody={{ withinDays: 14 }} submitLabel={<><RefreshCw /> Raise due preventive work</>} pendingLabel="Checking plans…" /> : null} />
      <FilterBar resetHref="/maintenance/work-orders">
        <FilterField id="f-view" label="Show"><Select id="f-view" name="view" defaultValue={view}><option value="open">Open work</option><option value="all">All</option></Select></FilterField>
        <FilterField id="f-status" label="Status"><Select id="f-status" name="status" defaultValue={status ?? ""}><option value="">Any</option>{STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
        <FilterField id="f-machine" label="Machine"><Select id="f-machine" name="machine" defaultValue={machineId ?? ""}><option value="">Any</option>{machines.list.map((m) => <option key={m.id} value={m.id}>{m.code} · {m.name}</option>)}</Select></FilterField>
      </FilterBar>
      {manage ? (
        <Card className="mb-4 p-4">
          <h2 className="mb-3 text-sm font-semibold">Report a fault (corrective work order)</h2>
          <ApiForm path="/api/v1/maintenance/work-orders" idempotent redirectTo="/maintenance/work-orders/{id}" submitLabel={<><Plus /> Create work order</>}
            fields={[
              { name: "machineId", label: "Machine", type: "select", required: true, options: machines.list.map((m) => ({ value: m.id, label: `${m.code} · ${m.name}` })) },
              { name: "title", label: "What's wrong", required: true, minLength: 3, placeholder: "Heater band failed on zone 3" },
              { name: "priority", label: "Priority", type: "select", required: true, defaultValue: "normal", options: ["low", "normal", "high", "urgent"].map((p) => ({ value: p, label: humanize(p) })) },
              { name: "dueDate", label: "Due", type: "date" },
              { name: "description", label: "Details", type: "textarea" },
            ]} />
        </Card>
      ) : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="work orders" /> : res.data.length === 0 ? <EmptyState title="No work orders match" /> : (
        <Card><Table>
          <THead><tr><TH>Work order</TH><TH>Machine</TH><TH>Kind</TH><TH>Title</TH><TH>Priority</TH><TH>Due</TH><TH>Status</TH><TH className="text-right">Cost</TH></tr></THead>
          <TBody>{res.data.map((w) => (
            <TR key={w.id}>
              <TD><Link className="font-medium text-primary hover:underline" href={`/maintenance/work-orders/${w.id}`}>{w.woNumber}</Link></TD>
              <TD>{w.machine?.code ?? "—"}</TD><TD>{humanize(w.kind)}</TD><TD>{w.title}</TD><TD>{humanize(w.priority)}</TD>
              <TD className={w.overdue ? "font-medium text-destructive" : undefined}>{formatDate(w.dueDate)}{w.overdue ? " (overdue)" : ""}</TD>
              <TD><MaintenanceWorkOrderStatusBadge status={w.status} /></TD>
              <TD className="text-right">{w.totalCost.length ? w.totalCost.map((c) => <div key={c.currency}><Money amount={c.amount} currency={c.currency} /></div>) : "—"}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
