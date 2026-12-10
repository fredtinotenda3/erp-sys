"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Calculator } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday } from "../../../lib/receivables-types";

interface Option { id: string; label: string }

/** Registers an asset and posts its acquisition. Money fields can't change afterwards. */
export function NewAssetForm({ currencies, branches, machines, bills, creditAccounts, assetAccounts, expenseAccounts }: {
  currencies: string[]; branches: Option[]; machines: Option[]; bills: (Option & { currency: string })[]; creditAccounts: Option[]; assetAccounts: Option[]; expenseAccounts: Option[];
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [f, setF] = useState({
    name: "", category: "", description: "", branchId: "", machineId: "", acquisitionDate: isoDateFromToday(), currency: currencies.includes("USD") ? "USD" : currencies[0] ?? "",
    cost: "", salvageValue: "", usefulLifeMonths: "60", depreciationMethod: "straight_line", depreciationStart: "", source: "bill", sourceBillId: "", creditAccountId: "", openingAccumulated: "",
    assetAccountId: "", accumulatedAccountId: "", expenseAccountId: "",
  });
  const set = (patch: Partial<typeof f>) => setF((x) => ({ ...x, ...patch }));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!f.name.trim() || !f.category.trim()) return sub.fail("Give the asset a name and a category.");
    const cost = parseDecimalInput(f.cost, { maxDecimals: 2, min: "positive", label: "Cost" });
    if (!cost.ok) return sub.fail(cost.message);
    const salvage = f.salvageValue.trim() ? parseDecimalInput(f.salvageValue, { maxDecimals: 2, min: "nonnegative", label: "Salvage value" }) : null;
    if (salvage && !salvage.ok) return sub.fail(salvage.message);
    const opening = f.source === "opening" && f.openingAccumulated.trim() ? parseDecimalInput(f.openingAccumulated, { maxDecimals: 2, min: "nonnegative", label: "Opening accumulated depreciation" }) : null;
    if (opening && !opening.ok) return sub.fail(opening.message);
    const life = Number.parseInt(f.usefulLifeMonths, 10);
    if (!(life >= 1 && life <= 1200)) return sub.fail("Useful life: 1 to 1200 months.");
    if (f.source === "bill" && !f.sourceBillId) return sub.fail("Choose the bill it was bought on.");
    if (f.source === "other" && !f.creditAccountId) return sub.fail("Choose the account that paid for it.");
    const body = {
      name: f.name.trim(), category: f.category.trim(), ...(f.description.trim() ? { description: f.description.trim() } : {}), ...(f.branchId ? { branchId: f.branchId } : {}), ...(f.machineId ? { machineId: f.machineId } : {}),
      acquisitionDate: f.acquisitionDate, currency: f.currency, cost: cost.value, ...(salvage?.ok ? { salvageValue: salvage.value } : {}), usefulLifeMonths: life,
      depreciationMethod: f.depreciationMethod, ...(f.depreciationStart ? { depreciationStart: f.depreciationStart } : {}), source: f.source,
      ...(f.source === "bill" ? { sourceBillId: f.sourceBillId, ...(f.creditAccountId ? { creditAccountId: f.creditAccountId } : {}) } : {}),
      ...(f.source === "other" ? { creditAccountId: f.creditAccountId } : {}), ...(opening?.ok ? { openingAccumulated: opening.value } : {}),
      ...(f.assetAccountId ? { assetAccountId: f.assetAccountId } : {}), ...(f.accumulatedAccountId ? { accumulatedAccountId: f.accumulatedAccountId } : {}), ...(f.expenseAccountId ? { expenseAccountId: f.expenseAccountId } : {}),
    };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/assets", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/assets/${r.data.id}`); router.refresh(); }
  }
  const billsInCurrency = bills.filter((b) => b.currency === f.currency);
  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        <Field id="fa-name" label="Name" required><Input id="fa-name" maxLength={150} value={f.name} onChange={(e) => set({ name: e.target.value })} /></Field>
        <Field id="fa-cat" label="Category" required><Input id="fa-cat" maxLength={80} value={f.category} onChange={(e) => set({ category: e.target.value })} placeholder="e.g. Machinery, Vehicles, IT" /></Field>
        <Field id="fa-branch" label="Branch"><Select id="fa-branch" value={f.branchId} onChange={(e) => set({ branchId: e.target.value })}><option value="">Organization-wide</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="fa-machine" label="Machine" hint="Optional link to a production machine."><Select id="fa-machine" value={f.machineId} onChange={(e) => set({ machineId: e.target.value })}><option value="">None</option>{machines.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}</Select></Field>
        <div className="sm:col-span-2"><Field id="fa-desc" label="Description"><Input id="fa-desc" maxLength={1000} value={f.description} onChange={(e) => set({ description: e.target.value })} placeholder="Serial number, location…" /></Field></div>
      </Card>
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        <Field id="fa-src" label="Acquired" required><Select id="fa-src" value={f.source} onChange={(e) => set({ source: e.target.value })}><option value="bill">On a supplier bill</option><option value="opening">Before using Operis (opening balance)</option><option value="other">Paid another way (bank, loan…)</option></Select></Field>
        <Field id="fa-date" label="Acquisition date" required><Input id="fa-date" type="date" max={isoDateFromToday()} value={f.acquisitionDate} onChange={(e) => set({ acquisitionDate: e.target.value })} /></Field>
        <Field id="fa-cur" label="Currency" required><Select id="fa-cur" value={f.currency} onChange={(e) => set({ currency: e.target.value, sourceBillId: "" })}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        {f.source === "bill" ? <>
          <Field id="fa-bill" label="Bill" required hint={`Posted ${f.currency} bills.`}><Select id="fa-bill" value={f.sourceBillId} onChange={(e) => set({ sourceBillId: e.target.value })}><option value="">Choose…</option>{billsInCurrency.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
          <Field id="fa-from" label="Bill was expensed to" hint="Default Purchases. Pick the asset account if the bill already capitalised it."><Select id="fa-from" value={f.creditAccountId} onChange={(e) => set({ creditAccountId: e.target.value })}><option value="">Purchases (default)</option>{[...expenseAccounts, ...assetAccounts].map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
        </> : null}
        {f.source === "other" ? <Field id="fa-credit" label="Paid from" required><Select id="fa-credit" value={f.creditAccountId} onChange={(e) => set({ creditAccountId: e.target.value })}><option value="">Choose…</option>{creditAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field> : null}
        <Field id="fa-cost" label={`Cost (${f.currency})`} required hint="Before tax."><Input id="fa-cost" inputMode="decimal" className="text-right" value={f.cost} onChange={(e) => set({ cost: e.target.value })} /></Field>
        {f.source === "opening" ? <Field id="fa-openacc" label="Depreciation already charged" hint="Accumulated before Operis."><Input id="fa-openacc" inputMode="decimal" className="text-right" value={f.openingAccumulated} onChange={(e) => set({ openingAccumulated: e.target.value })} /></Field> : null}
      </Card>
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        <Field id="fa-method" label="Depreciation" required><Select id="fa-method" value={f.depreciationMethod} onChange={(e) => set({ depreciationMethod: e.target.value })}><option value="straight_line">Straight line, monthly</option><option value="none">None (e.g. land)</option></Select></Field>
        <Field id="fa-life" label="Useful life (months)" required><Input id="fa-life" inputMode="numeric" className="text-right" value={f.usefulLifeMonths} onChange={(e) => set({ usefulLifeMonths: e.target.value })} /></Field>
        <Field id="fa-salvage" label="Salvage value" hint="Expected value at the end; default 0."><Input id="fa-salvage" inputMode="decimal" className="text-right" value={f.salvageValue} onChange={(e) => set({ salvageValue: e.target.value })} /></Field>
        <Field id="fa-start" label="First month charged" hint="Default: the month after acquisition."><Input id="fa-start" type="month" value={f.depreciationStart} onChange={(e) => set({ depreciationStart: e.target.value })} /></Field>
        <Field id="fa-aacc" label="Asset account" hint="Default 1500."><Select id="fa-aacc" value={f.assetAccountId} onChange={(e) => set({ assetAccountId: e.target.value })}><option value="">Default</option>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
        <Field id="fa-adacc" label="Accumulated depreciation account" hint="Default 1510."><Select id="fa-adacc" value={f.accumulatedAccountId} onChange={(e) => set({ accumulatedAccountId: e.target.value })}><option value="">Default</option>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
        <Field id="fa-exp" label="Depreciation expense account" hint="Default 6500."><Select id="fa-exp" value={f.expenseAccountId} onChange={(e) => set({ expenseAccountId: e.target.value })}><option value="">Default</option>{expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
      </Card>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Registering…">Register asset</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}

/** Charges depreciation for every due month through the chosen month (catches up; never twice). */
export function RunDepreciationForm({ defaultPeriod, assetId }: { defaultPeriod: string; assetId?: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const [period, setPeriod] = useState(defaultPeriod);
  const [result, setResult] = useState<string | null>(null);
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setResult(null);
    const r = await sub.run(() => apiRequest<{ charges: unknown[] }>("/api/v1/assets/depreciation", { method: "POST", body: { period, ...(assetId ? { assetId } : {}) } }));
    if (r?.ok) { setResult(r.data.charges.length ? `${r.data.charges.length} monthly charge(s) posted.` : "Nothing was due."); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-2">
      <Field id="dep-period" label="Charge depreciation through"><Input id="dep-period" type="month" max={defaultPeriod} value={period} onChange={(e) => setPeriod(e.target.value)} /></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Posting…"><Calculator /> Run depreciation</SubmitButton>
      {sub.error ? <span className="text-sm text-destructive">{sub.error}</span> : result ? <span className="text-sm text-muted-foreground">{result}</span> : null}
    </form>
  );
}

/** Sells or scraps an asset. */
export function DisposeAssetForm({ assetId, currency, proceedsAccounts }: { assetId: string; currency: string; proceedsAccounts: Option[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [disposedOn, setDate] = useState(isoDateFromToday());
  const [proceeds, setProceeds] = useState("");
  const [account, setAccount] = useState("");
  const [note, setNote] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const p = proceeds.trim() ? parseDecimalInput(proceeds, { maxDecimals: 2, min: "nonnegative", label: "Proceeds" }) : null;
    if (p && !p.ok) return sub.fail(p.message);
    if (p?.ok && p.value > 0 && !account) return sub.fail("Choose the account the proceeds went into.");
    if (note.trim().length < 5) return sub.fail("Say why (at least 5 characters).");
    const r = await sub.run(() => apiRequest(`/api/v1/assets/${assetId}/dispose`, { method: "POST", body: { disposedOn, note: note.trim(), ...(p?.ok && p.value > 0 ? { proceeds: p.value, proceedsAccountId: account } : {}) } }));
    if (r?.ok) router.refresh();
  }
  return (
    <form onSubmit={onSubmit} noValidate className="grid gap-3 sm:grid-cols-4">
      <div className="sm:col-span-4"><FormError message={sub.error} /></div>
      <Field id="dp-date" label="Disposal date" required><Input id="dp-date" type="date" max={isoDateFromToday()} value={disposedOn} onChange={(e) => setDate(e.target.value)} /></Field>
      <Field id="dp-proceeds" label={`Proceeds (${currency})`} hint="Blank or 0 if scrapped."><Input id="dp-proceeds" inputMode="decimal" className="text-right" value={proceeds} onChange={(e) => setProceeds(e.target.value)} /></Field>
      <Field id="dp-acc" label="Proceeds received into"><Select id="dp-acc" value={account} onChange={(e) => setAccount(e.target.value)}><option value="">—</option>{proceedsAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
      <Field id="dp-note" label="Reason" required><Input id="dp-note" maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} /></Field>
      <div className="sm:col-span-4"><SubmitButton pending={sub.pending} pendingLabel="Disposing…">Dispose of asset</SubmitButton> <span className="text-xs text-muted-foreground">Final. Charge depreciation through the previous month first.</span></div>
    </form>
  );
}
