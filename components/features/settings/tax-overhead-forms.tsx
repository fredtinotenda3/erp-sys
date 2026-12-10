"use client";

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { parseDecimalInput } from "../../../lib/validate";

export function NewTaxRateForm() {
  const router = useRouter();
  const sub = useSubmission();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [rate, setRate] = useState("");
  const [isDefault, setDefault] = useState(false);
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const r = parseDecimalInput(rate, { maxDecimals: 4, min: "nonnegative", label: "Rate" });
    if (!r.ok) return sub.fail(r.message);
    if (r.value > 100) return sub.fail("A rate can be at most 100%.");
    const res = await sub.run(() => apiRequest("/api/v1/tax-rates", { method: "POST", body: { code: code.trim(), name: name.trim(), ratePercent: r.value, isDefault } }), { visibleFields: ["code", "name", "ratePercent"] });
    if (res?.ok) { setCode(""); setName(""); setRate(""); setDefault(false); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-3 p-4 sm:grid-cols-[8rem_1fr_7rem_auto_auto] sm:items-end">
        <div className="sm:col-span-5"><FormError message={sub.error} /></div>
        <Field id="tr-code" label="Code" required error={sub.fieldErrors.code}><Input id="tr-code" maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} placeholder="VAT15" /></Field>
        <Field id="tr-name" label="Name" required error={sub.fieldErrors.name}><Input id="tr-name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="VAT standard rate" /></Field>
        <Field id="tr-rate" label="Rate %" required error={sub.fieldErrors.ratePercent}><Input id="tr-rate" inputMode="decimal" className="text-right" value={rate} onChange={(e) => setRate(e.target.value)} /></Field>
        <label className="flex h-9 items-center gap-2 text-sm"><input type="checkbox" className="size-4" checked={isDefault} onChange={(e) => setDefault(e.target.checked)} /> Default</label>
        <SubmitButton pending={sub.pending} pendingLabel="Adding…">Add rate</SubmitButton>
      </Card>
    </form>
  );
}

/** Make default / deactivate / reactivate. A rate's code and % never change (documents keep a snapshot anyway). */
export function TaxRateRowActions({ id, isDefault, isActive }: { id: string; isDefault: boolean; isActive: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  const patch = async (body: Record<string, unknown>) => {
    const r = await sub.run(() => apiRequest(`/api/v1/tax-rates/${id}`, { method: "PATCH", body }));
    if (r?.ok) router.refresh();
  };
  return (
    <div className="flex flex-wrap justify-end gap-2">
      {sub.error ? <span role="alert" className="basis-full text-right text-xs text-status-danger">{sub.error}</span> : null}
      {isActive && !isDefault ? <Button size="sm" variant="outline" disabled={sub.pending} onClick={() => void patch({ isDefault: true })}>Make default</Button> : null}
      {isDefault ? <Button size="sm" variant="outline" disabled={sub.pending} onClick={() => void patch({ isDefault: false })}>Clear default</Button> : null}
      {isActive ? <Button size="sm" variant="outline" disabled={sub.pending || isDefault} onClick={() => void patch({ isActive: false })}>Deactivate</Button> : <Button size="sm" variant="outline" disabled={sub.pending} onClick={() => void patch({ isActive: true })}>Reactivate</Button>}
    </div>
  );
}

export function NewOverheadRateForm({ branches, canOrgWide, currencies }: { branches: { id: string; name: string }[]; canOrgWide: boolean; currencies: string[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [branchId, setBranchId] = useState(canOrgWide ? "" : (branches[0]?.id ?? ""));
  const [basis, setBasis] = useState("percent_of_material");
  const [rate, setRate] = useState("");
  const [currency, setCurrency] = useState(currencies[0] ?? "");
  const [effectiveFrom, setFrom] = useState(new Date().toISOString().slice(0, 10));
  const [notes, setNotes] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    let r: number | undefined;
    if (basis !== "none") {
      const p = parseDecimalInput(rate, { maxDecimals: 4, min: "nonnegative", label: "Rate" });
      if (!p.ok) return sub.fail(p.message);
      r = p.value;
    }
    const body = { ...(branchId ? { branchId } : {}), basis, ...(r !== undefined ? { rate: r } : {}), ...(basis === "per_labour_hour" ? { currency } : {}), effectiveFrom, ...(notes.trim() ? { notes: notes.trim() } : {}) };
    const res = await sub.run(() => apiRequest("/api/v1/overhead-rates", { method: "POST", body }), { visibleFields: ["rate", "currency", "effectiveFrom"] });
    if (res?.ok) { setRate(""); setNotes(""); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-3 p-4 sm:grid-cols-3">
        <div className="sm:col-span-3"><FormError message={sub.error} /></div>
        <Field id="oh-branch" label="Applies to">
          <Select id="oh-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {canOrgWide ? <option value="">Whole organization</option> : null}
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name} only</option>)}
          </Select>
        </Field>
        <Field id="oh-basis" label="Method">
          <Select id="oh-basis" value={basis} onChange={(e) => setBasis(e.target.value)}>
            <option value="percent_of_material">% of material cost</option>
            <option value="percent_of_labour">% of labour cost</option>
            <option value="per_labour_hour">Amount per labour hour</option>
            <option value="none">No overhead from this date</option>
          </Select>
        </Field>
        <Field id="oh-from" label="Effective from" required><Input id="oh-from" type="date" value={effectiveFrom} onChange={(e) => setFrom(e.target.value)} /></Field>
        {basis !== "none" ? (
          <Field id="oh-rate" label={basis === "per_labour_hour" ? "Amount per hour" : "Percent"} required error={sub.fieldErrors.rate}>
            <Input id="oh-rate" inputMode="decimal" className="text-right" value={rate} onChange={(e) => setRate(e.target.value)} />
          </Field>
        ) : null}
        {basis === "per_labour_hour" ? (
          <Field id="oh-cur" label="Currency"><Select id="oh-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        ) : null}
        <Field id="oh-notes" label="Notes" hint="Optional — how the rate was worked out."><Input id="oh-notes" maxLength={500} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        <div className="sm:col-span-3"><SubmitButton pending={sub.pending} pendingLabel="Saving…">Add rate</SubmitButton></div>
      </Card>
    </form>
  );
}

/** The organization's default for new invoices; each invoice can still choose, and keeps its choice. */
export function TaxDefaultsForm({ pricesIncludeTaxDefault }: { pricesIncludeTaxDefault: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  const [inclusive, setInclusive] = useState(pricesIncludeTaxDefault);
  async function save(next: boolean) {
    setInclusive(next);
    const r = await sub.run(() => apiRequest("/api/v1/tax-settings", { method: "PUT", body: { pricesIncludeTaxDefault: next } }));
    if (r?.ok) router.refresh();
    else setInclusive(!next);
  }
  return (
    <Card className="p-4">
      <FormError message={sub.error} />
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="size-4" checked={inclusive} disabled={sub.pending} onChange={(e) => void save(e.target.checked)} />
        Prices include tax on new invoices by default
      </label>
      <p className="mt-1 text-xs text-muted-foreground">Each invoice can still choose when it is created, and keeps that choice. Existing invoices never change.</p>
    </Card>
  );
}
