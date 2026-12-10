"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";

interface Op { seq: string; name: string; workCentreId: string; setupMinutes: string; runMinutesPerUnit: string }

/**
 * Edits a routing's operations: creates a new draft (no routingId) or replaces a draft's operations. An active
 * routing is never edited in place -- copy it to a new draft instead.
 */
export function RoutingEditor({ productItemId, routingId, workCentres, initial }: {
  productItemId: string;
  routingId?: string;
  workCentres: { id: string; label: string }[];
  initial?: { seq: number; name: string; workCentreId: string; setupMinutes: number; runMinutesPerUnit: string }[];
}) {
  const router = useRouter();
  const sub = useSubmission();
  const blank = (seq: number): Op => ({ seq: String(seq), name: "", workCentreId: workCentres[0]?.id ?? "", setupMinutes: "0", runMinutesPerUnit: "" });
  const [ops, setOps] = useState<Op[]>(initial?.length ? initial.map((o) => ({ seq: String(o.seq), name: o.name, workCentreId: o.workCentreId, setupMinutes: String(o.setupMinutes), runMinutesPerUnit: o.runMinutesPerUnit })) : [blank(10)]);
  const set = (i: number, k: keyof Op, v: string) => setOps((xs) => xs.map((x, j) => (j === i ? { ...x, [k]: v } : x)));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const operations: { seq: number; name: string; workCentreId: string; setupMinutes: number; runMinutesPerUnit: number }[] = [];
    for (const [i, o] of ops.entries()) {
      const seq = Number(o.seq), setup = Number(o.setupMinutes), run = Number(o.runMinutesPerUnit);
      if (!Number.isInteger(seq) || seq < 1) return sub.fail(`Row ${i + 1}: the sequence must be a whole number from 1.`);
      if (!o.name.trim()) return sub.fail(`Row ${i + 1}: name the operation.`);
      if (!o.workCentreId) return sub.fail(`Row ${i + 1}: choose a work centre.`);
      if (!Number.isInteger(setup) || setup < 0) return sub.fail(`Row ${i + 1}: setup minutes must be a whole number.`);
      if (!(run > 0)) return sub.fail(`Row ${i + 1}: run minutes per unit must be more than 0.`);
      operations.push({ seq, name: o.name.trim(), workCentreId: o.workCentreId, setupMinutes: setup, runMinutesPerUnit: run });
    }
    const r = await sub.run(() => routingId
      ? apiRequest(`/api/v1/scheduling/routings/${routingId}`, { method: "PATCH", body: { operations } })
      : apiRequest("/api/v1/scheduling/routings", { method: "POST", body: { productItemId, operations } }));
    if (r?.ok) { if (!routingId) setOps([blank(10)]); router.refresh(); }
  }

  if (workCentres.length === 0) return <p className="text-sm text-muted-foreground">Create a work centre with machines first (Production → Machines).</p>;
  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <FormError message={sub.error} />
      <div className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead><tr className="text-left text-xs text-muted-foreground"><th className="p-1">Seq</th><th className="p-1">Operation</th><th className="p-1">Work centre</th><th className="p-1">Setup (min)</th><th className="p-1">Run (min / unit)</th><th /></tr></thead>
          <tbody>{ops.map((o, i) => (
            <tr key={i}>
              <td className="p-1"><Input aria-label={`Sequence, row ${i + 1}`} className="w-16" inputMode="numeric" value={o.seq} onChange={(e) => set(i, "seq", e.target.value)} /></td>
              <td className="p-1"><Input aria-label={`Operation, row ${i + 1}`} value={o.name} maxLength={100} onChange={(e) => set(i, "name", e.target.value)} placeholder="Moulding" /></td>
              <td className="p-1"><Select aria-label={`Work centre, row ${i + 1}`} value={o.workCentreId} onChange={(e) => set(i, "workCentreId", e.target.value)}>{workCentres.map((w) => <option key={w.id} value={w.id}>{w.label}</option>)}</Select></td>
              <td className="p-1"><Input aria-label={`Setup minutes, row ${i + 1}`} className="w-24" inputMode="numeric" value={o.setupMinutes} onChange={(e) => set(i, "setupMinutes", e.target.value)} /></td>
              <td className="p-1"><Input aria-label={`Run minutes per unit, row ${i + 1}`} className="w-28" inputMode="decimal" value={o.runMinutesPerUnit} onChange={(e) => set(i, "runMinutesPerUnit", e.target.value)} placeholder="0.5" /></td>
              <td className="p-1"><Button type="button" variant="ghost" aria-label={`Remove row ${i + 1}`} disabled={ops.length === 1} onClick={() => setOps((xs) => xs.filter((_, j) => j !== i))}><Trash2 /></Button></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="flex gap-2">
        <Button type="button" variant="outline" onClick={() => setOps((xs) => [...xs, blank((Math.max(0, ...xs.map((x) => Number(x.seq) || 0)) + 10))])}><Plus /> Operation</Button>
        <SubmitButton pending={sub.pending}>{routingId ? "Save operations" : "Create draft routing"}</SubmitButton>
      </div>
    </form>
  );
}
