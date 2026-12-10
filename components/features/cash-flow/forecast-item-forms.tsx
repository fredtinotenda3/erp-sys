"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday } from "../../../lib/receivables-types";

/** A planned receipt or payment no document carries yet (payroll, rent, loan repayments). */
export function ForecastItemForm({ currencies }: { currencies: string[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [f, setF] = useState({ direction: "out", description: "", currency: currencies.includes("USD") ? "USD" : currencies[0] ?? "", amount: "", firstDate: isoDateFromToday(), recurrence: "monthly", endDate: "" });
  const set = (p: Partial<typeof f>) => setF((x) => ({ ...x, ...p }));
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (f.description.trim().length < 3) return sub.fail("Describe it (at least 3 characters).");
    const a = parseDecimalInput(f.amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    const r = await sub.run(() => apiRequest("/api/v1/cash-flow/items", { method: "POST", body: { direction: f.direction, description: f.description.trim(), currency: f.currency, amount: a.value, firstDate: f.firstDate, recurrence: f.recurrence, ...(f.endDate && f.recurrence !== "none" ? { endDate: f.endDate } : {}) } }));
    if (r?.ok) { set({ description: "", amount: "", endDate: "" }); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-3 p-4 sm:grid-cols-7">
        <div className="sm:col-span-7"><FormError message={sub.error} /></div>
        <Field id="ci-dir" label="Direction"><Select id="ci-dir" value={f.direction} onChange={(e) => set({ direction: e.target.value })}><option value="out">Money out</option><option value="in">Money in</option></Select></Field>
        <div className="sm:col-span-2"><Field id="ci-desc" label="Description" required><Input id="ci-desc" maxLength={200} value={f.description} onChange={(e) => set({ description: e.target.value })} placeholder="e.g. Payroll" /></Field></div>
        <Field id="ci-cur" label="Currency"><Select id="ci-cur" value={f.currency} onChange={(e) => set({ currency: e.target.value })}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <Field id="ci-amt" label="Amount" required><Input id="ci-amt" inputMode="decimal" className="text-right" value={f.amount} onChange={(e) => set({ amount: e.target.value })} /></Field>
        <Field id="ci-first" label="First date" required><Input id="ci-first" type="date" value={f.firstDate} onChange={(e) => set({ firstDate: e.target.value })} /></Field>
        <Field id="ci-rec" label="Repeats"><Select id="ci-rec" value={f.recurrence} onChange={(e) => set({ recurrence: e.target.value })}><option value="none">Once</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></Select></Field>
        {f.recurrence !== "none" ? <Field id="ci-end" label="Until" hint="Optional."><Input id="ci-end" type="date" min={f.firstDate} value={f.endDate} onChange={(e) => set({ endDate: e.target.value })} /></Field> : null}
        <div className="flex items-end"><SubmitButton pending={sub.pending} pendingLabel="Adding…"><Plus /> Add</SubmitButton></div>
      </Card>
    </form>
  );
}

export function ForecastItemToggle({ id, isActive }: { id: string; isActive: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  return (
    <Button type="button" variant="ghost" disabled={sub.pending} onClick={async () => { const r = await sub.run(() => apiRequest(`/api/v1/cash-flow/items/${id}`, { method: "PATCH", body: { isActive: !isActive } })); if (r?.ok) router.refresh(); }}>
      {isActive ? "Stop" : "Resume"}{sub.error ? ` (${sub.error})` : ""}
    </Button>
  );
}
