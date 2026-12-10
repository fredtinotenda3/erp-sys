"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { Plus, ShoppingCart, Trash2 } from "lucide-react";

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
import { isoDateFromToday } from "../../../lib/receivables-types";

interface Product { id: string; sku: string; name: string; uom: string }
interface LineState { key: number; itemId: string; quantity: string; neededBy: string; estimate: string; notes: string }
export interface RequisitionFormValue { id: string; purpose: string; neededBy: string | null; lines: { itemId: string; quantity: string; neededBy: string | null; estimatedUnitPrice: string | null; notes: string | null }[] }

const blank = (key: number): LineState => ({ key, itemId: "", quantity: "", neededBy: "", estimate: "", notes: "" });

/** Create a requisition (draft) or edit a draft of your own. Estimates are optional and never become prices. */
export function RequisitionForm({ branches, products, currencies, defaultBranchId, requisition }: { branches: { id: string; name: string }[]; products: Product[]; currencies: string[]; defaultBranchId: string | null; requisition?: RequisitionFormValue }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [branchId, setBranchId] = useState(defaultBranchId ?? (branches.length === 1 ? branches[0]!.id : ""));
  const [purpose, setPurpose] = useState(requisition?.purpose ?? "");
  const [neededBy, setNeededBy] = useState(requisition?.neededBy ?? "");
  const [currency, setCurrency] = useState(currencies.includes("USD") ? "USD" : currencies[0] ?? "");
  const [lines, setLines] = useState<LineState[]>(requisition ? requisition.lines.map((l, i) => ({ key: i, itemId: l.itemId, quantity: l.quantity, neededBy: l.neededBy ?? "", estimate: l.estimatedUnitPrice ?? "", notes: l.notes ?? "" })) : [blank(0)]);
  const [nextKey, setNextKey] = useState(1000);
  const set = (key: number, patch: Partial<LineState>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));
  const byId = new Map(products.map((p) => [p.id, p]));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!requisition && !branchId) return sub.fail("Choose the branch.");
    if (purpose.trim().length < 3) return sub.fail("Say what it's for (at least 3 characters).");
    const out: Record<string, unknown>[] = [];
    for (const [i, l] of lines.entries()) {
      if (!l.itemId) return sub.fail(`Line ${i + 1}: choose an item.`);
      const q = parseDecimalInput(l.quantity, { maxDecimals: 4, min: "positive", label: `Line ${i + 1} quantity` });
      if (!q.ok) return sub.fail(q.message);
      let est: number | undefined;
      if (l.estimate.trim()) {
        const p = parseDecimalInput(l.estimate, { maxDecimals: 4, min: "nonnegative", label: `Line ${i + 1} estimated price` });
        if (!p.ok) return sub.fail(p.message);
        est = p.value;
      }
      out.push({ itemId: l.itemId, quantity: q.value, ...(l.neededBy ? { neededBy: l.neededBy } : {}), ...(est !== undefined ? { estimatedUnitPrice: est, estimatedCurrency: currency } : {}), ...(l.notes.trim() ? { notes: l.notes.trim() } : {}) });
    }
    if (requisition) {
      const r = await sub.run(() => apiRequest(`/api/v1/requisitions/${requisition.id}`, { method: "PATCH", body: { purpose: purpose.trim(), neededBy: neededBy || null, lines: out } }));
      if (r?.ok) { router.push(`/purchasing/requisitions/${requisition.id}`); router.refresh(); }
      return;
    }
    const body = { branchId, purpose: purpose.trim(), ...(neededBy ? { neededBy } : {}), lines: out };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/requisitions", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/purchasing/requisitions/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        {!requisition ? (
          <Field id="rq-branch" label="Branch" required><Select id="rq-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}><option value="">Choose…</option>{branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select></Field>
        ) : null}
        <Field id="rq-needed" label="Needed by" hint="Optional; lines can have their own date."><Input id="rq-needed" type="date" min={isoDateFromToday()} value={neededBy} onChange={(e) => setNeededBy(e.target.value)} /></Field>
        <Field id="rq-cur" label="Currency of estimates" hint="Only used for lines with an estimate."><Select id="rq-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
        <div className="sm:col-span-3"><Field id="rq-purpose" label="What is it for?" required><Input id="rq-purpose" maxLength={500} value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Resin for the January run of job 1042" /></Field></div>
      </Card>
      <Card className="space-y-3 p-4">
        {lines.map((l, i) => {
          const p = byId.get(l.itemId);
          return (
            <div key={l.key} className="grid items-end gap-2 sm:grid-cols-[2fr_1fr_1fr_1fr_2fr_auto]">
              <Field id={`rq-item-${l.key}`} label={i === 0 ? "Item" : ""}><Select id={`rq-item-${l.key}`} aria-label={`Line ${i + 1} item`} value={l.itemId} onChange={(e) => set(l.key, { itemId: e.target.value })}><option value="">Choose…</option>{products.map((x) => <option key={x.id} value={x.id}>{x.sku} · {x.name}</option>)}</Select></Field>
              <Field id={`rq-q-${l.key}`} label={i === 0 ? "Quantity" : ""}><Input id={`rq-q-${l.key}`} aria-label={`Line ${i + 1} quantity`} inputMode="decimal" className="text-right" value={l.quantity} onChange={(e) => set(l.key, { quantity: e.target.value })} placeholder={p?.uom ?? ""} /></Field>
              <Field id={`rq-d-${l.key}`} label={i === 0 ? "Needed by" : ""}><Input id={`rq-d-${l.key}`} aria-label={`Line ${i + 1} needed by`} type="date" min={isoDateFromToday()} value={l.neededBy} onChange={(e) => set(l.key, { neededBy: e.target.value })} /></Field>
              <Field id={`rq-e-${l.key}`} label={i === 0 ? `Est. price (${currency})` : ""}><Input id={`rq-e-${l.key}`} aria-label={`Line ${i + 1} estimated unit price`} inputMode="decimal" className="text-right" value={l.estimate} onChange={(e) => set(l.key, { estimate: e.target.value })} placeholder="optional" /></Field>
              <Field id={`rq-n-${l.key}`} label={i === 0 ? "Notes" : ""}><Input id={`rq-n-${l.key}`} aria-label={`Line ${i + 1} notes`} maxLength={500} value={l.notes} onChange={(e) => set(l.key, { notes: e.target.value })} /></Field>
              <Button type="button" variant="ghost" aria-label={`Remove line ${i + 1}`} disabled={lines.length === 1} onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><Trash2 /></Button>
            </div>
          );
        })}
        <Button type="button" variant="outline" onClick={() => { setLines((ls) => [...ls, blank(nextKey)]); setNextKey((k) => k + 1); }}><Plus /> Add line</Button>
      </Card>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">{requisition ? "Save draft" : "Create draft"}</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}

