"use client";

import { BankAccountField, type BankAccountOption } from "../bank/bank-account-field";
import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday, PAYMENT_METHOD_LABELS } from "../../../lib/receivables-types";

/** Moves part of one invoice's credit balance onto an open invoice of the same customer. */
export function ApplyCreditForm({
  source,
  targets,
  currency,
}: {
  source: { id: string; invoiceNumber: string; creditBalance: string };
  targets: { id: string; invoiceNumber: string; outstanding: string }[];
  currency: string;
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [targetId, setTargetId] = useState(targets[0]?.id ?? "");
  const target = targets.find((t) => t.id === targetId);
  const max = target ? Math.min(Number(source.creditBalance), Number(target.outstanding)) : 0;
  const [amount, setAmount] = useState(max ? String(max) : "");
  const [appliedOn, setAppliedOn] = useState(isoDateFromToday());

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!target) return sub.fail("Choose the invoice to apply the credit to.");
    const a = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    if (a.value > max) return sub.fail(`At most ${formatMoney(String(max), currency)} can be applied.`);
    const body = { sourceInvoiceId: source.id, targetInvoiceId: target.id, amount: a.value, appliedOn };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest("/api/v1/credit-applications", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/invoices/${target.id}`); router.refresh(); }
  }

  if (targets.length === 0) return <Card className="p-4 text-sm text-muted-foreground">This customer has no other open invoice in {currency} in this branch to apply the credit to. You can refund it instead.</Card>;
  return (
    <form onSubmit={onSubmit} noValidate className="max-w-2xl">
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><FormError message={sub.error} /></div>
        <Field id="ca-target" label="Apply to" required>
          <Select id="ca-target" value={targetId} onChange={(e) => { setTargetId(e.target.value); const t = targets.find((x) => x.id === e.target.value); if (t) setAmount(String(Math.min(Number(source.creditBalance), Number(t.outstanding)))); }}>
            {targets.map((t) => <option key={t.id} value={t.id}>{t.invoiceNumber} — owes {formatMoney(t.outstanding, currency)}</option>)}
          </Select>
        </Field>
        <Field id="ca-amount" label={`Amount (${currency})`} required hint={`Up to ${formatMoney(String(max), currency)}.`}>
          <Input id="ca-amount" inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field id="ca-date" label="Applied on" required hint="Today or earlier.">
          <Input id="ca-date" type="date" value={appliedOn} max={isoDateFromToday()} onChange={(e) => setAppliedOn(e.target.value)} />
        </Field>
        <div className="flex items-end gap-2 sm:col-span-2">
          <SubmitButton pending={sub.pending} pendingLabel="Applying…">Apply credit</SubmitButton>
          <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
        </div>
      </Card>
    </form>
  );
}

/** Drafts a refund out of a payment's unallocated cash or an invoice's credit balance. */
export function NewRefundForm({ source, currency, available, bankAccounts = [] }: { source: { paymentId?: string; invoiceId?: string; label: string }; currency: string; available: string; bankAccounts?: BankAccountOption[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [amount, setAmount] = useState(available);
  const [method, setMethod] = useState("bank_transfer");
  const [bankAccountId, setBankAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const a = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    if (a.value > Number(available)) return sub.fail(`At most ${formatMoney(available, currency)} is available to refund.`);
    const body = {
      ...(source.paymentId ? { paymentId: source.paymentId } : { invoiceId: source.invoiceId }),
      amount: a.value, method, ...(bankAccountId ? { bankAccountId } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}),
    };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/refunds", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current, visibleFields: ["amount", "method", "reference", "notes"] });
    if (r?.ok) { router.push(`/refunds/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-2xl">
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><FormError message={sub.error} /></div>
        <p className="text-sm sm:col-span-2">Out of <strong>{source.label}</strong>: {formatMoney(available, currency)} available.</p>
        <Field id="rf-amount" label={`Amount (${currency})`} required>
          <Input id="rf-amount" inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field id="rf-method" label="Paid back by" required>
          <Select id="rf-method" value={method} onChange={(e) => setMethod(e.target.value)}>
            {Object.entries(PAYMENT_METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </Field>
        <BankAccountField id="rf-bank" label="Paid from" accounts={bankAccounts} currency={currency} value={bankAccountId} onChange={setBankAccountId} />
        <Field id="rf-ref" label="Reference" hint="Optional — e.g. the bank transfer reference.">
          <Input id="rf-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} />
        </Field>
        <Field id="rf-notes" label="Notes" hint="Optional.">
          <Textarea id="rf-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
        <div className="flex gap-2 sm:col-span-2">
          <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save draft refund</SubmitButton>
          <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
        </div>
      </Card>
    </form>
  );
}
