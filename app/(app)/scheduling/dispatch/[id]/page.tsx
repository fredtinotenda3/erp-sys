import Link from "next/link";
import { notFound } from "next/navigation";

import { getMachineDispatchList } from "../../../../../src/server/modules/scheduling/scheduler-service";
import { formatMinutes } from "../../../../../components/features/scheduling/branch-filter";
import { Card } from "../../../../../components/ui/card";
import { LocalTime } from "../../../../../components/ui/local-time";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../../components/ui/states";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatQuantity, humanize } from "../../../../../lib/format";
import type { Jsonify } from "../../../../../lib/jsonify";
import { getPageContext, load, UUID_RE } from "../../../../../lib/server/page-context";

export const metadata = { title: "Dispatch list · Operis" };

export default async function DispatchPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("schedule:read")) return <AccessDenied what="the dispatch list" />;
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const res = await load<Jsonify<Awaited<ReturnType<typeof getMachineDispatchList>>>>(() => getMachineDispatchList(ctx.session, id));
  if (!res.ok) return res.status === 404 ? notFound() : <LoadFailure status={res.status} message={res.message} what="the dispatch list" />;
  const d = res.data;
  return (
    <>
      <PageHeader title={`Dispatch list · ${d.machine.code}`} description={`${d.machine.name}: what the published schedule has this machine run next, in order.`} crumbs={[{ label: "Live board", href: "/monitoring" }]} />
      {!d.scheduleId ? <EmptyState title="No published schedule">Publish a schedule to give this machine a dispatch list.</EmptyState> : d.operations.length === 0 ? <EmptyState title="Nothing scheduled from now on" /> : (
        <Card><Table>
          <THead><tr><TH>#</TH><TH>Job</TH><TH>Operation</TH><TH className="text-right">Quantity</TH><TH>Start</TH><TH>Finish</TH><TH className="text-right">Setup + run</TH><TH>Job status</TH></tr></THead>
          <TBody>{d.operations.map((o, i) => (
            <TR key={`${o.jobId}-${i}`}>
              <TD className="tabular-nums">{i + 1}</TD>
              <TD><Link className="font-medium text-primary hover:underline" href={`/production/jobs/${o.jobId}`}>{o.jobNumber}</Link></TD>
              <TD>{o.operationName}</TD><TD className="text-right tabular-nums">{formatQuantity(o.quantity)}</TD>
              <TD><LocalTime iso={o.plannedStart} /></TD><TD><LocalTime iso={o.plannedEnd} /></TD>
              <TD className="text-right tabular-nums">{formatMinutes(o.setupMinutes + o.runMinutes)}</TD><TD>{o.jobStatus ? humanize(o.jobStatus) : "—"}</TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
