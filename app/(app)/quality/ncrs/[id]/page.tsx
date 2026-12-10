import Link from "next/link";
import { notFound } from "next/navigation";
import { Plus } from "lucide-react";

import { getNonconformance, listCapaOwners, type NcrView } from "../../../../../src/server/modules/quality-management/qms-service";
import { ApiForm } from "../../../../../components/features/shared/api-form";
import { CapaActions } from "../../../../../components/features/quality/capa-actions";
import { Card } from "../../../../../components/ui/card";
import { LocalTime } from "../../../../../components/ui/local-time";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { CapaStatusBadge, NcrStatusBadge, SeverityBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, formatQuantity, humanize } from "../../../../../lib/format";
import type { Jsonify } from "../../../../../lib/jsonify";
import { getPageContext, load, UUID_RE } from "../../../../../lib/server/page-context";

export const metadata = { title: "Non-conformance · Operis" };
const DISPOSITIONS = ["use_as_is", "rework", "scrap", "return_to_supplier", "other"];
const isoIn = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);

export default async function NcrPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="non-conformances" />;
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const res = await load<Jsonify<NcrView>>(() => getNonconformance(ctx.session, id));
  if (!res.ok) return res.status === 404 ? notFound() : <LoadFailure status={res.status} message={res.message} what="this non-conformance" />;
  const n = res.data;
  const manage = ctx.can("qms:manage");
  const live = !["closed", "cancelled"].includes(n.status);
  const owners = manage && live ? await load<{ id: string; fullName: string }[]>(() => listCapaOwners(ctx.session)) : null;
  const row = (k: string, v: React.ReactNode) => <div className="flex justify-between gap-4 border-b border-border py-1.5 text-sm last:border-0"><dt className="text-muted-foreground">{k}</dt><dd className="text-right">{v}</dd></div>;
  const patch = `/api/v1/quality/ncrs/${n.id}`;
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-2">{n.ncrNumber} <NcrStatusBadge status={n.status} /> <SeverityBadge status={n.severity} /></span>} crumbs={[{ label: "Non-conformances", href: "/quality/ncrs" }]} description={n.title} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="p-4"><dl>
          {row("Source", humanize(n.source))}
          {row("Raised", <><LocalTime iso={n.createdAt} />{n.raisedBy ? ` by ${n.raisedBy}` : ""}</>)}
          {row("Branch", ctx.branchName(n.branchId))}
          {n.item ? row("Item", `${n.item.sku} · ${n.item.name}`) : null}
          {n.lotRef ? row("Lot / batch", n.lotRef) : null}
          {n.quantity ? row("Quantity", formatQuantity(n.quantity, n.uom)) : null}
          {n.supplier ? row("Supplier", <Link className="text-primary hover:underline" href={`/suppliers/${n.supplier.id}`}>{n.supplier.name}</Link>) : null}
          {n.customer ? row("Customer", <Link className="text-primary hover:underline" href={`/customers/${n.customer.id}`}>{n.customer.name}</Link>) : null}
          {n.job ? row("Job", <Link className="text-primary hover:underline" href={`/production/jobs/${n.job.id}`}>{n.job.jobNumber}</Link>) : null}
          {n.receipt ? row("Purchase order", <Link className="text-primary hover:underline" href={`/purchasing/orders/${n.receipt.poId}`}>View PO</Link>) : null}
          {row("Description", <span className="whitespace-pre-wrap">{n.description}</span>)}
          {row("Containment", n.containment ?? "—")}
          {row("Disposition", n.disposition ? `${humanize(n.disposition)}${n.dispositionNote ? ` — ${n.dispositionNote}` : ""}` : "—")}
          {row("Root cause", n.rootCause ?? "—")}
          {n.closedAt ? row("Closed", <><LocalTime iso={n.closedAt} />{n.closedBy ? ` by ${n.closedBy}` : ""}</>) : null}
          {n.cancelledReason ? row("Cancelled", n.cancelledReason) : null}
        </dl></Card>
        {manage && live ? (
          <div className="space-y-4">
            {n.status === "open" ? (
              <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Start the investigation</h2>
                <ApiForm path={patch} method="PATCH" extraBody={{ action: "investigate" }} submitLabel="Investigate" fields={[{ name: "containment", label: "Containment", type: "textarea", defaultValue: n.containment ?? undefined }]} />
              </Card>
            ) : null}
            {["open", "investigating"].includes(n.status) ? (
              <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Decide the disposition</h2>
                <ApiForm path={patch} method="PATCH" extraBody={{ action: "disposition" }} submitLabel="Record disposition"
                  fields={[{ name: "disposition", label: "Disposition", type: "select", required: true, options: DISPOSITIONS.map((d) => ({ value: d, label: humanize(d) })) }, { name: "dispositionNote", label: "Note" }, { name: "rootCause", label: "Root cause (if known)", type: "textarea" }]} />
              </Card>
            ) : null}
            {n.status === "dispositioned" ? (
              <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Close</h2>
                <ApiForm path={patch} method="PATCH" extraBody={{ action: "close" }} submitLabel="Close NCR" confirm="Close this non-conformance? Every CAPA must be verified or cancelled."
                  fields={[{ name: "rootCause", label: "Root cause", type: "textarea", required: !n.rootCause, defaultValue: n.rootCause ?? undefined }]} />
              </Card>
            ) : null}
            {["open", "investigating"].includes(n.status) ? (
              <Card className="p-4"><h2 className="mb-3 text-sm font-semibold">Cancel (raised in error)</h2>
                <ApiForm path={patch} method="PATCH" extraBody={{ action: "cancel" }} variant="destructive" submitLabel="Cancel NCR" fields={[{ name: "reason", label: "Reason", required: true, minLength: 5 }]} />
              </Card>
            ) : null}
          </div>
        ) : null}
      </div>

      <h2 className="mb-2 mt-6 text-base font-semibold">Corrective and preventive actions</h2>
      {n.capas.length === 0 ? <p className="mb-3 text-sm text-muted-foreground">None yet.</p> : (
        <Card className="mb-4"><Table>
          <THead><tr><TH>CAPA</TH><TH>Kind</TH><TH>Action</TH><TH>Owner</TH><TH>Due</TH><TH>Status</TH><TH /></tr></THead>
          <TBody>{n.capas.map((c) => (
            <TR key={c.id}>
              <TD className="font-medium">{c.capaNumber}</TD><TD>{humanize(c.kind)}</TD>
              <TD><div>{c.title}</div>{c.actionTaken ? <div className="text-xs text-muted-foreground">Done: {c.actionTaken}{c.implementedBy ? ` (${c.implementedBy})` : ""}</div> : null}{c.verificationNote ? <div className="text-xs text-muted-foreground">Verification: {c.verificationNote}{c.verifiedBy ? ` (${c.verifiedBy})` : ""}</div> : null}</TD>
              <TD>{c.owner.name ?? "—"}</TD><TD className={c.overdue ? "text-destructive" : undefined}>{formatDate(c.dueDate)}</TD><TD><CapaStatusBadge status={c.status} /></TD>
              <TD><CapaActions capa={c} me={ctx.session.userId} canManage={manage} canVerify={ctx.can("capa:verify")} /></TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
      {manage && live && owners?.ok ? (
        <Card className="p-4"><h3 className="mb-3 text-sm font-semibold">Add a CAPA</h3>
          <ApiForm path="/api/v1/quality/capas" idempotent extraBody={{ ncrId: n.id }} submitLabel={<><Plus /> Add CAPA</>}
            fields={[
              { name: "kind", label: "Kind", type: "select", required: true, defaultValue: "corrective", options: [{ value: "corrective", label: "Corrective" }, { value: "preventive", label: "Preventive" }] },
              { name: "title", label: "Action", required: true, minLength: 3 },
              { name: "ownerUserId", label: "Owner", type: "select", required: true, defaultValue: ctx.session.userId, options: owners.data.map((u) => ({ value: u.id, label: u.fullName })) },
              { name: "dueDate", label: "Due", type: "date", required: true, defaultValue: isoIn(14) },
              { name: "description", label: "Details", type: "textarea", required: true, minLength: 3 },
            ]} />
        </Card>
      ) : null}
    </>
  );
}
