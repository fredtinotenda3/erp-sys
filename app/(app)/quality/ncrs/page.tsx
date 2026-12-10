import Link from "next/link";
import { Plus } from "lucide-react";

import { listNonconformances } from "../../../../src/server/modules/quality-management/qms-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { LocalTime } from "../../../../components/ui/local-time";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { NcrStatusBadge, SeverityBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { loadCustomers, loadItems, loadSuppliers } from "../../../../lib/server/lookups";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "Non-conformances · Operis" };
const SOURCES = ["incoming", "in_process", "final", "customer", "supplier", "internal"];
const STATUSES = ["open", "investigating", "dispositioned", "closed", "cancelled"];

export default async function NcrsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="non-conformances" />;
  const sp = await searchParams;
  const status = STATUSES.includes(param(sp.status) ?? "") ? param(sp.status) : undefined;
  const source = SOURCES.includes(param(sp.source) ?? "") ? param(sp.source) : undefined;
  const open = !status && param(sp.view) !== "all";
  const manage = ctx.can("qms:manage");
  const [res, items, suppliers, customers] = await Promise.all([
    load<Jsonify<Awaited<ReturnType<typeof listNonconformances>>>>(() => listNonconformances(ctx.session, { status, source, open: open || undefined })),
    manage ? loadItems(ctx, { isActive: true }) : null, manage ? loadSuppliers(ctx) : null, manage ? loadCustomers(ctx) : null,
  ]);
  const branchOptions = ctx.me.branches.map((b) => ({ value: b.id, label: b.name }));
  return (
    <>
      <PageHeader title="Non-conformances" description="Anything that didn't meet the requirement: failed incoming inspections (raised automatically), in-process or final rejects, customer complaints, supplier issues. Contain it, decide what to do with the material, find the root cause, and close it once its corrective actions are verified." />
      <FilterBar resetHref="/quality/ncrs">
        <FilterField id="f-view" label="Show"><Select id="f-view" name="view" defaultValue={open ? "open" : "all"}><option value="open">Open</option><option value="all">All</option></Select></FilterField>
        <FilterField id="f-status" label="Status"><Select id="f-status" name="status" defaultValue={status ?? ""}><option value="">Any</option>{STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
        <FilterField id="f-source" label="Source"><Select id="f-source" name="source" defaultValue={source ?? ""}><option value="">Any</option>{SOURCES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
      </FilterBar>
      {manage && items && suppliers && customers ? (
        <Card className="mb-4 p-4"><h2 className="mb-3 text-sm font-semibold">Raise a non-conformance</h2>
          <ApiForm path="/api/v1/quality/ncrs" idempotent redirectTo="/quality/ncrs/{id}" submitLabel={<><Plus /> Raise NCR</>}
            fields={[
              { name: "branchId", label: "Branch", type: "select", required: true, defaultValue: ctx.selectedBranchId ?? branchOptions[0]?.value, options: branchOptions },
              { name: "source", label: "Source", type: "select", required: true, defaultValue: "internal", options: SOURCES.map((s) => ({ value: s, label: humanize(s) })) },
              { name: "severity", label: "Severity", type: "select", required: true, defaultValue: "minor", options: ["minor", "major", "critical"].map((s) => ({ value: s, label: humanize(s) })) },
              { name: "title", label: "Title", required: true, minLength: 3 },
              { name: "itemId", label: "Item", type: "select", options: items.list.map((i) => ({ value: i.id, label: `${i.sku} · ${i.name}` })) },
              { name: "lotRef", label: "Lot / batch" },
              { name: "quantity", label: "Quantity affected", type: "number" },
              { name: "supplierId", label: "Supplier", type: "select", options: suppliers.list.map((s) => ({ value: s.id, label: s.name })) },
              { name: "customerId", label: "Customer (complaints)", type: "select", options: customers.list.map((c) => ({ value: c.id, label: c.name })) },
              { name: "description", label: "What happened", type: "textarea", required: true, minLength: 3 },
              { name: "containment", label: "Immediate containment", type: "textarea" },
            ]} />
        </Card>
      ) : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="non-conformances" /> : res.data.length === 0 ? <EmptyState title="No non-conformances match" /> : (
        <Card><Table>
          <THead><tr><TH>NCR</TH><TH>Raised</TH><TH>Source</TH><TH>Severity</TH><TH>Title</TH><TH>Disposition</TH><TH>Status</TH><TH className="text-right">Open CAPAs</TH></tr></THead>
          <TBody>{res.data.map((n) => (
            <TR key={n.id}>
              <TD><Link className="font-medium text-primary hover:underline" href={`/quality/ncrs/${n.id}`}>{n.ncrNumber}</Link></TD>
              <TD><LocalTime iso={n.createdAt} /></TD><TD>{humanize(n.source)}</TD><TD><SeverityBadge status={n.severity} /></TD><TD>{n.title}</TD>
              <TD>{n.disposition ? humanize(n.disposition) : "—"}</TD><TD><NcrStatusBadge status={n.status} /></TD><TD className="text-right tabular-nums">{n.openCapas}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
