"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { parseDecimalInput } from "../../../lib/validate";

/** Full count of a warehouse, or a cycle count of chosen items. */
export function NewStocktakeForm({ warehouses, items }: { warehouses: { id: string; name: string }[]; items: { id: string; sku: string; name: string }[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [warehouseId, setWarehouseId] = useState(warehouses[0]?.id ?? "");
  const [scope, setScope] = useState<"full" | "cycle">("full");
  const [chosen, setChosen] = useState<string[]>([]);
  const [filter, setFilter] = useState("");
  const [notes, setNotes] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (!warehouseId) return sub.fail("Choose a warehouse.");
    if (scope === "cycle" && chosen.length === 0) return sub.fail("Choose at least one item to count.");
    const body = { warehouseId, ...(scope === "cycle" ? { itemIds: chosen } : {}), ...(notes.trim() ? { notes: notes.trim() } : {}) };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/stocktakes", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { router.push(`/inventory/stocktakes/${r.data.id}`); router.refresh(); }
  }
  const f = filter.trim().toLowerCase();
  const shown = items.filter((i) => !f || i.sku.toLowerCase().includes(f) || i.name.toLowerCase().includes(f)).slice(0, 200);

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-3xl space-y-4">
      <FormError message={sub.error} />
      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <Field id="st-wh" label="Warehouse" required>
          <Select id="st-wh" value={warehouseId} onChange={(e) => setWarehouseId(e.target.value)}>
            {warehouses.map((w) => <option key={w.id} value={w.id}>{w.name}</option>)}
          </Select>
        </Field>
        <Field id="st-scope" label="What to count" required>
          <Select id="st-scope" value={scope} onChange={(e) => setScope(e.target.value as "full" | "cycle")}>
            <option value="full">Full count — every item with stock in this warehouse</option>
            <option value="cycle">Cycle count — items I choose</option>
          </Select>
        </Field>
        <div className="sm:col-span-2">
          <Field id="st-notes" label="Notes" hint="Optional — e.g. “Aisle 4, quarter-end count”.">
            <Textarea id="st-notes" rows={2} maxLength={2000} value={notes} onChange={(e) => setNotes(e.target.value)} />
          </Field>
        </div>
      </Card>
      {scope === "cycle" ? (
        <Card className="p-4">
          <Field id="st-filter" label="Find items" hint={`${chosen.length} chosen`}>
            <Input id="st-filter" value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="SKU or name" />
          </Field>
          <ul className="mt-3 max-h-72 space-y-1 overflow-auto text-sm">
            {shown.map((i) => (
              <li key={i.id}>
                <label className="flex items-center gap-2">
                  <input type="checkbox" className="size-4" checked={chosen.includes(i.id)} onChange={(e) => setChosen((c) => (e.target.checked ? [...c, i.id] : c.filter((x) => x !== i.id)))} />
                  <span className="font-medium">{i.sku}</span> <span className="text-muted-foreground">{i.name}</span>
                </label>
              </li>
            ))}
          </ul>
        </Card>
      ) : null}
      <SubmitButton pending={sub.pending} pendingLabel="Creating…">Create stocktake</SubmitButton>
    </form>
  );
}

interface CountLine { itemId: string; sku: string; name: string; uom: string; countedQty: string | null; expectedQty: string | null }

/**
 * Count entry. Expected quantities are hidden from counters (blind count) unless `showExpected`;
 * a unit cost is only needed for stock found of an item with no cost basis in the warehouse,
 * and posting says so if it is missing.
 */
export function StocktakeCountForm({ stocktakeId, lines, showExpected, currencies }: { stocktakeId: string; lines: CountLine[]; showExpected: boolean; currencies: string[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [vals, setVals] = useState<Record<string, { qty: string; cost: string; currency: string }>>(() =>
    Object.fromEntries(lines.map((l) => [l.itemId, { qty: l.countedQty ?? "", cost: "", currency: currencies[0] ?? "" }])),
  );
  const [errs, setErrs] = useState<Record<string, string>>({});
  const set = (id: string, p: Partial<{ qty: string; cost: string; currency: string }>) => setVals((v) => ({ ...v, [id]: { ...v[id]!, ...p } }));

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const counts: { itemId: string; countedQty: number; unitCost?: number; currency?: string }[] = [];
    const problems: Record<string, string> = {};
    for (const l of lines) {
      const v = vals[l.itemId]!;
      if (!v.qty.trim()) continue;
      const q = parseDecimalInput(v.qty, { maxDecimals: 4, min: "nonnegative", label: "Count" });
      if (!q.ok) { problems[l.itemId] = q.message; continue; }
      let cost: number | undefined;
      if (v.cost.trim()) {
        const c = parseDecimalInput(v.cost, { maxDecimals: 4, min: "nonnegative", label: "Unit cost" });
        if (!c.ok) { problems[l.itemId] = c.message; continue; }
        cost = c.value;
      }
      counts.push({ itemId: l.itemId, countedQty: q.value, ...(cost !== undefined ? { unitCost: cost, currency: v.currency } : {}) });
    }
    setErrs(problems);
    if (Object.keys(problems).length) return sub.fail("Fix the highlighted counts.");
    if (counts.length === 0) return sub.fail("Enter at least one count.");
    const r = await sub.run(() => apiRequest(`/api/v1/stocktakes/${stocktakeId}/counts`, { method: "POST", body: { counts } }));
    if (r?.ok) router.refresh();
  }

  return (
    <form onSubmit={onSubmit} noValidate className="space-y-3">
      <FormError message={sub.error} />
      <Card>
        <Table>
          <THead><tr><TH>Item</TH>{showExpected ? <TH className="text-right">Expected</TH> : null}<TH className="text-right">Counted</TH><TH className="text-right">Unit cost <span className="font-normal text-muted-foreground">(only for new stock with no cost)</span></TH></tr></THead>
          <TBody>
            {lines.map((l) => {
              const v = vals[l.itemId]!;
              return (
                <TR key={l.itemId}>
                  <TD><span className="font-medium">{l.sku}</span><span className="block text-xs text-muted-foreground">{l.name}</span></TD>
                  {showExpected ? <TD className="text-right">{l.expectedQty ?? "—"} {l.uom}</TD> : null}
                  <TD className="text-right">
                    <div className="ml-auto w-32">
                      <Field id={`c-${l.itemId}`} label={`Counted (${l.uom})`} error={errs[l.itemId]} className="[&_label]:sr-only">
                        <Input id={`c-${l.itemId}`} inputMode="decimal" className="text-right" value={v.qty} onChange={(e) => set(l.itemId, { qty: e.target.value })} />
                      </Field>
                    </div>
                  </TD>
                  <TD className="text-right">
                    <div className="ml-auto flex w-48 gap-1">
                      <label htmlFor={`uc-${l.itemId}`} className="sr-only">Unit cost</label>
                      <Input id={`uc-${l.itemId}`} inputMode="decimal" className="text-right" value={v.cost} onChange={(e) => set(l.itemId, { cost: e.target.value })} />
                      <label htmlFor={`ucc-${l.itemId}`} className="sr-only">Currency</label>
                      <Select id={`ucc-${l.itemId}`} value={v.currency} onChange={(e) => set(l.itemId, { currency: e.target.value })} className="w-20">
                        {currencies.map((c) => <option key={c} value={c}>{c}</option>)}
                      </Select>
                    </div>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
      </Card>
      <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save counts</SubmitButton>
    </form>
  );
}
