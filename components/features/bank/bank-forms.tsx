"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Check, Link2, Plus, Upload, Undo2, X } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatDate, formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday } from "../../../lib/receivables-types";

interface Option { id: string; label: string }
interface BankOpt { id: string; name: string; currency: string }

/** A new bank or cash account, carried on an existing asset account or a new one. */
export function NewBankAccountForm({ assetAccounts, currencies, branches }: { assetAccounts: Option[]; currencies: string[]; branches: Option[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [name, setName] = useState("");
  const [kind, setKind] = useState<"bank" | "cash">("bank");
  const [currency, setCurrency] = useState(currencies.includes("USD") ? "USD" : currencies[0] ?? "");
  const [ledgerMode, setLedgerMode] = useState<"new" | "existing">("new");
  const [ledgerAccountId, setLedgerAccountId] = useState("");
  const [code, setCode] = useState("");
  const [bankName, setBankName] = useState("");
  const [reference, setReference] = useState("");
  const [branchId, setBranchId] = useState("");
  const [reconcileFrom, setReconcileFrom] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!name.trim()) return sub.fail("Give the account a name.");
    if (ledgerMode === "existing" && !ledgerAccountId) return sub.fail("Choose the ledger account that carries it.");
    if (ledgerMode === "new" && !code.trim()) return sub.fail("Give the new ledger account a code (e.g. 1020).");
    const body = {
      name: name.trim(), kind, currency,
      ...(ledgerMode === "existing" ? { ledgerAccountId } : { newLedgerAccount: { code: code.trim() } }),
      ...(bankName.trim() ? { bankName: bankName.trim() } : {}), ...(reference.trim() ? { accountReference: reference.trim() } : {}),
      ...(branchId ? { branchId } : {}), ...(reconcileFrom ? { reconcileFrom } : {}),
    };
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/bank/accounts", { method: "POST", body }));
    if (r?.ok) { router.push(`/bank/accounts/${r.data.id}`); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        <div className="sm:col-span-3"><FormError message={sub.error} /></div>
        <Field id="ba-name" label="Name" required><Input id="ba-name" maxLength={100} value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. CABS USD current" /></Field>
        <Field id="ba-kind" label="Kind" required><Select id="ba-kind" value={kind} onChange={(e) => setKind(e.target.value as "bank" | "cash")}><option value="bank">Bank account</option><option value="cash">Cash box</option></Select></Field>
        <Field id="ba-cur" label="Currency" required hint="Fixed once created."><Select id="ba-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <Field id="ba-mode" label="Ledger account" required hint="Its balance is this ledger account's balance in the currency.">
          <Select id="ba-mode" value={ledgerMode} onChange={(e) => setLedgerMode(e.target.value as "new" | "existing")}><option value="new">Create a new asset account</option><option value="existing">Use an existing asset account</option></Select>
        </Field>
        {ledgerMode === "existing" ? (
          <Field id="ba-ledger" label="Existing account" required><Select id="ba-ledger" value={ledgerAccountId} onChange={(e) => setLedgerAccountId(e.target.value)}><option value="">Choose…</option>{assetAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
        ) : (
          <Field id="ba-code" label="New account code" required><Input id="ba-code" maxLength={20} value={code} onChange={(e) => setCode(e.target.value)} placeholder="1020" /></Field>
        )}
        <Field id="ba-branch" label="Branch" hint="Optional; blank = organization-wide."><Select id="ba-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}><option value="">Organization-wide</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="ba-bank" label="Bank" hint="Optional."><Input id="ba-bank" maxLength={100} value={bankName} onChange={(e) => setBankName(e.target.value)} /></Field>
        <Field id="ba-ref" label="Account reference" hint="Optional — e.g. the last digits. Never the full number."><Input id="ba-ref" maxLength={40} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="…4417" /></Field>
        <Field id="ba-from" label="Reconcile from" hint="Optional. Ledger items before this date count as already cleared."><Input id="ba-from" type="date" max={isoDateFromToday()} value={reconcileFrom} onChange={(e) => setReconcileFrom(e.target.value)} /></Field>
        <div className="sm:col-span-3"><SubmitButton pending={sub.pending} pendingLabel="Adding…"><Plus /> Add account</SubmitButton></div>
      </Card>
    </form>
  );
}

/** A receipt, payment or transfer that no other document records. */
export function BankEntryForm({ accounts, counterAccounts, defaultAccountId, costCentres = [] }: { accounts: BankOpt[]; counterAccounts: Option[]; defaultAccountId?: string; costCentres?: Option[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [kind, setKind] = useState<"receipt" | "payment" | "transfer">("payment");
  const [bankAccountId, setBankAccountId] = useState(defaultAccountId ?? accounts[0]?.id ?? "");
  const [toBankAccountId, setTo] = useState("");
  const [counterAccountId, setCounter] = useState("");
  const [entryDate, setDate] = useState(isoDateFromToday());
  const [amount, setAmount] = useState("");
  const [description, setDescription] = useState("");
  const [reference, setReference] = useState("");
  const [costCentreId, setCostCentreId] = useState("");
  const from = accounts.find((a) => a.id === bankAccountId);
  const targets = accounts.filter((a) => a.id !== bankAccountId && a.currency === from?.currency);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!from) return sub.fail("Choose the bank account.");
    const a = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    if (description.trim().length < 3) return sub.fail("Describe the entry (at least 3 characters).");
    if (kind === "transfer" && !toBankAccountId) return sub.fail("Choose the account the money goes to.");
    if (kind !== "transfer" && !counterAccountId) return sub.fail(kind === "receipt" ? "Choose where the money came from." : "Choose what the money was for.");
    const body = {
      kind, bankAccountId, entryDate, amount: a.value, description: description.trim(),
      ...(kind === "transfer" ? { toBankAccountId } : { counterAccountId, ...(costCentreId ? { costCentreId } : {}) }), ...(reference.trim() ? { reference: reference.trim() } : {}),
    };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/bank/entries", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/bank/entries/${r.data.id}`); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate className="max-w-3xl">
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><FormError message={sub.error} /></div>
        <Field id="be-kind" label="Type" required><Select id="be-kind" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)}><option value="payment">Money out (e.g. bank charges)</option><option value="receipt">Money in (e.g. interest, capital)</option><option value="transfer">Transfer between own accounts</option></Select></Field>
        <Field id="be-acct" label={kind === "transfer" ? "From account" : "Bank / cash account"} required><Select id="be-acct" value={bankAccountId} onChange={(e) => setBankAccountId(e.target.value)}>{accounts.map((b) => <option key={b.id} value={b.id}>{b.name} ({b.currency})</option>)}</Select></Field>
        {kind === "transfer" ? (
          <Field id="be-to" label="To account" required hint="Same currency only; no conversion."><Select id="be-to" value={toBankAccountId} onChange={(e) => setTo(e.target.value)}><option value="">Choose…</option>{targets.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>
        ) : (
          <Field id="be-counter" label={kind === "receipt" ? "Income / source account" : "Expense / other account"} required hint="Customer and supplier money goes through payments, not here."><Select id="be-counter" value={counterAccountId} onChange={(e) => setCounter(e.target.value)}><option value="">Choose…</option>{counterAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
        )}
        <Field id="be-date" label="Date" required><Input id="be-date" type="date" max={isoDateFromToday()} value={entryDate} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field id="be-amount" label={`Amount${from ? ` (${from.currency})` : ""}`} required><Input id="be-amount" inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        {kind !== "transfer" && costCentres.length ? <Field id="be-cc" label="Cost centre" hint="Optional."><Select id="be-cc" value={costCentreId} onChange={(e) => setCostCentreId(e.target.value)}><option value="">—</option>{costCentres.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}</Select></Field> : null}
        <Field id="be-ref" label="Reference" hint="Optional."><Input id="be-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <div className="sm:col-span-2"><Field id="be-desc" label="Description" required><Input id="be-desc" maxLength={300} value={description} onChange={(e) => setDescription(e.target.value)} placeholder="e.g. Monthly service fee" /></Field></div>
        <p className="text-sm text-muted-foreground sm:col-span-2">Posting is immediate. A mistake is voided (the ledger posting is reversed), never edited.</p>
        <div className="flex gap-2 sm:col-span-2">
          <SubmitButton pending={sub.pending} pendingLabel="Posting…">Post entry</SubmitButton>
          <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
        </div>
      </Card>
    </form>
  );
}

/** Upload a statement CSV (read in the browser, sent as text) with its opening and closing balances. */
export function StatementImportForm({ bankAccountId, currency }: { bankAccountId: string; currency: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [csv, setCsv] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [opening, setOpening] = useState("");
  const [closing, setClosing] = useState("");
  const [problems, setProblems] = useState<{ line: number | null; message: string }[]>([]);

  async function onFile(f: File | undefined) {
    setProblems([]);
    if (!f) { setCsv(null); return; }
    if (f.size > 1_000_000) { setCsv(null); return sub.fail("The file is larger than 1 MB."); }
    setFileName(f.name);
    setCsv(await f.text());
  }
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setProblems([]);
    if (!csv) return sub.fail("Choose the statement CSV file.");
    const o = parseDecimalInput(opening, { maxDecimals: 2, min: "any", label: "Opening balance" });
    if (!o.ok) return sub.fail(o.message);
    const c = parseDecimalInput(closing, { maxDecimals: 2, min: "any", label: "Closing balance" });
    if (!c.ok) return sub.fail(c.message);
    const body = { csv, fileName: fileName || undefined, openingBalance: o.value, closingBalance: c.value };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>(`/api/v1/bank/accounts/${bankAccountId}/statements`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/bank/statements/${r.data.id}`); router.refresh(); return; }
    const issues = (r && !r.ok ? (r.error.issues as unknown) : null);
    if (Array.isArray(issues)) setProblems(issues.filter((i): i is { line: number | null; message: string } => !!i && typeof i === "object" && "message" in i && "line" in i));
  }
  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <FormError message={sub.error} />
      {problems.length > 1 ? (
        <ul className="max-h-48 overflow-auto rounded border border-border p-2 text-sm">{problems.map((p, i) => <li key={i}>{p.line ? `Line ${p.line}: ` : ""}{p.message}</li>)}</ul>
      ) : null}
      <div className="flex flex-wrap items-end gap-3">
        <Field id="st-file" label="Statement CSV" required hint="Columns: date (YYYY-MM-DD), description, reference (optional), and amount (money in positive) or money_in / money_out.">
          <Input id="st-file" type="file" accept=".csv,text/csv" onChange={(e) => void onFile(e.target.files?.[0])} />
        </Field>
        <Field id="st-open" label={`Opening balance (${currency})`} required><Input id="st-open" inputMode="decimal" className="w-36 text-right" value={opening} onChange={(e) => setOpening(e.target.value)} /></Field>
        <Field id="st-close" label={`Closing balance (${currency})`} required><Input id="st-close" inputMode="decimal" className="w-36 text-right" value={closing} onChange={(e) => setClosing(e.target.value)} /></Field>
        <SubmitButton pending={sub.pending} pendingLabel="Importing…"><Upload /> Import statement</SubmitButton>
      </div>
      <p className="text-xs text-muted-foreground">All or nothing: if any row is wrong, the balances don&apos;t add up, or a transaction was already imported, nothing is stored.</p>
    </form>
  );
}

export interface OpenLedgerLine { journalLineId: string; entryId: string; entryNumber: string; entryDate: string; sourceRef: string | null; memo: string | null; amount: string }

/** Actions on one unmatched statement line: match (suggested or chosen ledger lines), book it, or exclude it. */
export function StatementLineActions({ line, currency, suggestions, open, counterAccounts }: {
  line: { id: string; amount: string; description: string };
  currency: string;
  suggestions: OpenLedgerLine[];
  open: OpenLedgerLine[];
  counterAccounts: Option[];
}) {
  const router = useRouter();
  const sub = useSubmission();
  const [mode, setMode] = useState<"none" | "pick" | "book" | "exclude">("none");
  const [picked, setPicked] = useState<string[]>([]);
  const [counter, setCounter] = useState("");
  const [reason, setReason] = useState("");
  const sign = Math.sign(Number(line.amount));
  const choices = open.filter((o) => Math.sign(Number(o.amount)) === sign);
  const pickedTotal = choices.filter((c) => picked.includes(c.journalLineId)).reduce((t, c) => t + Number(c.amount), 0);

  async function post(path: string, body?: unknown) {
    const r = await sub.run(() => apiRequest(path, { method: "POST", body: body ?? {} }));
    if (r?.ok) { setMode("none"); setPicked([]); router.refresh(); }
  }
  const best = suggestions[0];
  return (
    <div className="space-y-2">
      {sub.error ? <p className="text-xs text-destructive">{sub.error}</p> : null}
      <div className="flex flex-wrap gap-1">
        {best ? <Button type="button" disabled={sub.pending} onClick={() => post(`/api/v1/bank/statement-lines/${line.id}/match`, { journalLineIds: [best.journalLineId] })}><Check /> Match {best.sourceRef ?? best.entryNumber}</Button> : null}
        <Button type="button" variant="outline" onClick={() => setMode(mode === "pick" ? "none" : "pick")}><Link2 /> Choose…</Button>
        <Button type="button" variant="outline" onClick={() => setMode(mode === "book" ? "none" : "book")}><Plus /> Book it</Button>
        <Button type="button" variant="ghost" onClick={() => setMode(mode === "exclude" ? "none" : "exclude")}><X /> Exclude</Button>
      </div>
      {mode === "pick" ? (
        <div className="rounded border border-border p-2">
          {choices.length === 0 ? <p className="text-sm text-muted-foreground">No open ledger items on this side.</p> : (
            <ul className="max-h-56 space-y-1 overflow-auto text-sm">
              {choices.map((c) => (
                <li key={c.journalLineId}><label className="flex items-center gap-2"><input type="checkbox" checked={picked.includes(c.journalLineId)} onChange={(e) => setPicked((p) => (e.target.checked ? [...p, c.journalLineId] : p.filter((x) => x !== c.journalLineId)))} />
                  <span>{formatDate(c.entryDate)} · {c.sourceRef ?? c.entryNumber} · {c.memo ?? ""}</span><span className="ml-auto tabular-nums">{formatMoney(c.amount, currency)}</span></label></li>
              ))}
            </ul>
          )}
          <div className="mt-2 flex items-center gap-2 text-sm">
            <span>Chosen {formatMoney(String(pickedTotal), currency)} of {formatMoney(line.amount, currency)}</span>
            <Button type="button" disabled={sub.pending || picked.length === 0} onClick={() => post(`/api/v1/bank/statement-lines/${line.id}/match`, { journalLineIds: picked })}>Match</Button>
          </div>
        </div>
      ) : null}
      {mode === "book" ? (
        <div className="flex flex-wrap items-end gap-2 rounded border border-border p-2">
          <Field id={`bk-${line.id}`} label={sign > 0 ? "Money came from" : "Money was for"}><Select id={`bk-${line.id}`} value={counter} onChange={(e) => setCounter(e.target.value)}><option value="">Choose…</option>{counterAccounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}</Select></Field>
          <Button type="button" disabled={sub.pending || !counter} onClick={() => post(`/api/v1/bank/statement-lines/${line.id}/book`, { counterAccountId: counter })}>Post and match</Button>
        </div>
      ) : null}
      {mode === "exclude" ? (
        <div className="flex flex-wrap items-end gap-2 rounded border border-border p-2">
          <Field id={`ex-${line.id}`} label="Reason"><Input id={`ex-${line.id}`} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. bank error, reversed next month" /></Field>
          <Button type="button" variant="outline" disabled={sub.pending || reason.trim().length < 5} onClick={() => post(`/api/v1/bank/statement-lines/${line.id}/exclude`, { reason: reason.trim() })}>Exclude</Button>
        </div>
      ) : null}
    </div>
  );
}

/** Undo a match or an exclusion (only while the statement is not reconciled). */
export function UndoLineButton({ lineId }: { lineId: string }) {
  const router = useRouter();
  const sub = useSubmission();
  return (
    <span className="inline-flex items-center gap-1">
      <Button type="button" variant="ghost" disabled={sub.pending} onClick={async () => { const r = await sub.run(() => apiRequest(`/api/v1/bank/statement-lines/${lineId}/unmatch`, { method: "POST", body: {} })); if (r?.ok) router.refresh(); }}><Undo2 /> Undo</Button>
      {sub.error ? <span className="text-xs text-destructive">{sub.error}</span> : null}
    </span>
  );
}
