"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";

interface Option { id: string; label: string }
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function NewBudgetForm({ currencies, branches, defaultYear, costCentres = [] }: { currencies: string[]; branches: Option[]; defaultYear: number; costCentres?: Option[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [name, setName] = useState(`Budget ${defaultYear}`);
  const [fiscalYear, setYear] = useState(String(defaultYear));
  const [currency, setCurrency] = useState(currencies.includes("USD") ? "USD" : currencies[0] ?? "");
  const [branchId, setBranchId] = useState("");
  const [costCentreId, setCostCentreId] = useState("");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const y = Number.parseInt(fiscalYear, 10);
    if (!(y >= 2000 && y <= 2200)) return sub.fail("Enter a year between 2000 and 2200.");
    if (!name.trim()) return sub.fail("Give the budget a name.");
    const body = { name: name.trim(), fiscalYear: y, currency, ...(branchId ? { branchId } : {}), ...(costCentreId ? { costCentreId } : {}) };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/budgets", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/budgets/${r.data.id}`); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-4 p-4 sm:grid-cols-6">
        <div className="sm:col-span-6"><FormError message={sub.error} /></div>
        <Field id="b-name" label="Name" required><Input id="b-name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} /></Field>
        <Field id="b-year" label="Year" required hint="Calendar year."><Input id="b-year" inputMode="numeric" value={fiscalYear} onChange={(e) => setYear(e.target.value)} /></Field>
        <Field id="b-cur" label="Currency" required><Select id="b-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <Field id="b-branch" label="Branch"><Select id="b-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}><option value="">Organization-wide</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="b-cc" label="Department / cost centre" hint="Optional."><Select id="b-cc" value={costCentreId} onChange={(e) => setCostCentreId(e.target.value)}><option value="">All</option>{costCentres.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</Select></Field>
        <div className="flex items-end"><SubmitButton pending={sub.pending} pendingLabel="Creating…"><Plus /> Create draft</SubmitButton></div>
      </Card>
    </form>
  );
}

interface Row { key: number; accountId: string; months: string[] }

/** The draft's account x month grid. Saving replaces all lines. */
export function BudgetGrid({ budgetId, currency, accounts, initial }: { budgetId: string; currency: string; accounts: (Option & { type: string })[]; initial: { accountId: string; months: string[] }[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [rows, setRows] = useState<Row[]>(initial.map((l, i) => ({ key: i, accountId: l.accountId, months: l.months.map((m) => (Number(m) ? m : "")) })));
  const [nextKey, setNextKey] = useState(10_000);
  const [saved, setSaved] = useState(false);
  const setCell = (key: number, i: number, v: string) => { setSaved(false); setRows((rs) => rs.map((r) => (r.key === key ? { ...r, months: r.months.map((m, j) => (j === i ? v : m)) } : r))); };
  const spread = (key: number) => {
    const total = Number(window.prompt("Annual amount to spread evenly over 12 months?") ?? "");
    if (!(total > 0)) return;
    const each = Math.floor((total / 12) * 100) / 100;
    const last = Math.round((total - each * 11) * 100) / 100;
    setRows((rs) => rs.map((r) => (r.key === key ? { ...r, months: [...Array.from({ length: 11 }, () => String(each)), String(last)] } : r)));
  };
  const used = new Set(rows.map((r) => r.accountId));

  async function onSave(e: FormEvent) {
    e.preventDefault();
    const lines: { accountId: string; months: number[] }[] = [];
    for (const r of rows) {
      if (!r.accountId) return sub.fail("Choose an account on every row (or remove it).");
      const months: number[] = [];
      for (const [i, m] of r.months.entries()) {
        if (!m.trim()) { months.push(0); continue; }
        const p = parseDecimalInput(m, { maxDecimals: 2, min: "nonnegative", label: `${MONTHS[i]} amount` });
        if (!p.ok) return sub.fail(p.message);
        months.push(p.value);
      }
      lines.push({ accountId: r.accountId, months });
    }
    const res = await sub.run(() => apiRequest(`/api/v1/budgets/${budgetId}`, { method: "PATCH", body: { lines } }));
    if (res?.ok) { setSaved(true); router.refresh(); }
  }
  const total = (r: Row) => r.months.reduce((t, m) => t + (Number(m) || 0), 0);
  return (
    <form onSubmit={onSave} noValidate className="space-y-3">
      <FormError message={sub.error} />
      <div className="overflow-x-auto">
        <table className="text-sm">
          <thead><tr><th className="px-1 text-left">Account</th>{MONTHS.map((m) => <th key={m} className="px-1 text-right">{m}</th>)}<th className="px-1 text-right">Year</th><th /></tr></thead>
          <tbody>{rows.map((r) => (
            <tr key={r.key}>
              <td className="px-1"><Select aria-label="Account" value={r.accountId} onChange={(e) => setRows((rs) => rs.map((x) => (x.key === r.key ? { ...x, accountId: e.target.value } : x)))}><option value="">Choose…</option>{accounts.filter((a) => a.id === r.accountId || !used.has(a.id)).map((a) => <option key={a.id} value={a.id}>{a.label} ({a.type})</option>)}</Select></td>
              {r.months.map((m, i) => <td key={i} className="px-1"><Input aria-label={`${MONTHS[i]}`} inputMode="decimal" className="w-24 text-right" value={m} onChange={(e) => setCell(r.key, i, e.target.value)} /></td>)}
              <td className="px-1 text-right tabular-nums">{formatMoney(String(Math.round(total(r) * 100) / 100), currency)}</td>
              <td className="whitespace-nowrap px-1"><Button type="button" variant="ghost" onClick={() => spread(r.key)}>Spread</Button><Button type="button" variant="ghost" aria-label="Remove row" onClick={() => setRows((rs) => rs.filter((x) => x.key !== r.key))}><Trash2 /></Button></td>
            </tr>
          ))}</tbody>
        </table>
      </div>
      <div className="flex items-center gap-2">
        <Button type="button" variant="outline" onClick={() => { setRows((rs) => [...rs, { key: nextKey, accountId: "", months: Array.from({ length: 12 }, () => "") }]); setNextKey((k) => k + 1); }}><Plus /> Add account</Button>
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save budget</SubmitButton>
        {saved ? <span className="text-sm text-muted-foreground">Saved.</span> : null}
      </div>
    </form>
  );
}
