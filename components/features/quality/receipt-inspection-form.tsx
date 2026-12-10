"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";

interface Char { id: string; name: string; uom: string | null; minValue: string | null; maxValue: string | null }

/** Records one incoming inspection: sample, defectives, a value per characteristic and the instrument used. */
export function ReceiptInspectionForm({ goodsReceiptLineId, planId, characteristics, instruments, maxSample }: {
  goodsReceiptLineId: string;
  planId: string;
  characteristics: Char[];
  instruments: { id: string; label: string }[];
  maxSample: string;
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [sample, setSample] = useState("");
  const [defective, setDefective] = useState("0");
  const [values, setValues] = useState<Record<string, string>>({});
  const [inst, setInst] = useState<Record<string, string>>({});
  const [notes, setNotes] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const s = Number(sample), d = Number(defective || "0");
    if (!(s > 0)) return sub.fail("Give the sample size.", { sampleQty: "Required" });
    if (s > Number(maxSample)) return sub.fail(`The sample can't exceed the ${maxSample} received.`);
    if (!(d >= 0) || d > s) return sub.fail("Defective units must be between 0 and the sample size.");
    const measurements = [];
    for (const c of characteristics) {
      const raw = (values[c.id] ?? "").trim();
      if (!raw) continue;
      const v = Number(raw);
      if (!Number.isFinite(v)) return sub.fail(`${c.name}: not a number.`);
      measurements.push({ characteristicId: c.id, value: v, ...(inst[c.id] ? { instrumentId: inst[c.id] } : {}) });
    }
    const body = { goodsReceiptLineId, planId, sampleQty: s, defectiveQty: d, measurements, ...(notes.trim() ? { notes: notes.trim() } : {}) };
    const prep = idem.current.prepare(body);
    if (!prep.ok) return sub.fail(prep.reason);
    const r = await sub.run(() => apiRequest<{ result: string; ncrId: string | null }>("/api/v1/quality/incoming", { method: "POST", body: { ...body, clientRequestId: prep.clientRequestId } }), { idempotency: idem.current });
    if (r?.ok) router.push(r.data.ncrId ? `/quality/ncrs/${r.data.ncrId}` : "/quality/incoming");
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="iqc-sample" label={`Sample size (of ${maxSample} received)`} required error={sub.fieldErrors.sampleQty}><Input id="iqc-sample" inputMode="decimal" value={sample} onChange={(e) => setSample(e.target.value)} /></Field>
        <Field id="iqc-defective" label="Defective units in the sample"><Input id="iqc-defective" inputMode="decimal" value={defective} onChange={(e) => setDefective(e.target.value)} /></Field>
      </div>
      {characteristics.length > 0 ? (
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-muted-foreground"><th className="p-1">Characteristic</th><th className="p-1">Limits</th><th className="p-1">Measured</th><th className="p-1">Instrument</th></tr></thead>
          <tbody>{characteristics.map((c) => {
            const v = Number(values[c.id]);
            const out = values[c.id]?.trim() && Number.isFinite(v) && ((c.minValue !== null && v < Number(c.minValue)) || (c.maxValue !== null && v > Number(c.maxValue)));
            return (
              <tr key={c.id}>
                <td className="p-1 font-medium">{c.name}{c.uom ? ` (${c.uom})` : ""}</td>
                <td className="p-1 tabular-nums text-muted-foreground">{c.minValue ?? "—"} … {c.maxValue ?? "—"}</td>
                <td className="p-1"><Input aria-label={`${c.name} measured`} inputMode="decimal" className={`w-32 ${out ? "border-destructive" : ""}`} value={values[c.id] ?? ""} onChange={(e) => setValues((x) => ({ ...x, [c.id]: e.target.value }))} />{out ? <span className="ml-2 text-xs text-destructive">out of limits</span> : null}</td>
                <td className="p-1"><Select aria-label={`${c.name} instrument`} value={inst[c.id] ?? ""} onChange={(e) => setInst((x) => ({ ...x, [c.id]: e.target.value }))}><option value="">—</option>{instruments.map((i) => <option key={i.id} value={i.id}>{i.label}</option>)}</Select></td>
              </tr>
            );
          })}</tbody>
        </table>
      ) : null}
      <Field id="iqc-notes" label="Notes"><Textarea id="iqc-notes" rows={2} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
      <SubmitButton pending={sub.pending}>Record inspection</SubmitButton>
    </form>
  );
}
