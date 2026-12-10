"use client";

import { BankAccountField, type BankAccountOption } from "../bank/bank-account-field";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { Notice } from "../../ui/notice";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { CurrencySelect, FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatDate, formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import type { Currency } from "../../../lib/api-types";
import { isoDateFromToday, PAYMENT_METHOD_LABELS, type InvoicePage, type InvoiceView } from "../../../lib/receivables-types";

/**
 * Records money received from a customer and, optionally, applies it to that
 * customer's open invoices in the same branch and currency. Whatever isn't
 * applied stays on the customer's account (unapplied) and can be allocated
 * later from the payment's page. The server re-checks every amount under a lock.
 */
/** Oldest first: due date, then issue date, then number (gap-free, so it follows issue order). */
function oldestFirst(a: InvoiceView, b: InvoiceView): number {
  return (a.dueDate ?? "").localeCompare(b.dueDate ?? "")
    || (a.issueDate ?? "").localeCompare(b.issueDate ?? "")
    || (a.invoiceNumber ?? "").localeCompare(b.invoiceNumber ?? "");
}

export function PaymentForm({
  customers,
  branches,
  currencies,
  defaultBranchId,
  defaultCustomerId,
  bankAccounts = [],
}: {
  customers: { id: string; name: string }[];
  branches: { id: string; name: string }[];
  currencies: Currency[];
  defaultBranchId: string | null;
  defaultCustomerId?: string;
  bankAccounts?: BankAccountOption[];
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [customerId, setCustomerId] = useState(defaultCustomerId ?? "");
  const [branchId, setBranchId] = useState(defaultBranchId ?? (branches.length === 1 ? branches[0]!.id : ""));
  const [currency, setCurrency] = useState(currencies.some((c) => c.code === "USD") ? "USD" : "");
  const [amount, setAmount] = useState("");
  const [receivedOn, setReceivedOn] = useState(isoDateFromToday());
  const [method, setMethod] = useState("bank_transfer");
  const [bankAccountId, setBankAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");
  // Fetched open invoices and the amounts typed against them both belong to ONE
  // (customer, branch, currency) selection; keying them to it means changing the
  // selection shows nothing stale and needs no reset-in-an-effect.
  const selectionKey = customerId && branchId && currency ? `${customerId}|${branchId}|${currency}` : null;
  const [loaded, setLoaded] = useState<{ key: string; rows: InvoiceView[] | null; error: string | null } | null>(null);
  const [appliedState, setAppliedState] = useState<{ key: string | null; values: Record<string, string> }>({ key: null, values: {} });
  const invoices = selectionKey && loaded?.key === selectionKey ? loaded.rows : null;
  const loadError = selectionKey && loaded?.key === selectionKey ? loaded.error : null;
  const applied = appliedState.key === selectionKey ? appliedState.values : {};
  const setApplied = (update: Record<string, string> | ((prev: Record<string, string>) => Record<string, string>)) =>
    setAppliedState((prev) => {
      const base = prev.key === selectionKey ? prev.values : {};
      return { key: selectionKey, values: typeof update === "function" ? update(base) : update };
    });
  const [local, setLocal] = useState<Record<string, string>>({});
  const errors = { ...sub.fieldErrors, ...local };
  const decimals = currencies.find((c) => c.code === currency)?.decimals ?? 2;

  // Open invoices for the chosen customer + branch + currency (the only ones a payment may settle).
  useEffect(() => {
    if (!selectionKey) return;
    const ctrl = new AbortController();
    const qs = new URLSearchParams({ customerId, branchId, currency, open: "true", limit: "100" });
    void apiRequest<InvoicePage>(`/api/v1/invoices?${qs.toString()}`, { signal: ctrl.signal }).then((r) => {
      if (ctrl.signal.aborted) return;
      setLoaded(
        r.ok
          ? { key: selectionKey, rows: [...r.data.rows].sort(oldestFirst), error: null }
          : { key: selectionKey, rows: null, error: r.error.message },
      );
    });
    return () => ctrl.abort();
  }, [selectionKey, customerId, branchId, currency]);

  const appliedTotal = Object.values(applied).reduce((t, v) => t + (Number(v) || 0), 0);
  const amountNum = Number(amount) || 0;

  function fillOldestFirst() {
    let left = Math.round(amountNum * 10 ** decimals);
    const next: Record<string, string> = {};
    for (const inv of invoices ?? []) {
      if (left <= 0) break;
      const owed = Math.round(Number(inv.outstanding) * 10 ** decimals);
      const take = Math.min(owed, left);
      if (take > 0) next[inv.id] = (take / 10 ** decimals).toFixed(decimals);
      left -= take;
    }
    setApplied(next);
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const problems: Record<string, string> = {};
    if (!customerId) problems.customerId = "Choose a customer.";
    if (!branchId) problems.branchId = "Choose a branch.";
    if (!currency) problems.currency = "Choose a currency.";
    const amt = parseDecimalInput(amount, { maxDecimals: decimals, min: "positive", label: "Amount" });
    if (!amt.ok) problems.amount = amt.message;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(receivedOn)) problems.receivedOn = "Enter the date the money was received.";

    const allocations: { invoiceId: string; amount: number }[] = [];
    for (const inv of invoices ?? []) {
      const raw = applied[inv.id]?.trim();
      if (!raw) continue;
      const p = parseDecimalInput(raw, { maxDecimals: decimals, min: "positive", label: "Amount" });
      if (!p.ok) problems[`alloc.${inv.id}`] = p.message;
      else if (p.value > Number(inv.outstanding)) problems[`alloc.${inv.id}`] = `Only ${formatMoney(inv.outstanding, currency)} is outstanding.`;
      else allocations.push({ invoiceId: inv.id, amount: p.value });
    }
    if (amt.ok && allocations.reduce((t, a) => t + a.amount, 0) > amt.value + 1e-9) problems.form = "The amounts applied to invoices add up to more than the payment.";
    setLocal(problems);
    if (Object.keys(problems).length) return sub.fail(problems.form ?? "Fix the highlighted fields and try again.");

    const payload = {
      branchId,
      customerId,
      currency,
      amount: amt.ok ? amt.value : 0,
      receivedOn,
      method,
      bankAccountId: bankAccounts.find((b) => b.id === bankAccountId && b.currency === currency)?.id,
      reference: reference.trim() || undefined,
      notes: notes.trim() || undefined,
      allocations: allocations.length ? allocations : undefined,
    };
    const prepared = idem.current.prepare(payload);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const result = await sub.run(
      () => apiRequest<{ id: string }>("/api/v1/payments", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...payload } }),
      { idempotency: idem.current },
    );
    if (result?.ok) {
      router.push(`/payments/${result.data.id}`);
      router.refresh();
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-5xl space-y-5">
      <FormError message={sub.error} />
      {local.form ? <Notice tone="danger">{local.form}</Notice> : null}

      <Card className="grid gap-4 p-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field id="pay-customer" label="Customer" required error={errors.customerId}>
          <Select id="pay-customer" value={customerId} onChange={(e) => setCustomerId(e.target.value)} aria-invalid={errors.customerId ? true : undefined}>
            <option value="">Choose customer…</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </Select>
        </Field>
        <Field id="pay-branch" label="Received at branch" required error={errors.branchId}>
          <Select id="pay-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)} aria-invalid={errors.branchId ? true : undefined}>
            <option value="">Choose branch…</option>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
        <Field id="pay-currency" label="Currency" required error={errors.currency}>
          <CurrencySelect id="pay-currency" value={currency} onChange={setCurrency} currencies={currencies} invalid={!!errors.currency} />
        </Field>
        <Field id="pay-amount" label="Amount received" required error={errors.amount}>
          <Input id="pay-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} aria-invalid={errors.amount ? true : undefined} />
        </Field>
        <Field id="pay-date" label="Received on" required error={errors.receivedOn}>
          <Input id="pay-date" type="date" value={receivedOn} max={isoDateFromToday()} onChange={(e) => setReceivedOn(e.target.value)} />
        </Field>
        <Field id="pay-method" label="Method" required>
          <Select id="pay-method" value={method} onChange={(e) => setMethod(e.target.value)}>
            {Object.entries(PAYMENT_METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
          </Select>
        </Field>
        <BankAccountField id="pay-bank" label="Paid into" accounts={bankAccounts} currency={currency} value={bankAccountId} onChange={setBankAccountId} />
        <Field id="pay-ref" label="Reference" hint="Optional — bank or mobile-money transaction reference.">
          <Input id="pay-ref" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />
        </Field>
        <Field id="pay-notes" label="Notes" hint="Optional." className="sm:col-span-2">
          <Textarea id="pay-notes" rows={1} value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </Card>

      <section aria-labelledby="apply-h" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 id="apply-h" className="text-sm font-semibold">Apply to open invoices <span className="font-normal text-muted-foreground">(optional)</span></h2>
          {invoices && invoices.length > 0 ? <Button type="button" variant="outline" onClick={fillOldestFirst} disabled={amountNum <= 0}>Fill oldest first</Button> : null}
        </div>
        {loadError ? (
          <Notice tone="danger">Open invoices couldn&apos;t be loaded: {loadError}</Notice>
        ) : !selectionKey ? (
          <Card className="p-4 text-sm text-muted-foreground">Choose the customer, branch and currency to see their open invoices.</Card>
        ) : !invoices ? (
          <Card className="p-4 text-sm text-muted-foreground">Loading open invoices…</Card>
        ) : invoices.length === 0 ? (
          <Card className="p-4 text-sm text-muted-foreground">This customer has no open {currency} invoices at this branch. The whole payment will be kept on account.</Card>
        ) : (
          <Card>
            <Table>
              <THead><tr><TH>Invoice</TH><TH>Due</TH><TH className="text-right">Outstanding</TH><TH className="text-right">Apply</TH></tr></THead>
              <TBody>
                {invoices.map((inv) => {
                  const err = errors[`alloc.${inv.id}`];
                  return (
                    <TR key={inv.id}>
                      <TD className="font-medium">{inv.invoiceNumber}{inv.overdue ? <span className="ml-2 text-xs text-destructive">{inv.daysOverdue} days overdue</span> : null}</TD>
                      <TD>{formatDate(inv.dueDate)}</TD>
                      <TD className="text-right">{formatMoney(inv.outstanding, currency)}</TD>
                      <TD className="text-right">
                        <div className="ml-auto w-36">
                          <Field id={`ap-${inv.id}`} label={`Apply to ${inv.invoiceNumber}`} error={err} className="[&_label]:sr-only">
                            <Input id={`ap-${inv.id}`} inputMode="decimal" className="text-right" value={applied[inv.id] ?? ""} onChange={(e) => setApplied((a) => ({ ...a, [inv.id]: e.target.value }))} aria-invalid={err ? true : undefined} />
                          </Field>
                        </div>
                      </TD>
                    </TR>
                  );
                })}
              </TBody>
            </Table>
            <p className="border-t border-border px-4 py-3 text-right text-sm">
              Applied {formatMoney(appliedTotal.toFixed(decimals), currency)} · kept on account{" "}
              <strong>{formatMoney(Math.max(amountNum - appliedTotal, 0).toFixed(decimals), currency)}</strong>
            </p>
          </Card>
        )}
      </section>

      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Recording…">Record payment</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}
