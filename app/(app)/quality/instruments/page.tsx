import Link from "next/link";
import { Plus } from "lucide-react";

import { listInstruments, type InstrumentView } from "../../../../src/server/modules/quality-management/qms-service";
import { ApiForm } from "../../../../components/features/shared/api-form";
import { Card } from "../../../../components/ui/card";
import { PageHeader } from "../../../../components/ui/page-header";
import { AccessDenied, EmptyState, LoadFailure } from "../../../../components/ui/states";
import { CalibrationStateBadge } from "../../../../components/ui/status-badge";
import { Table, TBody, TD, TH, THead, TR } from "../../../../components/ui/table";
import { formatDate } from "../../../../lib/format";
import type { Jsonify } from "../../../../lib/jsonify";
import { getPageContext, load } from "../../../../lib/server/page-context";

export const metadata = { title: "Calibration · Operis" };

export default async function InstrumentsPage() {
  const ctx = await getPageContext();
  if (!ctx.can("quality:read")) return <AccessDenied what="calibration" />;
  const res = await load<Jsonify<InstrumentView>[]>(() => listInstruments(ctx.session));
  const manage = ctx.can("calibration:manage");
  return (
    <>
      <PageHeader title="Measuring instruments and calibration" description="Gauges, testers and scales with their calibration interval and history. An instrument that is out of service or past its calibration due date can't be used to record a measurement." />
      {manage ? (
        <Card className="mb-4 p-4"><h2 className="mb-3 text-sm font-semibold">Add an instrument</h2>
          <ApiForm path="/api/v1/quality/instruments" submitLabel={<><Plus /> Add instrument</>}
            fields={[
              { name: "code", label: "Code / asset tag", required: true, placeholder: "VC-01" },
              { name: "name", label: "Name", required: true, placeholder: "Vernier caliper 150 mm" },
              { name: "location", label: "Location" },
              { name: "intervalDays", label: "Calibrate every (days)", type: "number", required: true, defaultValue: 365 },
            ]} />
        </Card>
      ) : null}
      {!res.ok ? <LoadFailure status={res.status} message={res.message} what="instruments" /> : res.data.length === 0 ? <EmptyState title="No instruments yet" /> : (
        <Card><Table>
          <THead><tr><TH>Instrument</TH><TH>Location</TH><TH className="text-right">Interval</TH><TH>Last calibrated</TH><TH>Due</TH><TH>State</TH></tr></THead>
          <TBody>{res.data.map((i) => (
            <TR key={i.id}>
              <TD><Link className="font-medium text-primary hover:underline" href={`/quality/instruments/${i.id}`}>{i.code}</Link> <span className="text-muted-foreground">{i.name}</span></TD>
              <TD>{i.location ?? "—"}</TD><TD className="text-right tabular-nums">{i.intervalDays} days</TD>
              <TD>{formatDate(i.lastCalibratedOn)}</TD><TD>{formatDate(i.nextDueOn)}</TD><TD><CalibrationStateBadge status={i.calibrationState} /></TD>
            </TR>
          ))}</TBody>
        </Table></Card>
      )}
    </>
  );
}
