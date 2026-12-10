"use client";

import { useRef, useState, type FormEvent, type KeyboardEvent } from "react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";

type Kind = "putaway" | "move" | "pick" | "unbin";
const MODES: { kind: Kind; label: string; help: string }[] = [
  { kind: "putaway", label: "Put away", help: "Scan the item, then the destination bin." },
  { kind: "move", label: "Move", help: "Scan the source bin, the item, then the destination bin." },
  { kind: "pick", label: "Pick", help: "Scan the bin you take from, then the item." },
  { kind: "unbin", label: "Correct", help: "Stock already left through another flow: take it off the bin it was in." },
];
interface Contents { location: { code: string; kind: string; isActive: boolean }; contents: { item: { sku: string; uom: string }; lot: { lotNumber: string } | null; quantity: string }[] }

/**
 * Bin workflows for a keyboard-wedge barcode scanner (or typing): each scan "types" a code and presses Enter,
 * which moves to the next field; Enter on the quantity records the movement. Locations keep their value
 * between movements so a run of picks from one bin needs only item + quantity.
 */
export function BinScanner() {
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [kind, setKind] = useState<Kind>("putaway");
  const [v, setV] = useState({ from: "", to: "", sku: "", lotNumber: "", quantity: "", reference: "" });
  const [peek, setPeek] = useState<Contents | null>(null);
  const [log, setLog] = useState<string[]>([]);
  const refs = { from: useRef<HTMLInputElement>(null), to: useRef<HTMLInputElement>(null), sku: useRef<HTMLInputElement>(null), lotNumber: useRef<HTMLInputElement>(null), quantity: useRef<HTMLInputElement>(null) };
  const order: (keyof typeof refs)[] = kind === "putaway" ? ["sku", "lotNumber", "quantity", "to"] : kind === "move" ? ["from", "sku", "lotNumber", "quantity", "to"] : ["from", "sku", "lotNumber", "quantity"];
  const needs = (f: "from" | "to") => order.includes(f);
  const set = (k: keyof typeof v, val: string) => setV((x) => ({ ...x, [k]: val }));

  async function lookup(code: string) {
    if (!code.trim()) return;
    const r = await apiRequest<Contents>(`/api/v1/wms/scan/${encodeURIComponent(code.trim())}`);
    setPeek(r.ok ? r.data : null);
    if (!r.ok) sub.fail(r.error.message);
  }

  function onKey(field: keyof typeof refs) {
    return (e: KeyboardEvent<HTMLInputElement>) => {
      if (e.key !== "Enter") return;
      if ((field === "from" || field === "to") && v[field]) void lookup(v[field]);
      const i = order.indexOf(field);
      if (i < order.length - 1) { e.preventDefault(); refs[order[i + 1]!].current?.focus(); }
    };
  }

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    const q = Number(v.quantity);
    if (!v.sku.trim()) return sub.fail("Scan the item.");
    if (!(q > 0)) return sub.fail("Enter the quantity.");
    if (needs("from") && !v.from.trim()) return sub.fail("Scan the source bin.");
    if (needs("to") && !v.to.trim()) return sub.fail("Scan the destination bin.");
    const body = {
      kind, sku: v.sku.trim(), quantity: q,
      ...(needs("from") ? { from: v.from.trim() } : {}), ...(needs("to") ? { to: v.to.trim() } : {}),
      ...(v.lotNumber.trim() ? { lotNumber: v.lotNumber.trim() } : {}), ...(v.reference.trim() ? { reference: v.reference.trim() } : {}),
    };
    const prep = idem.current.prepare(body);
    if (!prep.ok) return sub.fail(prep.reason);
    const r = await sub.run(() => apiRequest("/api/v1/wms/movements", { method: "POST", body: { ...body, clientRequestId: prep.clientRequestId } }), { idempotency: idem.current });
    if (r?.ok) {
      idem.current = new IdempotentRequest();
      const label = MODES.find((m) => m.kind === kind)!.label;
      setLog((l) => [`${label}: ${q} × ${body.sku}${body.lotNumber ? ` (lot ${body.lotNumber})` : ""} ${needs("from") ? body.from : ""}${needs("from") && needs("to") ? " → " : needs("to") ? "→ " : ""}${needs("to") ? body.to : ""}`, ...l].slice(0, 20));
      setV((x) => ({ ...x, sku: "", lotNumber: "", quantity: "" }));
      refs[order[0]!].current?.focus();
      const loc = needs("from") ? body.from : body.to;
      if (loc) void lookup(loc);
    }
  }

  const input = (k: keyof typeof refs, label: string, opts: { mono?: boolean; numeric?: boolean; hint?: string } = {}) => (
    <Field id={`scan-${k}`} label={label} hint={opts.hint}>
      <Input id={`scan-${k}`} ref={refs[k]} value={v[k]} autoComplete="off" inputMode={opts.numeric ? "decimal" : undefined} className={`h-12 text-lg ${opts.mono ? "font-mono uppercase" : ""}`}
        onChange={(e) => set(k, k === "from" || k === "to" ? e.target.value.toUpperCase() : e.target.value)} onKeyDown={onKey(k)} onBlur={() => { if ((k === "from" || k === "to") && v[k]) void lookup(v[k]); }} />
    </Field>
  );

  return (
    <div className="grid gap-4 lg:grid-cols-[1fr_22rem]">
      <Card className="p-4">
        <div className="mb-4 flex flex-wrap gap-2" role="radiogroup" aria-label="What are you doing?">
          {MODES.map((m) => <Button key={m.kind} type="button" role="radio" aria-checked={kind === m.kind} variant={kind === m.kind ? "primary" : "outline"} onClick={() => { setKind(m.kind); sub.clear(); }}>{m.label}</Button>)}
        </div>
        <p className="mb-3 text-sm text-muted-foreground">{MODES.find((m) => m.kind === kind)!.help}</p>
        <form onSubmit={onSubmit} noValidate className="space-y-3">
          <FormError message={sub.error} />
          {order.map((k) => (
            <div key={k}>{k === "from" ? input("from", "From bin", { mono: true }) : k === "to" ? input("to", "To bin", { mono: true }) : k === "sku" ? input("sku", "Item (SKU)", { mono: true }) : k === "lotNumber" ? input("lotNumber", "Lot (if lot-tracked)", { mono: true, hint: "Leave blank for stock without a lot." }) : input("quantity", "Quantity", { numeric: true })}</div>
          ))}
          <Field id="scan-ref" label="Reference (optional)"><Input id="scan-ref" value={v.reference} onChange={(e) => set("reference", e.target.value)} placeholder="Job or dispatch number" /></Field>
          <SubmitButton pending={sub.pending} pendingLabel="Recording…">Record</SubmitButton>
        </form>
      </Card>
      <div className="space-y-4">
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">Bin contents</h2>
          {!peek ? <p className="text-sm text-muted-foreground">Scan a bin to see what it holds.</p> : (
            <>
              <p className="mb-2 font-mono text-lg">{peek.location.code} <span className="font-sans text-xs text-muted-foreground">{peek.location.kind}{peek.location.isActive ? "" : " · inactive"}</span></p>
              {peek.contents.length === 0 ? <p className="text-sm text-muted-foreground">Empty.</p> : <ul className="space-y-1 text-sm">{peek.contents.map((c, i) => <li key={i} className="flex justify-between gap-2"><span className="font-mono">{c.item.sku}{c.lot ? ` · ${c.lot.lotNumber}` : ""}</span><span className="tabular-nums">{c.quantity} {c.item.uom}</span></li>)}</ul>}
            </>
          )}
        </Card>
        <Card className="p-4">
          <h2 className="mb-2 text-sm font-semibold">This session</h2>
          {log.length === 0 ? <p className="text-sm text-muted-foreground">Nothing recorded yet.</p> : <ul className="space-y-1 text-sm" aria-live="polite">{log.map((l, i) => <li key={i}>{l}</li>)}</ul>}
        </Card>
      </div>
    </div>
  );
}
