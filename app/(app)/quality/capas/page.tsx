import Link from "next/link";

import { listCapas, type CapaView } from "../../../../src/server/modules/quality-management/qms-service";
import { CapaActions } from "../../../../components/features/quality/capa-actions";
import { FilterBar, FilterField } from "../../../../components/features/shared/filter-bar";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { Select } from "../../../../components/ui/select";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { CapaStatusBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate, humanize } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load, param } from "../../../../lib/server/page-context";

export const metadata = { title: "CAPA · Operis" };
const STATUSES = ["open", "implemented", "verified", "cancelled"];

export default async function CapasPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="CAPA" />;
  const sp = await searchParams;
  const status = STATUSES.includes(param(sp.status) ?? "") ? param(sp.status) : undefined;
  const mine = param(sp.mine) === "true";
  const res = await load<Jsonify<CapaView>[]>(() => listCapas(ctx.session, { status, mine }));
  return (
    <>
      <PageHeader title="Corrective and preventive actions" description="Each action has an owner and a due date. The owner records what was done; someone else verifies it worked before the non-conformance can close." />
      <FilterBar resetHref="/quality/capas">
        <FilterField id="f-status" label="Status"><Select id="f-status" name="status" defaultValue={status ?? ""}><option value="">Any</option>{STATUSES.map((s) => <option key={s} value={s}>{humanize(s)}</option>)}</Select></FilterField>
        <FilterField id="f-mine" label="Owner"><Select id="f-mine" name="mine" defaultValue={mine ? "true" : ""}><option value="">Anyone</option><option value="true">Mine</option></Select></FilterField>
      </FilterBar>
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="CAPAs" /> : res.data.length === 0 ? <EmptyState title="No CAPAs match" /> : (
        <Card><Table>
          <THead><tr><TH>CAPA</TH><TH>NCR</TH><TH>Kind</TH><TH>Action</TH><TH>Owner</TH><TH>Due</TH><TH>Status</TH><TH /></tr></THead>
          <TBody>{res.data.map((c) => (
            <TR key={c.id}>
              <TD className="font-medium">{c.capaNumber}</TD>
              <TD>{c.ncrId ? <Link className="text-primary hover:underline" href={`/quality/ncrs/${c.ncrId}`}>View</Link> : "—"}</TD>
              <TD>{humanize(c.kind)}</TD><TD>{c.title}</TD><TD>{c.owner.name ?? "—"}</TD>
              <TD className={c.overdue ? "font-medium text-destructive" : undefined}>{formatDate(c.dueDate)}{c.overdue ? " (overdue)" : ""}</TD>
              <TD><CapaStatusBadge status={c.status} /></TD>
              <TD><CapaActions capa={c} me={ctx.session.userId} canManage={ctx.can("qms:manage")} canVerify={ctx.can("capa:verify")} /></TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
