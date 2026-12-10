import { notFound } from "next/navigation";
import { CalendarClock, CircleCheck, Package, Play, X } from "lucide-react";

import { getWorkOrder, type WorkOrderView } from "../../../../../src/server/modules/maintenance/maintenance-service";
import { ApiForm } from "../../../../../components/features/shared/api-form";
import { PostAction } from "../../../../../components/features/shared/post-action";
import { Card } from "../../../../../components/ui/card";
import { LocalTime } from "../../../../../components/ui/local-time";
import { PageHeader } from "../../../../../components/ui/page-header";
import { Money } from "../../../../../components/ui/provenance";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { MaintenanceWorkOrderStatusBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, formatQuantity, humanize } from "../../../../../lib/format";
import type { Jsonify } from "../../../../../lib/jsonify";
import { loadItems, loadWarehouses } from "../../../../../lib/server/lookups";
import { getPageContext, load, UUID_RE } from "../../../../../lib/server/page-context";

export const metadata = { title: "Work order · Operis" };

export default async function WorkOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("maintenance:read")) return <AccessDenied what="maintenance" />;
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const res = await load<Jsonify<WorkOrderView>>(() => getWorkOrder(ctx.session, id));
  if (!res.ok) return res.status === 404 ? notFound() : <LoadFailure status={res.status} message={res.message} what="this work order" />;
  const w = res.data;
  const manage = ctx.can("maintenance:manage");
  const execute = ctx.can("maintenance:execute");
  const [parts, warehouses] = w.status === "in_progress" && execute ? await Promise.all([loadItems(ctx, { itemType: "spare_part", isActive: true }), loadWarehouses(ctx)]) : [null, null];
  const row = (k: string, v: React.ReactNode) => <div className="flex justify-between gap-4 border-b border-border py-1.5 text-sm last:border-0"><dt className="text-muted-foreground">{k}</dt><dd className="text-right">{v}</dd></div>;
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-2">{w.woNumber} <MaintenanceWorkOrderStatusBadge status={w.status} /></span>} crumbs={[{ label: "Work orders", href: "/maintenance/work-orders" }]} description={w.title}
        actions={<div className="flex flex-wrap gap-2">
          {execute && ["open", "scheduled"].includes(w.status) ? <ApiForm path={`/api/v1/maintenance/work-orders/${w.id}/start`} submitLabel={<><Play /> Start</>} confirm="Start the work? The machine is marked down until the work order is completed." /> : null}
          {manage && ["open", "scheduled"].includes(w.status) ? <PostAction path={`/api/v1/maintenance/work-orders/${w.id}/cancel`} label="Cancel" icon={<X />} variant="outline" title="Cancel this work order?" reason={{ field: "reason", label: "Reason", minLength: 5 }} /> : null}
        </div>} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4"><dl>
          {row("Machine", w.machine ? `${w.machine.code} · ${w.machine.name}` : "—")}
          {row("Kind", `${humanize(w.kind)}${w.plan ? ` (plan: ${w.plan.name})` : ""}`)}
          {row("Priority", humanize(w.priority))}
          {row("Due", <span className={w.overdue ? "text-destructive" : undefined}>{formatDate(w.dueDate)}{w.overdue ? " (overdue)" : ""}</span>)}
          {row("Planned window", w.plannedStart ? <><LocalTime iso={w.plannedStart} /> → <LocalTime iso={w.plannedEnd} /></> : "—")}
          {row("Started", <LocalTime iso={w.startedAt} />)}
          {row("Completed", <LocalTime iso={w.completedAt} />)}
          {w.description ? row("Details", w.description) : null}
          {w.resolution ? row("Resolution", w.resolution) : null}
          {w.failureCode ? row("Failure code", w.failureCode) : null}
          {w.rootCause ? row("Root cause", w.rootCause) : null}
          {w.cancelledReason ? row("Cancelled", w.cancelledReason) : null}
          {w.labourMinutes !== null ? row("Labour", `${w.labourMinutes} min${w.labourCost ? ` · ${w.labourCost} ${w.currency}` : ""}`) : null}
          {w.contractorCost ? row("Contractor", <Money amount={w.contractorCost} currency={w.currency} />) : null}
          {row("Total cost", w.totalCost.length ? w.totalCost.map((c) => <div key={c.currency}><Money amount={c.amount} currency={c.currency} /></div>) : "—")}
        </dl></Card>
        <div className="space-y-4">
          {manage && ["open", "scheduled"].includes(w.status) ? (
            <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Plan the work window</h2>
              <ApiForm path={`/api/v1/maintenance/work-orders/${w.id}/schedule`} submitLabel={<><CalendarClock /> Book window</>} resetOnSuccess={false}
                fields={[{ name: "plannedStart", label: "From", type: "datetime", required: true }, { name: "plannedEnd", label: "To", type: "datetime", required: true }]} />
              <p className="mt-2 text-xs text-muted-foreground">The scheduler keeps the machine free during a booked window.</p>
            </Card>
          ) : null}
          {execute && w.status === "in_progress" && parts && warehouses ? (
            <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Issue a spare part</h2>
              <ApiForm path={`/api/v1/maintenance/work-orders/${w.id}/parts`} idempotent submitLabel={<><Package /> Issue from stock</>}
                fields={[
                  { name: "itemId", label: "Part", type: "select", required: true, options: parts.list.map((i) => ({ value: i.id, label: `${i.sku} · ${i.name}` })) },
                  { name: "warehouseId", label: "From warehouse", type: "select", required: true, options: warehouses.list.map((x) => ({ value: x.id, label: x.name })) },
                  { name: "quantity", label: "Quantity", type: "number", required: true },
                ]} />
            </Card>
          ) : null}
          {execute && w.status === "in_progress" ? (
            <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Complete</h2>
              <ApiForm path={`/api/v1/maintenance/work-orders/${w.id}/complete`} submitLabel={<><CircleCheck /> Complete work order</>} confirm="Complete this work order? The machine becomes available again."
                fields={[
                  { name: "resolution", label: "What was done", type: "textarea", required: true, minLength: 3 },
                  { name: "failureCode", label: "Failure code" },
                  { name: "rootCause", label: "Root cause" },
                  { name: "labourMinutes", label: "Labour (minutes)", type: "number" },
                  { name: "currency", label: "Cost currency", placeholder: "USD" },
                  { name: "labourRatePerHour", label: "Labour rate / hour", type: "number" },
                  { name: "contractorCost", label: "Contractor cost", type: "number" },
                ]} />
            </Card>
          ) : null}
        </div>
      </div>
      {w.parts.length > 0 ? (
        <Card className="mt-4"><Table>
          <THead><tr><TH>Part</TH><TH className="text-right">Quantity</TH><TH className="text-right">Unit cost</TH><TH>Issued</TH></tr></THead>
          <TBody>{w.parts.map((p) => <TR key={p.id}><TD>{p.item ? `${p.item.sku} · ${p.item.name}` : "—"}</TD><TD className="text-right tabular-nums">{formatQuantity(p.quantity, p.item?.uom)}</TD><TD className="text-right">{p.unitCost ? <Money amount={p.unitCost} currency={p.currency} /> : "unavailable"}</TD><TD><LocalTime iso={p.createdAt} /></TD></TR>)}</TBody>
        </Table></Card>
      ) : null}
    </>
  );
}
