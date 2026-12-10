"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Search } from "lucide-react";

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

interface Proposal { supplierInvoiceId: string; billNumber: string; supplierReference: string; dueDate: string; overdue: boolean; supplier: string; openBalance: string; inOtherRuns: string; available: string; supplierBlocked: boolean }
interface Opt { id: string; label: string }
const METHODS: [string, string][] = [["bank_transfer", "Bank transfer"], ["cheque", "Cheque"], ["mobile_money", "Mobile money"], ["cash", "Cash"], ["card", "Card"], ["other", "Other"]];

/** Find open bills due by a date, choose what to pay, and save a draft run. */
export function NewPaymentRunForm({ branches, currencies, bankAccounts, defaultBranchId }: { branches: Opt[]; currencies: string[]; bankAccounts: { id: string; name: string; currency: string }[]; defaultBranchId: string | null }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [branchId, setBranchId] = useState(defaultBranchId ?? branches[0]?.id ?? "");
  const [currency, setCurrency] = useState(currencies.includes("USD") ? "USD" : currencies[0] ?? "");
  const [dueBy, setDueBy] = useState(isoDateFromToday(7));
  const [payDate, setPayDate] = useState(isoDateFromToday());
  const [method, setMethod] = useState("bank_transfer");
  const [bankAccountId, setBank] = useState("");
  const [bills, setBills] = useState<Proposal[] | null>(null);
  const [pick, setPick] = useState<Record<string, string>>({});

  async function find() {
    setBills(null);
    const r = await sub.run(() => apiRequest<Proposal[]>(`/api/v1/payables/payment-runs/proposal?branchId=${branchId}&currency=${currency}&dueBy=${dueBy}`));
    if (r?.ok) { setBills(r.data); setPick(Object.fromEntries(r.data.filter((b) => Number(b.available) > 0).map((b) => [b.supplierInvoiceId, b.available]))); }
  }
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const lines = [];
    for (const [id, v] of Object.entries(pick)) {
      if (!v.trim()) continue;
      const a = parseDecimalInput(v, { maxDecimals: 2, min: "positive", label: "Amount" });
      if (!a.ok) return sub.fail(a.message);
      lines.push({ supplierInvoiceId: id, amount: a.value });
    }
    if (!lines.length) return sub.fail("Choose at least one bill.");
    const body = { branchId, currency, method, payDate, ...(bankAccountId ? { bankAccountId } : {}), lines };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/payables/payment-runs", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/payables/payment-runs/${r.data.id}`); router.refresh(); }
  }
  const total = Object.values(pick).reduce((t, v) => t + (Number(v) || 0), 0);
  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-6">
        <Field id="pr-branch" label="Branch"><Select id="pr-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="pr-cur" label="Currency"><Select id="pr-cur" value={currency} onChange={(e) => { setCurrency(e.target.value); setBank(""); }}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <Field id="pr-due" label="Bills due by"><Input id="pr-due" type="date" value={dueBy} onChange={(e) => setDueBy(e.target.value)} /></Field>
        <Field id="pr-pay" label="Pay date"><Input id="pr-pay" type="date" value={payDate} onChange={(e) => setPayDate(e.target.value)} /></Field>
        <Field id="pr-method" label="Method"><Select id="pr-method" value={method} onChange={(e) => setMethod(e.target.value)}>{METHODS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</Select></Field>
        <Field id="pr-bank" label="Paid from"><Select id="pr-bank" value={bankAccountId} onChange={(e) => setBank(e.target.value)}><option value="">Not specified</option>{bankAccounts.filter((b) => b.currency === currency).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>
        <div className="sm:col-span-6"><Button type="button" variant="outline" disabled={sub.pending || !branchId} onClick={find}><Search /> Find open bills</Button></div>
      </Card>
      {bills ? (bills.length === 0 ? <p className="text-sm text-muted-foreground">No open bills due by {formatDate(dueBy)}.</p> : (
        <Card className="p-4">
          <table className="w-full text-sm">
            <thead><tr className="text-left text-muted-foreground"><th>Bill</th><th>Supplier</th><th>Due</th><th className="text-right">Open</th><th className="text-right">In other runs</th><th className="text-right">Pay now</th></tr></thead>
            <tbody>{bills.map((b) => (
              <tr key={b.supplierInvoiceId} className="border-t border-border">
                <td className="py-1">{b.billNumber} <span className="text-muted-foreground">({b.supplierReference})</span></td>
                <td>{b.supplier}{b.supplierBlocked ? " · blocked" : ""}</td>
                <td className={b.overdue ? "text-destructive" : ""}>{formatDate(b.dueDate)}{b.overdue ? " (overdue)" : ""}</td>
                <td className="text-right">{formatMoney(b.openBalance, currency)}</td>
                <td className="text-right">{Number(b.inOtherRuns) ? formatMoney(b.inOtherRuns, currency) : "—"}</td>
                <td className="text-right"><Input aria-label={`Pay ${b.billNumber}`} className="ml-auto w-28 text-right" inputMode="decimal" value={pick[b.supplierInvoiceId] ?? ""} disabled={Number(b.available) <= 0} onChange={(e) => setPick((p) => ({ ...p, [b.supplierInvoiceId]: e.target.value }))} /></td>
              </tr>
            ))}</tbody>
          </table>
          <div className="mt-3 flex items-center gap-3"><SubmitButton pending={sub.pending} pendingLabel="Saving…">Save draft run</SubmitButton><span className="text-sm">Total {formatMoney(String(Math.round(total * 100) / 100), currency)}</span></div>
        </Card>
      )) : null}
    </form>
  );
}
