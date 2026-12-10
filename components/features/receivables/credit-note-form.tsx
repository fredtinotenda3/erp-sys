"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Notice } from "../../ui/notice";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney, formatQuantity } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";

export interface CreditableLine {
  invoiceLineId: string;
  lineNo: number;
  sku: string;
  description: string;
  quantity: string;
  uom: string;
  unitPrice: string;
  discountPercent: string;
  taxCode: string | null;
  taxPercent: string;
  lineTotal: string;
  remainingCreditable: string;
  /** How much of what was dispatched for this order line can still come back into stock. */
  returnableQty: string;
}

interface Row {
  included: boolean;
  quantity: string;
  /** "" = the invoiced price (a returned/short quantity); lower = a price correction. */
  unitPrice: string;
  /** The goods physically came back: they re-enter stock when the credit note is issued. */
  returnToStock: boolean;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Drafts (or edits) a credit note against an issued invoice. Each line credits a quantity of
 * one invoice line, at the invoiced price or a lower one; the invoice line's own discount and
 * tax always apply. The amounts shown are an estimate -- the server computes and freezes them
 * and refuses anything above what is left to credit.
 */
export function CreditNoteForm({
  invoiceId,
  currency,
  lines,
  creditNoteId,
  initial,
}: {
  invoiceId: string;
  currency: string;
  /** For edit, remainingCreditable must already include this draft's own amounts. */
  lines: CreditableLine[];
  creditNoteId?: string;
  initial?: { reason: string; rows: Record<string, { quantity: string; unitPrice: string; returnToStock: boolean }> };
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(
      lines.map((l) => {
        const i = initial?.rows[l.invoiceLineId];
        return [l.invoiceLineId, { included: Boolean(i), quantity: i?.quantity ?? "", unitPrice: i && i.unitPrice !== l.unitPrice ? i.unitPrice : "", returnToStock: i?.returnToStock ?? false }];
      }),
    ),
  );
  const [reason, setReason] = useState(initial?.reason ?? "");
  const [local, setLocal] = useState<Record<string, string>>({});
  const errors = { ...sub.fieldErrors, ...local };
  const setRow = (id: string, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id]!, ...patch } }));

  const estimate = lines.reduce((t, l) => {
    const r = rows[l.invoiceLineId]!;
    const q = Number(r.quantity);
    const p = r.unitPrice.trim() ? Number(r.unitPrice) : Number(l.unitPrice);
    if (!r.included || !(q > 0) || !(p >= 0)) return t;
    const gross = round2(q * p);
    const net = gross - round2((gross * Number(l.discountPercent)) / 100);
    return t + net + round2((net * Number(l.taxPercent)) / 100);
  }, 0);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const problems: Record<string, string> = {};
    const payload: { invoiceLineId: string; quantity: number; unitPrice?: number; returnToStock?: boolean }[] = [];
    for (const l of lines) {
      const r = rows[l.invoiceLineId]!;
      if (!r.included) continue;
      const q = parseDecimalInput(r.quantity, { maxDecimals: 4, min: "positive", label: "Quantity" });
      if (!q.ok) { problems[`${l.invoiceLineId}.quantity`] = q.message; continue; }
      if (q.value > Number(l.quantity)) { problems[`${l.invoiceLineId}.quantity`] = `At most the invoiced ${formatQuantity(l.quantity, l.uom)}.`; continue; }
      let unitPrice: number | undefined;
      if (r.unitPrice.trim()) {
        const p = parseDecimalInput(r.unitPrice, { maxDecimals: 4, min: "nonnegative", label: "Unit price" });
        if (!p.ok) { problems[`${l.invoiceLineId}.unitPrice`] = p.message; continue; }
        if (p.value > Number(l.unitPrice)) { problems[`${l.invoiceLineId}.unitPrice`] = `At most the invoiced ${formatMoney(l.unitPrice, currency)}.`; continue; }
        unitPrice = p.value;
      }
      if (r.returnToStock) {
        if (unitPrice !== undefined) { problems[`${l.invoiceLineId}.unitPrice`] = "Returned goods are credited at the invoiced price."; continue; }
        if (q.value > Number(l.returnableQty)) { problems[`${l.invoiceLineId}.quantity`] = `Only ${formatQuantity(l.returnableQty, l.uom)} can come back into stock.`; continue; }
      }
      payload.push({ invoiceLineId: l.invoiceLineId, quantity: q.value, ...(unitPrice !== undefined ? { unitPrice } : {}), ...(r.returnToStock ? { returnToStock: true } : {}) });
    }
    if (reason.trim().length < 5) problems.reason = "Give a reason of at least 5 characters.";
    if (payload.length === 0 && !Object.keys(problems).some((k) => k.includes("."))) problems.form = "Include at least one line.";
    setLocal(problems);
    if (Object.keys(problems).length) return sub.fail(problems.form ?? "Fix the highlighted fields and try again.");

    if (!creditNoteId) {
      const body = { invoiceId, reason: reason.trim(), lines: payload };
      const prepared = idem.current.prepare(body);
      if (!prepared.ok) return sub.fail(prepared.reason);
      const r = await sub.run(() => apiRequest<{ id: string }>("/api/v1/credit-notes", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current, visibleFields: ["reason"] });
      if (r?.ok) { router.push(`/credit-notes/${r.data.id}`); router.refresh(); }
    } else {
      const r = await sub.run(() => apiRequest(`/api/v1/credit-notes/${creditNoteId}`, { method: "PATCH", body: { reason: reason.trim(), lines: payload } }), { visibleFields: ["reason"] });
      if (r?.ok) { router.push(`/credit-notes/${creditNoteId}`); router.refresh(); }
    }
  }

  return (
    <form onSubmit={onSubmit} noValidate className="max-w-5xl space-y-5">
      <FormError message={sub.error} />
      {local.form ? <Notice tone="danger">{local.form}</Notice> : null}
      <Card>
        <Table>
          <THead>
            <tr>
              <TH className="w-10"><span className="sr-only">Include</span></TH>
              <TH>Invoice line</TH>
              <TH className="text-right">Invoiced</TH>
              <TH className="text-right">Left to credit</TH>
              <TH className="text-right">Credit quantity</TH>
              <TH className="text-right">Credit unit price</TH>
              <TH>Back into stock</TH>
            </tr>
          </THead>
          <TBody>
            {lines.map((l) => {
              const r = rows[l.invoiceLineId]!;
              const none = Number(l.remainingCreditable) <= 0;
              return (
                <TR key={l.invoiceLineId} className={none ? "opacity-60" : undefined}>
                  <TD>
                    <input type="checkbox" className="size-4" aria-label={`Credit line ${l.lineNo}`} checked={r.included} disabled={none}
                      onChange={(e) => setRow(l.invoiceLineId, { included: e.target.checked })} />
                  </TD>
                  <TD>
                    <span className="font-medium">{l.lineNo}. {l.description}</span>
                    <span className="block text-xs text-muted-foreground">{l.sku} · {Number(l.discountPercent) > 0 ? `${l.discountPercent}% discount · ` : ""}{l.taxCode ? `${l.taxCode} ${l.taxPercent}%` : "no tax"}</span>
                  </TD>
                  <TD className="text-right">{formatQuantity(l.quantity, l.uom)} × {formatMoney(l.unitPrice, currency)}<span className="block text-xs text-muted-foreground">{formatMoney(l.lineTotal, currency)}</span></TD>
                  <TD className="text-right">{formatMoney(l.remainingCreditable, currency)}</TD>
                  <TD className="text-right">
                    <div className="ml-auto w-28">
                      <Field id={`q-${l.invoiceLineId}`} label={`Quantity (${l.uom})`} error={errors[`${l.invoiceLineId}.quantity`]} className="[&_label]:sr-only">
                        <Input id={`q-${l.invoiceLineId}`} inputMode="decimal" className="text-right" value={r.quantity} disabled={!r.included} onChange={(e) => setRow(l.invoiceLineId, { quantity: e.target.value })} />
                      </Field>
                    </div>
                  </TD>
                  <TD className="text-right">
                    <div className="ml-auto w-32">
                      <Field id={`p-${l.invoiceLineId}`} label="Unit price" error={errors[`${l.invoiceLineId}.unitPrice`]} className="[&_label]:sr-only">
                        <Input id={`p-${l.invoiceLineId}`} inputMode="decimal" className="text-right" placeholder={l.unitPrice} value={r.unitPrice} disabled={!r.included} onChange={(e) => setRow(l.invoiceLineId, { unitPrice: e.target.value })} />
                      </Field>
                      <span className="text-xs text-muted-foreground">blank = invoiced price</span>
                    </div>
                  </TD>
                  <TD>
                    <label className="flex items-center gap-1.5 text-xs">
                      <input type="checkbox" className="size-4" checked={r.returnToStock} disabled={!r.included || Number(l.returnableQty) <= 0 || r.unitPrice.trim() !== ""}
                        onChange={(e) => setRow(l.invoiceLineId, { returnToStock: e.target.checked })} />
                      {Number(l.returnableQty) > 0 ? `up to ${formatQuantity(l.returnableQty, l.uom)}` : "nothing to return"}
                    </label>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
        <p className="border-t border-border px-4 py-3 text-right text-sm">
          Estimated credit incl. tax: <strong>{formatMoney(estimate.toFixed(2), currency)}</strong>
          <span className="block text-xs text-muted-foreground">Estimate; the saved credit note is authoritative.</span>
        </p>
      </Card>
      <Card className="p-4">
        <Field id="cn-reason" label="Reason" required error={errors.reason} hint="Printed on the credit note — e.g. “3 units returned damaged” or “agreed price correction”.">
          <Textarea id="cn-reason" rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
        </Field>
      </Card>
      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">{creditNoteId ? "Save changes" : "Save draft credit note"}</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}
