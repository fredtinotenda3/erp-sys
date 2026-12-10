"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Lock, Plus } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { formatMoney } from "../../../lib/format";

/** Moves the "books closed through" date. Moving it back is owner-only (the server decides). */
export function BooksLockForm({ current }: { current: string | null }) {
  const router = useRouter();
  const sub = useSubmission();
  const [date, setDate] = useState(current ?? "");
  const [reason, setReason] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 3) return sub.fail("Give a reason.");
    const r = await sub.run(() => apiRequest("/api/v1/ledger/books", { method: "POST", body: { closedThrough: date || null, reason: reason.trim() } }));
    if (r?.ok) { setReason(""); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
      <div className="w-full"><FormError message={sub.error} /></div>
      <Field id="lock-date" label="Books closed through" hint="Blank removes the lock (owner only)."><Input id="lock-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
      <Field id="lock-reason" label="Reason" required><Input id="lock-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. November reviewed" /></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Saving…"><Lock /> Set lock</SubmitButton>
    </form>
  );
}

interface Preview { currency: string; netIncome: string; accounts: { code: string; name: string; type: string; balance: string }[] }

/** Previews and closes a calendar year (every currency at once). */
export function CloseYearForm({ defaultYear }: { defaultYear: number }) {
  const router = useRouter();
  const sub = useSubmission();
  const [year, setYear] = useState(String(defaultYear));
  const [preview, setPreview] = useState<Preview[] | null>(null);
  async function onPreview() {
    setPreview(null);
    const r = await sub.run(() => apiRequest<Preview[]>(`/api/v1/ledger/year-end?fiscalYear=${encodeURIComponent(year)}`));
    if (r?.ok) setPreview(r.data);
  }
  async function onClose(e: FormEvent) {
    e.preventDefault();
    if (!window.confirm(`Close ${year}? Income and expenses move to Retained earnings and the books are locked through 31 December ${year}.`)) return;
    const r = await sub.run(() => apiRequest("/api/v1/ledger/year-end", { method: "POST", body: { fiscalYear: Number(year) } }));
    if (r?.ok) { setPreview(null); router.refresh(); }
  }
  return (
    <form onSubmit={onClose} noValidate className="space-y-3">
      <FormError message={sub.error} />
      <div className="flex flex-wrap items-end gap-3">
        <Field id="ye-year" label="Year"><Input id="ye-year" inputMode="numeric" className="w-28" value={year} onChange={(e) => setYear(e.target.value)} /></Field>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={onPreview}>Preview</Button>
        <SubmitButton pending={sub.pending} pendingLabel="Closing…">Close year</SubmitButton>
      </div>
      {preview ? (preview.length === 0 ? <p className="text-sm text-muted-foreground">No income or expense activity in {year}.</p> : preview.map((p) => (
        <Card key={p.currency} className="p-3 text-sm">
          <div className="mb-1 font-medium">{p.currency}: net income {formatMoney(p.netIncome, p.currency)} moves to Retained earnings</div>
          <ul className="grid gap-x-6 sm:grid-cols-2">{p.accounts.map((a, i) => <li key={i} className="flex justify-between"><span>{a.code} · {a.name}</span><span className="tabular-nums">{formatMoney(a.balance, p.currency)}</span></li>)}</ul>
        </Card>
      ))) : null}
    </form>
  );
}

export function ReopenYearForm({ years }: { years: number[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [year, setYear] = useState(String(years[0] ?? ""));
  const [reason, setReason] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 5) return sub.fail("Give a reason of at least 5 characters.");
    const r = await sub.run(() => apiRequest("/api/v1/ledger/year-end/reopen", { method: "POST", body: { fiscalYear: Number(year), reason: reason.trim() } }));
    if (r?.ok) { setReason(""); router.refresh(); }
  }
  if (!years.length) return null;
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
      <div className="w-full"><FormError message={sub.error} /></div>
      <Field id="ro-year" label="Closed year"><Select id="ro-year" value={year} onChange={(e) => setYear(e.target.value)}>{years.map((y) => <option key={y} value={y}>{y}</option>)}</Select></Field>
      <Field id="ro-reason" label="Reason" required><Input id="ro-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} /></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Reopening…">Reopen year</SubmitButton>
      <span className="text-xs text-muted-foreground">Move the lock back before 31 December first.</span>
    </form>
  );
}

export function CostCentreForm() {
  const router = useRouter();
  const sub = useSubmission();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || !name.trim()) return sub.fail("Give a code and a name.");
    const r = await sub.run(() => apiRequest("/api/v1/ledger/cost-centres", { method: "POST", body: { code: code.trim(), name: name.trim() } }));
    if (r?.ok) { setCode(""); setName(""); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
      <div className="w-full"><FormError message={sub.error} /></div>
      <Field id="cc-code" label="Code" required><Input id="cc-code" maxLength={20} className="w-32" value={code} onChange={(e) => setCode(e.target.value)} placeholder="PROD" /></Field>
      <Field id="cc-name" label="Name" required><Input id="cc-name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Production" /></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Adding…"><Plus /> Add cost centre</SubmitButton>
    </form>
  );
}

export function CostCentreToggle({ id, isActive }: { id: string; isActive: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  const busy = useRef(false);
  return (
    <Button type="button" variant="ghost" disabled={sub.pending} onClick={async () => { if (busy.current) return; busy.current = true; const r = await sub.run(() => apiRequest(`/api/v1/ledger/cost-centres/${id}`, { method: "PATCH", body: { isActive: !isActive } })); busy.current = false; if (r?.ok) router.refresh(); }}>
      {isActive ? "Deactivate" : "Reactivate"}{sub.error ? ` (${sub.error})` : ""}
    </Button>
  );
}
