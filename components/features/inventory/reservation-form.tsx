"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { parseDecimalInput } from "../../../lib/validate";

export interface OrderLineOption { id: string; label: string; branchId: string }
export interface JobOption { id: string; label: string; branchId: string; materials: { id: string; label: string }[] }

/** Sets stock aside in one warehouse for an order line or a job. The server checks availability under a lock. */
export function ReservationForm({ orderLines, jobs, warehouses }: { orderLines: OrderLineOption[]; jobs: JobOption[]; warehouses: { id: string; name: string; branchId: string }[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [kind, setKind] = useState<"order" | "job">(orderLines.length ? "order" : "job");
  const [lineId, setLineId] = useState(orderLines[0]?.id ?? "");
  const [jobId, setJobId] = useState(jobs[0]?.id ?? "");
  const job = jobs.find((j) => j.id === jobId);
  const [itemId, setItemId] = useState(job?.materials[0]?.id ?? "");
  const branchId = kind === "order" ? orderLines.find((l) => l.id === lineId)?.branchId : job?.branchId;
  const whs = warehouses.filter((w) => w.branchId === branchId);
  const [warehouseId, setWarehouseId] = useState("");
  const [qty, setQty] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const q = parseDecimalInput(qty, { maxDecimals: 4, min: "positive", label: "Quantity" });
    if (!q.ok) return sub.fail(q.message);
    const wh = warehouseId && whs.some((w) => w.id === warehouseId) ? warehouseId : whs[0]?.id;
    if (!wh) return sub.fail("There is no warehouse in that branch.");
    const body = kind === "order" ? { salesOrderLineId: lineId, warehouseId: wh, quantity: q.value } : { jobId, itemId, warehouseId: wh, quantity: q.value };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest("/api/v1/reservations", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { setQty(""); idem.current = new IdempotentRequest(); router.refresh(); }
  }

  if (!orderLines.length && !jobs.length) return <Card className="p-4 text-sm text-muted-foreground">There are no open orders or jobs to reserve stock for.</Card>;
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-3 p-4 sm:grid-cols-3">
        <div className="sm:col-span-3"><FormError message={sub.error} /></div>
        <Field id="rs-kind" label="Reserve for">
          <Select id="rs-kind" value={kind} onChange={(e) => setKind(e.target.value as "order" | "job")}>
            {orderLines.length ? <option value="order">A sales-order line</option> : null}
            {jobs.length ? <option value="job">A production job</option> : null}
          </Select>
        </Field>
        {kind === "order" ? (
          <Field id="rs-line" label="Order line">
            <Select id="rs-line" value={lineId} onChange={(e) => setLineId(e.target.value)}>
              {orderLines.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
            </Select>
          </Field>
        ) : (
          <>
            <Field id="rs-job" label="Job">
              <Select id="rs-job" value={jobId} onChange={(e) => { setJobId(e.target.value); setItemId(jobs.find((j) => j.id === e.target.value)?.materials[0]?.id ?? ""); }}>
                {jobs.map((j) => <option key={j.id} value={j.id}>{j.label}</option>)}
              </Select>
            </Field>
            <Field id="rs-item" label="Material">
              <Select id="rs-item" value={itemId} onChange={(e) => setItemId(e.target.value)}>
                {(job?.materials ?? []).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
              </Select>
            </Field>
          </>
        )}
        <Field id="rs-wh" label="Warehouse">
          <Select id="rs-wh" value={warehouseId || whs[0]?.id || ""} onChange={(e) => setWarehouseId(e.target.value)}>
            {whs.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </Select>
        </Field>
        <Field id="rs-qty" label="Quantity" required>
          <Input id="rs-qty" inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} />
        </Field>
        <div className="flex items-end"><SubmitButton pending={sub.pending} pendingLabel="Reserving…">Reserve</SubmitButton></div>
      </Card>
    </form>
  );
}
