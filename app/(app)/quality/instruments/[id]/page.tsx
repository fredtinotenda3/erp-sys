import { notFound } from "next/navigation";

import { getInstrument } from "../../../../../src/server/modules/quality-management/qms-service";
import { ApiForm } from "../../../../../components/features/shared/api-form";
import { Card } from "../../../../../components/ui/card";
import { PageHeader } from "../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../components/ui/states";
import { CalibrationStateBadge } from "../../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../../components/ui/table";
import { formatDate, humanize } from "../../../../../lib/format";
import type { Jsonify } from "../../../../../lib/jsonify";
import { getPageContext, load, UUID_RE } from "../../../../../lib/server/page-context";

export const metadata = { title: "Instrument · Operis" };

export default async function InstrumentPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="calibration" />;
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const res = await load<Jsonify<Awaited<ReturnType<typeof getInstrument>>>>(() => getInstrument(ctx.session, id));
  if (!res.ok) return res.status === 404 ? notFound() : <LoadFailure status={res.status} message={res.message} what="this instrument" />;
  const i = res.data;
  const manage = ctx.can("calibration:manage") && i.status !== "retired";
  return (
    <>
      <PageHeader title={<span className="flex items-center gap-2">{i.code} <CalibrationStateBadge status={i.calibrationState} /></span>} crumbs={[{ label: "Calibration", href: "/quality/instruments" }]}
        description={`${i.name}${i.location ? ` · ${i.location}` : ""} · every ${i.intervalDays} days · due ${formatDate(i.nextDueOn)}`}
        actions={manage ? <ApiForm path={`/api/v1/quality/instruments/${i.id}/retire`} variant="destructive" confirm="Retire this instrument? It can't be used or calibrated again." submitLabel="Retire" /> : null} />
      {manage ? (
        <Card className="mb-4 p-4"><h2 className="mb-3 text-sm font-semibold">Record a calibration</h2>
          <ApiForm path={`/api/v1/quality/instruments/${i.id}/calibrations`} submitLabel="Record calibration"
            fields={[
              { name: "calibratedOn", label: "Calibrated on", type: "date", required: true, defaultValue: new Date().toISOString().slice(0, 10) },
              { name: "result", label: "Result", type: "select", required: true, defaultValue: "pass", options: [{ value: "pass", label: "Pass" }, { value: "adjusted", label: "Adjusted, then passed" }, { value: "fail", label: "Fail (take out of service)" }] },
              { name: "performedBy", label: "Performed by", required: true, placeholder: "Lab or person" },
              { name: "certificateRef", label: "Certificate no." },
              { name: "notes", label: "Notes", type: "textarea" },
            ]} />
        </Card>
      ) : null}
      <Card><Table>
        <THead><tr><TH>Calibrated</TH><TH>Result</TH><TH>By</TH><TH>Certificate</TH><TH>Next due</TH><TH>Notes</TH></tr></THead>
        <TBody>{i.history.length === 0 ? <TR><TD colSpan={6} className="text-muted-foreground">Never calibrated.</TD></TR> : i.history.map((h) => (
          <TR key={h.id}><TD>{formatDate(h.calibratedOn)}</TD><TD>{humanize(h.result)}</TD><TD>{h.performedBy}</TD><TD>{h.certificateRef ?? "—"}</TD><TD>{formatDate(h.nextDueOn)}</TD><TD>{h.notes ?? "—"}</TD></TR>
        ))}</TBody>
      </Table></Card>
    </>
  );
}
