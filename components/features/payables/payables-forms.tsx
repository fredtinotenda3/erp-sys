"use client";

import { BankAccountField, type BankAccountOption } from "../bank/bank-account-field";
import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, Trash2 } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Notice } from "../../ui/notice";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday, PAYMENT_METHOD_LABELS } from "../../../lib/receivables-types";

export interface Option { id: string; label: string }
export interface TaxOption { id: string; code: string; ratePercent: string }

// ---------------------------------------------------------------------------
// Bills
// ---------------------------------------------------------------------------

interface BillLineState {
  key: string;
  include: boolean;
  purchaseOrderLineId?: string;
  label?: string;
  maxQty?: string;
  description: string;
  quantity: string;
  unitPrice: string;
  discountPercent: string;
  taxRateId: string;
  accountId: string;
  costCentreId?: string;
}

export interface BillableLine { purchaseOrderLineId: string; lineNo: number; sku: string; description: string; uom: string; billableQty: string; unitPrice: string }

let keySeq = 0;
const newKey = () => `l${++keySeq}`;
const blankLine = (): BillLineState => ({ key: newKey(), include: true, description: "", quantity: "1", unitPrice: "", discountPercent: "", taxRateId: "", accountId: "" });

/** Create or edit a draft bill: from a purchase order's received lines, and/or free charge lines. */
export function BillForm({
  mode,
  billId,
  po,
  suppliers,
  branches,
  currencies,
  taxRates,
  accounts,
  costCentres = [],
  initial,
}: {
  mode: "create" | "edit";
  billId?: string;
  po?: { id: string; poNumber: string; supplierName: string; currency: string; lines: BillableLine[] };
  suppliers: Option[];
  branches: Option[];
  currencies: string[];
  taxRates: TaxOption[];
  accounts: Option[];
  costCentres?: Option[];
  initial?: { supplierReference: string; invoiceDate: string | null; dueDate: string | null; notes: string | null; currency: string; pricesIncludeTax: boolean; lines: (Omit<BillLineState, "key" | "include">)[] };
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? "");
  const [branchId, setBranchId] = useState(branches[0]?.id ?? "");
  const [currency, setCurrency] = useState(initial?.currency ?? po?.currency ?? currencies[0] ?? "USD");
  const [supplierReference, setRef] = useState(initial?.supplierReference ?? "");
  const [invoiceDate, setInvoiceDate] = useState(initial?.invoiceDate ?? isoDateFromToday());
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [pricesIncludeTax, setInclusive] = useState(initial?.pricesIncludeTax ?? false);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [lines, setLines] = useState<BillLineState[]>(() => {
    if (initial) return initial.lines.map((l) => ({ ...l, key: newKey(), include: true }));
    if (po) return po.lines.filter((l) => Number(l.billableQty) > 0).map((l) => ({
      key: newKey(), include: true, purchaseOrderLineId: l.purchaseOrderLineId, label: `PO line ${l.lineNo} · ${l.sku}`, maxQty: l.billableQty,
      description: l.description, quantity: l.billableQty, unitPrice: l.unitPrice, discountPercent: "", taxRateId: "", accountId: "",
    }));
    return [blankLine()];
  });
  const update = (key: string, patch: Partial<BillLineState>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!supplierReference.trim()) return sub.fail("Enter the supplier's invoice number.");
    if (!invoiceDate || !dueDate) return sub.fail("Enter the supplier's invoice date and the due date.");
    const out: Record<string, unknown>[] = [];
    for (const [i, l] of lines.entries()) {
      if (!l.include) continue;
      const q = parseDecimalInput(l.quantity, { maxDecimals: 4, min: "positive", label: `Line ${i + 1} quantity` });
      if (!q.ok) return sub.fail(q.message);
      if (l.maxQty && q.value > Number(l.maxQty)) return sub.fail(`Line ${i + 1}: at most ${l.maxQty} is billable.`);
      const p = parseDecimalInput(l.unitPrice, { maxDecimals: 4, min: "nonnegative", label: `Line ${i + 1} unit price` });
      if (!p.ok) return sub.fail(p.message);
      const d = l.discountPercent.trim() ? parseDecimalInput(l.discountPercent, { maxDecimals: 4, min: "nonnegative", label: `Line ${i + 1} discount` }) : { ok: true as const, value: 0 };
      if (!d.ok) return sub.fail(d.message);
      if (!l.purchaseOrderLineId && !l.description.trim()) return sub.fail(`Line ${i + 1} needs a description.`);
      out.push({
        ...(l.purchaseOrderLineId ? { purchaseOrderLineId: l.purchaseOrderLineId } : { description: l.description.trim() }),
        quantity: q.value, unitPrice: p.value, ...(d.value ? { discountPercent: d.value } : {}),
        taxRateId: l.taxRateId || null, accountId: l.accountId || null, costCentreId: l.costCentreId || null,
      });
    }
    if (out.length === 0) return sub.fail("Include at least one line.");
    const header = { supplierReference: supplierReference.trim(), invoiceDate, dueDate, ...(notes.trim() ? { notes: notes.trim() } : {}) };
    if (mode === "edit") {
      const r = await sub.run(() => apiRequest(`/api/v1/payables/bills/${billId}`, { method: "PATCH", body: { ...header, notes: notes.trim() || null, lines: out } }));
      if (r?.ok) { router.push(`/payables/bills/${billId}`); router.refresh(); }
      return;
    }
    const body = { ...header, pricesIncludeTax, lines: out, ...(po ? { purchaseOrderId: po.id } : { supplierId, branchId, currency }) };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/payables/bills", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/payables/bills/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        {po ? (
          <p className="text-sm sm:col-span-3">From purchase order <strong>{po.poNumber}</strong> · {po.supplierName} · {po.currency}. Quantities are limited to what was accepted at goods receipt and not yet billed; the price is the supplier&apos;s (the PO price is pre-filled).</p>
        ) : mode === "create" ? (
          <>
            <Field id="b-supplier" label="Supplier" required>
              <Select id="b-supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</Select>
            </Field>
            <Field id="b-branch" label="Branch" required>
              <Select id="b-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select>
            </Field>
            <Field id="b-currency" label="Currency" required>
              <Select id="b-currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select>
            </Field>
          </>
        ) : null}
        <Field id="b-ref" label="Supplier's invoice number" required hint="Must be unique for this supplier.">
          <Input id="b-ref" maxLength={100} value={supplierReference} onChange={(e) => setRef(e.target.value)} />
        </Field>
        <Field id="b-date" label="Invoice date" required>
          <Input id="b-date" type="date" max={isoDateFromToday()} value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
        </Field>
        <Field id="b-due" label="Due date" required hint="From the supplier's terms; never assumed.">
          <Input id="b-due" type="date" min={invoiceDate} value={dueDate} onChange={(e) => setDueDate(e.target.value)} />
        </Field>
        {mode === "create" ? (
          <label className="flex items-center gap-2 text-sm sm:col-span-3">
            <input type="checkbox" checked={pricesIncludeTax} onChange={(e) => setInclusive(e.target.checked)} /> Prices on this bill include tax
          </label>
        ) : null}
      </Card>
      <Card>
        <Table>
          <THead><tr><TH className="w-8"><span className="sr-only">Include</span></TH><TH>Description</TH><TH className="w-28 text-right">Qty</TH><TH className="w-32 text-right">Unit price</TH><TH className="w-24 text-right">Disc. %</TH><TH className="w-36">Tax</TH><TH className="w-48">Account</TH>{costCentres.length ? <TH className="w-40">Cost centre</TH> : null}<TH className="w-10"><span className="sr-only">Remove</span></TH></tr></THead>
          <TBody>
            {lines.map((l, i) => (
              <TR key={l.key}>
                <TD><input type="checkbox" aria-label={`Include line ${i + 1}`} checked={l.include} onChange={(e) => update(l.key, { include: e.target.checked })} /></TD>
                <TD>
                  {l.purchaseOrderLineId ? <><span className="font-medium">{l.description}</span><span className="block text-xs text-muted-foreground">{l.label} · up to {l.maxQty}</span></> : (
                    <Input aria-label={`Line ${i + 1} description`} maxLength={500} value={l.description} onChange={(e) => update(l.key, { description: e.target.value })} placeholder="e.g. Freight, electricity" />
                  )}
                </TD>
                <TD><Input aria-label={`Line ${i + 1} quantity`} inputMode="decimal" className="text-right" value={l.quantity} onChange={(e) => update(l.key, { quantity: e.target.value })} /></TD>
                <TD><Input aria-label={`Line ${i + 1} unit price`} inputMode="decimal" className="text-right" value={l.unitPrice} onChange={(e) => update(l.key, { unitPrice: e.target.value })} /></TD>
                <TD><Input aria-label={`Line ${i + 1} discount`} inputMode="decimal" className="text-right" value={l.discountPercent} onChange={(e) => update(l.key, { discountPercent: e.target.value })} /></TD>
                <TD>
                  <Select aria-label={`Line ${i + 1} tax`} value={l.taxRateId} onChange={(e) => update(l.key, { taxRateId: e.target.value })}>
                    <option value="">No tax</option>
                    {taxRates.map((t) => <option key={t.id} value={t.id}>{t.code} {t.ratePercent}%</option>)}
                  </Select>
                </TD>
                <TD>
                  <Select aria-label={`Line ${i + 1} account`} value={l.accountId} onChange={(e) => update(l.key, { accountId: e.target.value })}>
                    <option value="">Purchases (default)</option>
                    {accounts.map((a) => <option key={a.id} value={a.id}>{a.label}</option>)}
                  </Select>
                </TD>
                {costCentres.length ? (
                  <TD>
                    <Select aria-label={`Line ${i + 1} cost centre`} value={l.costCentreId ?? ""} onChange={(e) => update(l.key, { costCentreId: e.target.value })}>
                      <option value="">—</option>
                      {costCentres.map((c) => <option key={c.id} value={c.id}>{c.label}</option>)}
                    </Select>
                  </TD>
                ) : null}
                <TD>{!l.purchaseOrderLineId ? <Button type="button" variant="ghost" aria-label={`Remove line ${i + 1}`} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 /></Button> : null}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
        <div className="flex items-center justify-between border-t border-border p-3 text-sm">
          <Button type="button" variant="outline" onClick={() => setLines((ls) => [...ls, blankLine()])}><Plus /> Add a charge line</Button>
          <span className="text-muted-foreground">Tax and totals are calculated exactly when saved.</span>
        </div>
      </Card>
      <Card className="p-4">
        <Field id="b-notes" label="Notes" hint="Optional.">
          <Textarea id="b-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </Card>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">{mode === "edit" ? "Save changes" : "Save draft bill"}</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Debit notes
// ---------------------------------------------------------------------------

export interface DebitableLine { supplierInvoiceLineId: string; lineNo: number; description: string; quantity: string; unitPrice: string; remainingTotal: string }

export function DebitNoteForm({ billId, billNumber, currency, lines }: { billId: string; billNumber: string; currency: string; lines: DebitableLine[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [reason, setReason] = useState("");
  const [supplierReference, setRef] = useState("");
  const [rows, setRows] = useState(lines.map((l) => ({ ...l, include: false, qty: l.quantity, price: l.unitPrice })));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (reason.trim().length < 5) return sub.fail("Give a reason of at least 5 characters.");
    const out: { supplierInvoiceLineId: string; quantity: number; unitPrice: number }[] = [];
    for (const r of rows.filter((x) => x.include)) {
      const q = parseDecimalInput(r.qty, { maxDecimals: 4, min: "positive", label: `Line ${r.lineNo} quantity` });
      if (!q.ok) return sub.fail(q.message);
      const p = parseDecimalInput(r.price, { maxDecimals: 4, min: "nonnegative", label: `Line ${r.lineNo} price` });
      if (!p.ok) return sub.fail(p.message);
      if (p.value > Number(r.unitPrice)) return sub.fail(`Line ${r.lineNo}: the price can't be higher than the bill's (${r.unitPrice}).`);
      out.push({ supplierInvoiceLineId: r.supplierInvoiceLineId, quantity: q.value, unitPrice: p.value });
    }
    if (!out.length) return sub.fail("Tick at least one line to debit.");
    const body = { supplierInvoiceId: billId, reason: reason.trim(), ...(supplierReference.trim() ? { supplierReference: supplierReference.trim() } : {}), lines: out };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/payables/debit-notes", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/payables/debit-notes/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <p className="text-sm sm:col-span-2">Against bill <strong>{billNumber}</strong> ({currency}). Each line keeps the bill line&apos;s discount and tax; the price can only go down.</p>
        <Field id="dn-reason" label="Reason" required><Input id="dn-reason" maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. 5 bags damaged, returned to supplier" /></Field>
        <Field id="dn-ref" label="Supplier's credit note number" hint="Optional."><Input id="dn-ref" maxLength={100} value={supplierReference} onChange={(e) => setRef(e.target.value)} /></Field>
      </Card>
      <Card>
        <Table>
          <THead><tr><TH className="w-8"><span className="sr-only">Include</span></TH><TH>Bill line</TH><TH className="w-28 text-right">Qty</TH><TH className="w-32 text-right">Unit price</TH><TH className="text-right">Can still be debited</TH></tr></THead>
          <TBody>
            {rows.map((r) => (
              <TR key={r.supplierInvoiceLineId}>
                <TD><input type="checkbox" aria-label={`Debit line ${r.lineNo}`} checked={r.include} onChange={(e) => setRows((xs) => xs.map((x) => x === r ? { ...x, include: e.target.checked } : x))} /></TD>
                <TD>{r.lineNo}. {r.description}<span className="block text-xs text-muted-foreground">{r.quantity} @ {r.unitPrice}</span></TD>
                <TD><Input aria-label={`Line ${r.lineNo} quantity`} inputMode="decimal" className="text-right" value={r.qty} onChange={(e) => setRows((xs) => xs.map((x) => x === r ? { ...x, qty: e.target.value } : x))} /></TD>
                <TD><Input aria-label={`Line ${r.lineNo} price`} inputMode="decimal" className="text-right" value={r.price} onChange={(e) => setRows((xs) => xs.map((x) => x === r ? { ...x, price: e.target.value } : x))} /></TD>
                <TD className="text-right">{formatMoney(r.remainingTotal, currency)}</TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </Card>
      <Notice tone="info">This reduces what you owe. Goods physically sent back to the supplier leave stock through a stock adjustment.</Notice>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save draft debit note</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------------------
// Supplier payments
// ---------------------------------------------------------------------------

export function NewSupplierPaymentForm({ suppliers, branches, currencies, defaults, bankAccounts = [] }: { suppliers: Option[]; branches: Option[]; currencies: string[]; bankAccounts?: BankAccountOption[]; defaults?: { supplierId?: string; currency?: string; amount?: string; branchId?: string } }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [supplierId, setSupplierId] = useState(defaults?.supplierId ?? suppliers[0]?.id ?? "");
  const [branchId, setBranchId] = useState(defaults?.branchId ?? branches[0]?.id ?? "");
  const [currency, setCurrency] = useState(defaults?.currency ?? currencies[0] ?? "USD");
  const [amount, setAmount] = useState(defaults?.amount ?? "");
  const [method, setMethod] = useState("bank_transfer");
  const [bankAccountId, setBankAccountId] = useState("");
  const [reference, setReference] = useState("");
  const [notes, setNotes] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const a = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    const bank = bankAccounts.find((b) => b.id === bankAccountId && b.currency === currency);
    const body = { supplierId, branchId, currency, amount: a.value, method, ...(bank ? { bankAccountId: bank.id } : {}), ...(reference.trim() ? { reference: reference.trim() } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/payables/payments", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/payables/payments/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-2xl">
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <div className="sm:col-span-2"><FormError message={sub.error} /></div>
        <Field id="sp-supplier" label="Supplier" required><Select id="sp-supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}</Select></Field>
        <Field id="sp-branch" label="Branch" required><Select id="sp-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>{branches.map((b) => <option key={b.id} value={b.id}>{b.label}</option>)}</Select></Field>
        <Field id="sp-currency" label="Currency" required><Select id="sp-currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <Field id="sp-amount" label="Amount" required><Input id="sp-amount" inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
        <Field id="sp-method" label="Paid by" required><Select id="sp-method" value={method} onChange={(e) => setMethod(e.target.value)}>{Object.entries(PAYMENT_METHOD_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
        <BankAccountField id="sp-bank" label="Paid from" accounts={bankAccounts} currency={currency} value={bankAccountId} onChange={setBankAccountId} />
        <Field id="sp-ref" label="Reference" hint="Optional — e.g. the transfer reference."><Input id="sp-ref" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /></Field>
        <div className="sm:col-span-2"><Field id="sp-notes" label="Notes" hint="Optional."><Textarea id="sp-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field></div>
        <p className="text-sm text-muted-foreground sm:col-span-2">This saves a draft. Record it once the money has actually gone out (approval may be required).</p>
        <div className="flex gap-2 sm:col-span-2">
          <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save draft payment</SubmitButton>
          <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
        </div>
      </Card>
    </form>
  );
}

export interface OpenBill { id: string; billNumber: string; supplierReference: string; dueDate: string; outstanding: string }

function AllocationRows({ bills, values, onChange, currency }: { bills: OpenBill[]; values: Record<string, string>; onChange: (id: string, v: string) => void; currency: string }) {
  if (bills.length === 0) return <p className="p-3 text-sm text-muted-foreground">No open bills from this supplier in this branch and currency. The money stays as an advance you can allocate later.</p>;
  return (
    <Table>
      <THead><tr><TH>Bill</TH><TH>Due</TH><TH className="text-right">Outstanding</TH><TH className="w-36 text-right">Allocate</TH></tr></THead>
      <TBody>
        {bills.map((b) => (
          <TR key={b.id}>
            <TD>{b.billNumber}<span className="block text-xs text-muted-foreground">{b.supplierReference}</span></TD>
            <TD>{b.dueDate}</TD>
            <TD className="text-right">{formatMoney(b.outstanding, currency)}</TD>
            <TD><Input aria-label={`Allocate to ${b.billNumber}`} inputMode="decimal" className="text-right" value={values[b.id] ?? ""} onChange={(e) => onChange(b.id, e.target.value)} /></TD>
          </TR>
        ))}
      </TBody>
    </Table>
  );
}

function parseAllocations(values: Record<string, string>, bills: OpenBill[]) {
  const out: { supplierInvoiceId: string; amount: number }[] = [];
  for (const b of bills) {
    const raw = values[b.id]?.trim();
    if (!raw) continue;
    const a = parseDecimalInput(raw, { maxDecimals: 2, min: "positive", label: `Allocation to ${b.billNumber}` });
    if (!a.ok) return { error: a.message };
    if (a.value > Number(b.outstanding)) return { error: `${b.billNumber} only has ${b.outstanding} outstanding.` };
    out.push({ supplierInvoiceId: b.id, amount: a.value });
  }
  return { out };
}

/** Records a draft payment (PAY- number) and optionally allocates it, oldest bills first by default. */
export function RecordSupplierPaymentForm({ paymentId, amount, currency, bills }: { paymentId: string; amount: string; currency: string; bills: OpenBill[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [paidOn, setPaidOn] = useState(isoDateFromToday());
  const [values, setValues] = useState<Record<string, string>>(() => {
    let left = Number(amount);
    const v: Record<string, string> = {};
    for (const b of bills) {
      if (left <= 0) break;
      const take = Math.min(left, Number(b.outstanding));
      v[b.id] = String(Math.round(take * 100) / 100);
      left -= take;
    }
    return v;
  });
  const [needsApproval, setNeedsApproval] = useState<string | null>(null);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const p = parseAllocations(values, bills);
    if (p.error) return sub.fail(p.error);
    const total = p.out!.reduce((t, a) => t + a.amount, 0);
    if (total > Number(amount) + 1e-9) return sub.fail(`The allocations add up to more than the payment (${amount}).`);
    const r = await sub.run(() => apiRequest(`/api/v1/payables/payments/${paymentId}/record`, { method: "POST", body: { paidOn, allocations: p.out } }));
    if (r && !r.ok && r.error.code === "APPROVAL_REQUIRED") {
      sub.clear();
      setNeedsApproval(r.error.message);
      return;
    }
    if (r?.ok) router.refresh();
  }

  async function requestApproval() {
    const r = await sub.run(() => apiRequest("/api/v1/approvals", { method: "POST", body: { entityType: "supplier_payment", entityId: paymentId } }));
    if (r?.ok) { setNeedsApproval(null); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <FormError message={sub.error} />
      {needsApproval ? (
        <Notice tone="warning">{needsApproval} <Button type="button" variant="outline" className="ml-2" disabled={sub.pending} onClick={requestApproval}>Request approval</Button></Notice>
      ) : null}
      <Card>
        <div className="flex flex-wrap items-end gap-4 border-b border-border p-3">
          <Field id="rp-date" label="Paid on" required><Input id="rp-date" type="date" max={isoDateFromToday()} value={paidOn} onChange={(e) => setPaidOn(e.target.value)} /></Field>
          <p className="text-sm text-muted-foreground">Allocate now, or leave it unallocated as an advance.</p>
        </div>
        <AllocationRows bills={bills} values={values} onChange={(id, v) => setValues((x) => ({ ...x, [id]: v }))} currency={currency} />
      </Card>
      <SubmitButton pending={sub.pending} pendingLabel="Recording…">Record payment</SubmitButton>
    </form>
  );
}

/** Allocates part of a recorded payment's unallocated money to one open bill. */
export function AllocateSupplierPaymentForm({ paymentId, unallocated, currency, bills }: { paymentId: string; unallocated: string; currency: string; bills: OpenBill[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [billId, setBillId] = useState(bills[0]?.id ?? "");
  const bill = bills.find((b) => b.id === billId);
  const [amount, setAmount] = useState(bill ? String(Math.min(Number(unallocated), Number(bill.outstanding))) : "");
  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!bill) return sub.fail("Choose a bill.");
    const a = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!a.ok) return sub.fail(a.message);
    const body = { supplierInvoiceId: bill.id, amount: a.value };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest(`/api/v1/payables/payments/${paymentId}/allocations`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { idem.current = new IdempotentRequest(); router.refresh(); }
  }
  if (!bills.length) return <p className="text-sm text-muted-foreground">No open bills to allocate to. {formatMoney(unallocated, currency)} stays as an advance.</p>;
  return (
    <form onSubmit={onSubmit} noValidate className="flex flex-wrap items-end gap-3">
      <FormError message={sub.error} />
      <Field id="al-bill" label="Bill"><Select id="al-bill" value={billId} onChange={(e) => setBillId(e.target.value)}>{bills.map((b) => <option key={b.id} value={b.id}>{b.billNumber} — owes {formatMoney(b.outstanding, currency)}</option>)}</Select></Field>
      <Field id="al-amount" label={`Amount (${currency})`}><Input id="al-amount" inputMode="decimal" className="text-right" value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>
      <SubmitButton pending={sub.pending} pendingLabel="Allocating…">Allocate</SubmitButton>
    </form>
  );
}
