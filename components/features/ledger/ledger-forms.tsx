"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday } from "../../../lib/receivables-types";

const TYPES = [["asset", "Asset"], ["liability", "Liability"], ["equity", "Equity"], ["income", "Income"], ["expense", "Expense"]] as const;

export function NewAccountForm() {
  const router = useRouter();
  const sub = useSubmission();
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [type, setType] = useState("expense");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!code.trim() || !name.trim()) return sub.fail("Enter a code and a name.");
    const r = await sub.run(() => apiRequest("/api/v1/ledger/accounts", { method: "POST", body: { code: code.trim(), name: name.trim(), type } }), { visibleFields: ["code", "name", "type"] });
    if (r?.ok) { setCode(""); setName(""); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
      <div className="w-full"><FormError message={sub.error} /></div>
      <Field id="acc-code" label="Code"><Input id="acc-code" className="w-28" maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} placeholder="6100" /></Field>
      <Field id="acc-name" label="Name"><Input id="acc-name" className="w-64" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Utilities" /></Field>
      <Field id="acc-type" label="Type"><Select id="acc-type" value={type} onChange={(e) => setType(e.target.value)}>{TYPES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Adding…"><Plus /> Add account</SubmitButton>
    </form>
  );
}

/** Rename an account, or (for non-system accounts) deactivate / reactivate it. */
export function AccountEditor({ account }: { account: { id: string; code: string; name: string; isActive: boolean; systemKey: string | null } }) {
  const router = useRouter();
  const sub = useSubmission();
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState(account.code);
  const [name, setName] = useState(account.name);
  async function save(body: Record<string, unknown>) {
    const r = await sub.run(() => apiRequest(`/api/v1/ledger/accounts/${account.id}`, { method: "PATCH", body }));
    if (r?.ok) { setEditing(false); router.refresh(); }
  }
  if (!editing) {
    return (
      <span className="flex justify-end gap-1">
        {sub.error ? <span className="text-xs text-destructive">{sub.error}</span> : null}
        <Button type="button" variant="ghost" onClick={() => setEditing(true)}>Rename</Button>
        {!account.systemKey ? <Button type="button" variant="ghost" disabled={sub.pending} onClick={() => save({ isActive: !account.isActive })}>{account.isActive ? "Deactivate" : "Reactivate"}</Button> : null}
      </span>
    );
  }
  return (
    <span className="flex items-center justify-end gap-1">
      <Input aria-label="Code" className="w-24" value={code} onChange={(e) => setCode(e.target.value)} />
      <Input aria-label="Name" className="w-48" value={name} onChange={(e) => setName(e.target.value)} />
      <Button type="button" disabled={sub.pending} onClick={() => save({ code: code.trim(), name: name.trim() })}>Save</Button>
      <Button type="button" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button>
      {sub.error ? <span className="text-xs text-destructive">{sub.error}</span> : null}
    </span>
  );
}

interface JLine { key: string; accountId: string; debit: string; credit: string; memo: string; costCentreId: string }
let seq = 0;
const blank = (): JLine => ({ key: `j${++seq}`, accountId: "", debit: "", credit: "", memo: "", costCentreId: "" });

