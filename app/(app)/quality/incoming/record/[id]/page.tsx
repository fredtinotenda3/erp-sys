import { notFound } from "next/navigation";

import { listInstruments, listIqcQueue, type InstrumentView } from "../../../../../../src/server/modules/quality-management/qms-service";
import { getInspectionPlan } from "../../../../../../src/server/modules/production/quality-plan-service";
import { ReceiptInspectionForm } from "../../../../../../components/features/quality/receipt-inspection-form";
import { Card } from "../../../../../../components/ui/card";
import { Notice } from "../../../../../../components/ui/notice";
import { PageHeader } from "../../../../../../components/ui/page-header";
import { AccessDenied, LoadFailure } from "../../../../../../components/ui/states";
import { formatQuantity } from "../../../../../../lib/format";
import type { InspectionPlanView } from "../../../../../../lib/api-types";
import type { Jsonify } from "../../../../../../lib/jsonify";
import { getPageContext, load, param, UUID_RE } from "../../../../../../lib/server/page-context";

export const metadata = { title: "Record incoming inspection · Operis" };

export default async function RecordIqcPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await getPageContext();
  if (!ctx.can("qms:manage")) return <AccessDenied what="incoming inspection" />;
  const { id } = await params;
  const planId = param((await searchParams).plan);
  if (!UUID_RE.test(id) || !planId || !UUID_RE.test(planId)) notFound();
  const [queue, plan, instruments] = await Promise.all([
    load<Jsonify<Awaited<ReturnType<typeof listIqcQueue>>>>(() => listIqcQueue(ctx.session, { days: 365 })),
    load<InspectionPlanView>(() => getInspectionPlan(ctx.session, planId)),
    load<Jsonify<InstrumentView>[]>(() => listInstruments(ctx.session)),
  ]);
  if (!queue.ok) return <LoadFailure status={queue.status} message={queue.message} what="the receipt" />;
  if (!plan.ok) return <LoadFailure status={plan.status} message={plan.message} what="the inspection plan" />;
  const line = queue.data.find((q) => q.goodsReceiptLineId === id);
  if (!line) notFound();
  const usable = instruments.ok ? instruments.data.filter((i) => i.usable) : [];
  return (
    <>
      <PageHeader title={`Inspect ${line.item.sku}`} crumbs={[{ label: "Incoming inspection", href: "/quality/incoming" }]} description={`${line.poNumber} · ${line.supplier} · ${formatQuantity(line.receivedQty)} received · plan "${plan.data.name}"`} />
      {line.inspected ? <Notice tone="info" className="mb-4">This receipt line already has an inspection; recording another adds to its history.</Notice> : null}
      <Card className="p-4">
        <ReceiptInspectionForm goodsReceiptLineId={id} planId={planId} maxSample={line.receivedQty}
          characteristics={plan.data.characteristics.filter((c) => c.isActive).map((c) => ({ id: c.id, name: c.name, uom: c.uom, minValue: c.minValue, maxValue: c.maxValue }))}
          instruments={usable.map((i) => ({ id: i.id, label: `${i.code} · ${i.name}` }))} />
        <p className="mt-3 text-xs text-muted-foreground">Only instruments in service with a current calibration are offered.</p>
      </Card>
    </>
  );
}
