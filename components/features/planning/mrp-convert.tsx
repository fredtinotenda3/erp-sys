"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { parseDecimalInput } from "../../../lib/validate";

export interface Suggestion {
  itemId: string;
  sku: string;
  name: string;
  uom: string;
  suggestedQty: string;
  firstNeedDate: string | null;
  /** Item's recorded standard cost, offered as a starting price only when its currency matches. */
  standardCost: { amount: string; currency: string } | null;
}

/**
 * Turns MRP suggestions into DRAFTS: one purchase order (one supplier, one currency) from the
 * chosen "buy" lines, or one planned job per "make" line. Quantities and prices are the planner's
 * to confirm; the server re-validates everything and records each conversion once per request.
 */
export function MrpConvertPanel({
  buy, make, branches, defaultBranchId, suppliers, currencies, canBuy, canMake,
}: {
  buy: Suggestion[];
  make: Suggestion[];
  branches: { id: string; name: string }[];
  defaultBranchId: string | null;
  suppliers: { id: string; name: string }[];
  currencies: string[];
  canBuy: boolean;
  canMake: boolean;
}) {
  const router = useRouter();
  const sub = useSubmission();
  const poIdem = useRef(new IdempotentRequest());
  const jobIdem = useRef<Record<string, IdempotentRequest>>({});
  const [branchId, setBranchId] = useState(defaultBranchId ?? branches[0]?.id ?? "");
  const [supplierId, setSupplierId] = useState(suppliers[0]?.id ?? "");
  const [currency, setCurrency] = useState(currencies[0] ?? "");
  const [picked, setPicked] = useState<Record<string, { on: boolean; qty: string; price: string }>>(() =>
    Object.fromEntries(buy.map((b) => [b.itemId, { on: false, qty: b.suggestedQty, price: "" }])),
  );
  const [jobQty, setJobQty] = useState<Record<string, string>>(() => Object.fromEntries(make.map((m) => [m.itemId, m.suggestedQty])));
  const [created, setCreated] = useState<{ label: string; href: string }[]>([]);
  const set = (id: string, p: Partial<{ on: boolean; qty: string; price: string }>) => setPicked((x) => ({ ...x, [id]: { ...x[id]!, ...p } }));

  async function createPo() {
    const lines: { itemId: string; quantity: number; unitPrice: number }[] = [];
    for (const b of buy) {
      const p = picked[b.itemId]!;
      if (!p.on) continue;
      const q = parseDecimalInput(p.qty, { maxDecimals: 4, min: "positive", label: `${b.sku} quantity` });
      if (!q.ok) return sub.fail(q.message);
      const pr = parseDecimalInput(p.price, { maxDecimals: 4, min: "nonnegative", label: `${b.sku} unit price` });
      if (!pr.ok) return sub.fail(`${b.sku}: enter the unit price you expect to pay`);
      lines.push({ itemId: b.itemId, quantity: q.value, unitPrice: pr.value });
    }
    if (!lines.length) return sub.fail("Tick at least one item to buy.");
    if (!supplierId) return sub.fail("Choose a supplier.");
    const body = { branchId, supplierId, currency, lines };
    const prepared = poIdem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string; poNumber: string }>("/api/v1/mrp/convert/purchase-order", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: poIdem.current });
    if (r?.ok) {
      setCreated((c) => [...c, { label: `Draft ${r.data.poNumber}`, href: `/purchasing/orders/${r.data.id}` }]);
      poIdem.current = new IdempotentRequest();
      router.refresh();
    }
  }

  async function createJob(m: Suggestion) {
    const q = parseDecimalInput(jobQty[m.itemId] ?? "", { maxDecimals: 4, min: "positive", label: `${m.sku} quantity` });
    if (!q.ok) return sub.fail(q.message);
    const idem = (jobIdem.current[m.itemId] ??= new IdempotentRequest());
    const body = { branchId, productItemId: m.itemId, plannedQty: q.value };
    const prepared = idem.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string; jobNumber: string }>("/api/v1/mrp/convert/production-job", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem });
    if (r?.ok) {
      setCreated((c) => [...c, { label: `Planned job ${r.data.jobNumber}`, href: `/production/jobs/${r.data.id}` }]);
      jobIdem.current[m.itemId] = new IdempotentRequest();
      router.refresh();
    }
  }

  if ((!canBuy || buy.length === 0) && (!canMake || make.length === 0)) return null;
  return (
    <Card className="mb-5 space-y-4 p-4" data-print-hide>
      <div className="flex flex-wrap items-end gap-3">
        <h2 className="mr-auto text-sm font-semibold">Turn suggestions into drafts</h2>
        <Field id="mc-branch" label="Create in branch">
          <Select id="mc-branch" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
          </Select>
        </Field>
      </div>
      <FormError message={sub.error} />
      {created.length ? (
        <p className="text-sm">Created: {created.map((c, i) => <span key={c.href}>{i ? ", " : ""}<Link href={c.href} className="text-primary hover:underline">{c.label}</Link></span>)}</p>
      ) : null}

      {canBuy && buy.length ? (
        <section aria-labelledby="mc-buy">
          <h3 id="mc-buy" className="mb-2 text-sm font-medium">Buy — one draft purchase order</h3>
          <Table>
            <THead><tr><TH className="w-8"><span className="sr-only">Include</span></TH><TH>Item</TH><TH>Needed by</TH><TH className="text-right">Quantity</TH><TH className="text-right">Unit price ({currency})</TH></tr></THead>
            <TBody>
              {buy.map((b) => {
                const p = picked[b.itemId]!;
                return (
                  <TR key={b.itemId}>
                    <TD><input type="checkbox" className="size-4" aria-label={`Buy ${b.sku}`} checked={p.on} onChange={(e) => set(b.itemId, { on: e.target.checked, price: p.price || (b.standardCost && b.standardCost.currency === currency ? b.standardCost.amount : "") })} /></TD>
                    <TD><span className="font-medium">{b.sku}</span><span className="block text-xs text-muted-foreground">{b.name}</span></TD>
                    <TD>{b.firstNeedDate ?? "—"}</TD>
                    <TD className="text-right"><label className="sr-only" htmlFor={`mq-${b.itemId}`}>Quantity</label><Input id={`mq-${b.itemId}`} inputMode="decimal" className="ml-auto w-28 text-right" value={p.qty} disabled={!p.on} onChange={(e) => set(b.itemId, { qty: e.target.value })} /></TD>
                    <TD className="text-right"><label className="sr-only" htmlFor={`mp-${b.itemId}`}>Unit price</label><Input id={`mp-${b.itemId}`} inputMode="decimal" className="ml-auto w-28 text-right" value={p.price} disabled={!p.on} onChange={(e) => set(b.itemId, { price: e.target.value })} /></TD>
                  </TR>
                );
              })}
            </TBody>
          </Table>
          <div className="mt-3 flex flex-wrap items-end gap-3">
            <Field id="mc-supplier" label="Supplier"><Select id="mc-supplier" value={supplierId} onChange={(e) => setSupplierId(e.target.value)}>{suppliers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}</Select></Field>
            <Field id="mc-currency" label="Currency"><Select id="mc-currency" value={currency} onChange={(e) => setCurrency(e.target.value)}>{currencies.map((c) => <option key={c} value={c}>{c}</option>)}</Select></Field>
            <Button onClick={() => void createPo()} disabled={sub.pending || suppliers.length === 0}>Create draft purchase order</Button>
          </div>
        </section>
      ) : null}

      {canMake && make.length ? (
        <section aria-labelledby="mc-make">
          <h3 id="mc-make" className="mb-2 text-sm font-medium">Make — planned jobs</h3>
          <Table>
            <THead><tr><TH>Item</TH><TH>Needed by</TH><TH className="text-right">Quantity</TH><TH><span className="sr-only">Actions</span></TH></tr></THead>
            <TBody>
              {make.map((m) => (
                <TR key={m.itemId}>
                  <TD><span className="font-medium">{m.sku}</span><span className="block text-xs text-muted-foreground">{m.name}</span></TD>
                  <TD>{m.firstNeedDate ?? "—"}</TD>
                  <TD className="text-right"><label className="sr-only" htmlFor={`jq-${m.itemId}`}>Quantity</label><Input id={`jq-${m.itemId}`} inputMode="decimal" className="ml-auto w-28 text-right" value={jobQty[m.itemId] ?? ""} onChange={(e) => setJobQty((x) => ({ ...x, [m.itemId]: e.target.value }))} /></TD>
                  <TD className="text-right"><Button size="sm" variant="outline" disabled={sub.pending} onClick={() => void createJob(m)}>Create planned job</Button></TD>
                </TR>
              ))}
            </TBody>
          </Table>
          <p className="mt-1 text-xs text-muted-foreground">Start and finish dates default to the suggestion&apos;s release and need dates.</p>
        </section>
      ) : null}
    </Card>
  );
}