/** A balanced manual journal in one currency. Control accounts (AR/AP) are not offered. */
export function ManualJournalForm({ accounts, currencies, branches, costCentres = [] }: { accounts: { id: string; label: string }[]; currencies: { code: string; decimals: number }[]; branches: { id: string; label: string }[]; costCentres?: { id: string; label: string }[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [entryDate, setDate] = useState(isoDateFromToday());
  const [currency, setCurrency] = useState(currencies[0]?.code ?? "USD");
  const [branchId, setBranchId] = useState("");
  const [memo, setMemo] = useState("");
  const [lines, setLines] = useState<JLine[]>([blank(), blank()]);
  const dp = currencies.find((c) => c.code === currency)?.decimals ?? 2;
  const num = (s: string) => (s.trim() && Number.isFinite(Number(s)) ? Number(s) : 0);
  const dr = lines.reduce((t, l) => t + num(l.debit), 0);
  const crd = lines.reduce((t, l) => t + num(l.credit), 0);
  const diff = Math.round((dr - crd) * 10 ** dp) / 10 ** dp;
  const update = (k: string, patch: Partial<JLine>) => setLines((ls) => ls.map((l) => (l.key === k ? { ...l, ...patch } : l)));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (memo.trim().length < 3) return sub.fail("Describe the journal (at least 3 characters).");
    const out = [];
    for (const [i, l] of lines.entries()) {
      if (!l.accountId && !l.debit.trim() && !l.credit.trim()) continue;
      if (!l.accountId) return sub.fail(`Line ${i + 1}: choose an account.`);
      const side = l.debit.trim() ? "debit" : "credit";
      if (l.debit.trim() && l.credit.trim()) return sub.fail(`Line ${i + 1}: enter a debit or a credit, not both.`);
      const v = parseDecimalInput(side === "debit" ? l.debit : l.credit, { maxDecimals: dp, min: "positive", label: `Line ${i + 1} ${side}` });
      if (!v.ok) return sub.fail(v.message);
      out.push({ accountId: l.accountId, [side]: v.value, ...(l.memo.trim() ? { memo: l.memo.trim() } : {}), ...(l.costCentreId ? { costCentreId: l.costCentreId } : {}) });
    }
    if (out.length < 2) return sub.fail("A journal needs at least two lines.");
    if (diff !== 0) return sub.fail(`The journal doesn't balance: debits ${formatMoney(String(dr), currency)}, credits ${formatMoney(String(crd), currency)}.`);
    const body = { entryDate, currency, memo: memo.trim(), ...(branchId ? { branchId } : {}), lines: out };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/ledger/journals", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/ledger/journals/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-4">
        <Field id="j-date" label="Date" required><Input id="j-date" type="date" max={isoDateFromToday()} value={entryDate} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field id="j-cur" label="Currency" required><Select id="j-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c.code} value={c.code}>{c.code}</option>)}</Select></Field>
        <Field id="j-branch" label="Branch" hint="Optional; blank = organization-wide."><Select id="j-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}><option value="">Organization-wide</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="j-memo" label="Description" required><Input id="j-memo" maxLength={500} value={memo} onChange={(e) => setMemo(e.target.value)} placeholder="e.g. December rent" /></Field>
      </Card>
      <Card>
        <Table>
          <THead><tr><TH>Account</TH><TH className="w-36 text-right">Debit</TH><TH className="w-36 text-right">Credit</TH><TH>Line memo</TH>{costCentres.length ? <TH>Cost centre</TH> : null}<TH className="w-10"><span className="sr-only">Remove</span></TH></tr></THead>
          <TBody>
            {lines.map((l, i) => (
              <TR key={l.key}>
                <TD><Select aria-label={`Line ${i + 1} account`} value={l.accountId} onChange={(e) => update(l.key, { accountId: e.target.value })}><option value="">Choose…</option>{accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></TD>
                <TD><Input aria-label={`Line ${i + 1} debit`} inputMode="decimal" className="text-right" value={l.debit} onChange={(e) => update(l.key, { debit: e.target.value })} /></TD>
                <TD><Input aria-label={`Line ${i + 1} credit`} inputMode="decimal" className="text-right" value={l.credit} onChange={(e) => update(l.key, { credit: e.target.value })} /></TD>
                <TD><Input aria-label={`Line ${i + 1} memo`} maxLength={200} value={l.memo} onChange={(e) => update(l.key, { memo: e.target.value })} /></TD>
                {costCentres.length ? <TD><Select aria-label={`Line ${i + 1} cost centre`} value={l.costCentreId} onChange={(e) => update(l.key, { costCentreId: e.target.value })}><option value="">—</option>{costCentres.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</Select></TD> : null}
                <TD>{lines.length > 2 ? <Button type="button" variant="ghost" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 /></Button> : null}</TD>
              </TR>
            ))}
            <TR className="font-medium"><TD className="text-right">Totals</TD><TD className="text-right">{formatMoney(String(dr), currency)}</TD><TD className="text-right">{formatMoney(String(crd), currency)}</TD><TD className={diff === 0 ? "text-muted-foreground" : "text-destructive"}>{diff === 0 ? "Balanced" : `Out by ${formatMoney(String(Math.abs(diff)), currency)}`}</TD>{costCentres.length ? <TD /> : null}<TD /></TR>
          </TBody>
        </Table>
        <div className="border-t border-border p-3"><Button type="button" variant="outline" onClick={() => setLines((ls) => [...ls, blank()])}><Plus /> Add line</Button></div>
      </Card>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Posting…">Post journal</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}