export interface ConvertibleLine { id: string; sku: string; name: string; uom: string; remaining: string; estimate: string | null; estimateCurrency: string | null }

/** Turns approved lines into one draft purchase order for one supplier at the prices entered here. */
export function ConvertRequisitionForm({ requisitionId, lines, suppliers, currencies }: { requisitionId: string; lines: ConvertibleLine[]; suppliers: { id: string; name: string; blocked: boolean }[]; currencies: string[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [supplierId, setSupplierId] = useState("");
  const [currency, setCurrency] = useState(lines.find((l) => l.estimateCurrency)?.estimateCurrency ?? (currencies.includes("USD") ? "USD" : currencies[0] ?? ""));
  const [rows, setRows] = useState(lines.map((l) => ({ id: l.id, include: true, quantity: l.remaining, price: "" })));
  const set = (id: string, patch: Partial<(typeof rows)[number]>) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)));
  const total = rows.filter((r) => r.include).reduce((t, r) => t + (Number(r.quantity) || 0) * (Number(r.price) || 0), 0);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!supplierId) return sub.fail("Choose the supplier.");
    const out: { requisitionLineId: string; quantity: number; unitPrice: number }[] = [];
    for (const r of rows.filter((x) => x.include)) {
      const l = lines.find((x) => x.id === r.id)!;
      const q = parseDecimalInput(r.quantity, { maxDecimals: 4, min: "positive", label: `${l.sku} quantity` });
      if (!q.ok) return sub.fail(q.message);
      const p = parseDecimalInput(r.price, { maxDecimals: 4, min: "nonnegative", label: `${l.sku} unit price` });
      if (!p.ok) return sub.fail(`${p.message} Enter the supplier's actual price.`);
      out.push({ requisitionLineId: r.id, quantity: q.value, unitPrice: p.value });
    }
    if (!out.length) return sub.fail("Include at least one line.");
    const body = { supplierId, currency, lines: out };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>(`/api/v1/requisitions/${requisitionId}/convert`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/purchasing/orders/${r.data.id}`); router.refresh(); }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <FormError message={sub.error} />
      <div className="flex flex-wrap gap-3">
        <Field id="cv-sup" label="Supplier" required><Select id="cv-sup" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}><option value="">Choose…</option>{suppliers.map((s) => <option key={s.id} value={s.id} disabled={s.blocked}>{s.name}{s.blocked ? " (blocked)" : ""}</option>)}</Select></Field>
        <Field id="cv-cur" label="Currency" required><Select id="cv-cur" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
      </div>
      <table className="w-full text-sm">
        <thead><tr className="text-left text-muted-foreground"><th className="py-1">Order</th><th>Item</th><th className="text-right">Left to order</th><th className="text-right">Quantity</th><th className="text-right">Unit price ({currency})</th><th className="text-right">Estimate</th></tr></thead>
        <tbody>{rows.map((r) => {
          const l = lines.find((x) => x.id === r.id)!;
          return (
            <tr key={r.id} className="border-t border-border">
              <td className="py-1"><input type="checkbox" aria-label={`Order ${l.sku}`} checked={r.include} onChange={(e) => set(r.id, { include: e.target.checked })} /></td>
              <td>{l.sku} · {l.name}</td>
              <td className="text-right">{l.remaining} {l.uom}</td>
              <td className="text-right"><Input aria-label={`${l.sku} quantity`} className="ml-auto w-28 text-right" inputMode="decimal" value={r.quantity} onChange={(e) => set(r.id, { quantity: e.target.value })} /></td>
              <td className="text-right"><Input aria-label={`${l.sku} unit price`} className="ml-auto w-28 text-right" inputMode="decimal" value={r.price} onChange={(e) => set(r.id, { price: e.target.value })} /></td>
              <td className="text-right text-muted-foreground">{l.estimate ? formatMoney(l.estimate, l.estimateCurrency ?? currency) : "—"}</td>
            </tr>
          );
        })}</tbody>
      </table>
      <div className="flex items-center gap-3">
        <SubmitButton pending={sub.pending} pendingLabel="Creating…"><ShoppingCart /> Create draft purchase order</SubmitButton>
        <span className="text-sm text-muted-foreground">Before tax: {formatMoney(String(Math.round(total * 100) / 100), currency)}</span>
      </div>
    </form>
  );
}
