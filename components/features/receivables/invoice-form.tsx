"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { Notice } from "../../ui/notice";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney, formatQuantity } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import type { InvoiceableLine } from "../../../lib/receivables-types";

interface Row {
  included: boolean;
  quantity: string;
}

/**
 * Drafts an invoice for shipped goods (create), or edits a draft's lines (edit).
 * Billable = dispatched minus what other non-void invoices already claim; the
 * server re-checks it under a lock, so this is guidance, not the authority.
 * Unit prices come from the order and can't be changed here (no discounts yet).
 * The line total shown is an estimate; the server freezes it rounded to the
 * currency's minor units.
 */
export function InvoiceForm({
  mode,
  salesOrderId,
  invoiceId,
  currency,
  lines,
  initial,
}: {
  mode: "create" | "edit";
  salesOrderId: string;
  invoiceId?: string;
  currency: string;
  /** For edit, billableQty must already include this draft's own quantities. */
  lines: InvoiceableLine[];
  initial?: { quantities: Record<string, string>; customerReference: string | null; notes: string | null };
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(
      lines.map((l) => {
        const q = initial ? initial.quantities[l.salesOrderLineId] : Number(l.billableQty) > 0 ? l.billableQty : undefined;
        return [l.salesOrderLineId, { included: q !== undefined, quantity: q ?? "" }];
      }),
    ),
  );
  const [customerReference, setCustomerReference] = useState(initial?.customerReference ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [local, setLocal] = useState<Record<string, string>>({});
  const errors = { ...sub.fieldErrors, ...local };
  const setRow = (id: string, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id]!, ...patch } }));

  const estimate = lines.reduce((t, l) => {
    const r = rows[l.salesOrderLineId]!;
    const q = Number(r.quantity);
    return r.included && Number.isFinite(q) && q > 0 ? t + Math.round(q * Number(l.unitPrice) * 100) / 100 : t;
  }, 0);

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const problems: Record<string, string> = {};
    const payloadLines: { salesOrderLineId: string; quantity: number }[] = [];
    for (const l of lines) {
      const r = rows[l.salesOrderLineId]!;
      if (!r.included) continue;
      const parsed = parseDecimalInput(r.quantity, { maxDecimals: 4, min: "positive", label: "Quantity" });
      if (!parsed.ok) {
        problems[`${l.salesOrderLineId}.quantity`] = parsed.message;
        continue;
      }
      if (parsed.value > Number(l.billableQty)) {
        problems[`${l.salesOrderLineId}.quantity`] = `Only ${formatQuantity(l.billableQty, l.uom)} can be billed (shipped and not yet invoiced).`;
        continue;
      }
      payloadLines.push({ salesOrderLineId: l.salesOrderLineId, quantity: parsed.value });
    }
    if (payloadLines.length === 0 && Object.keys(problems).length === 0) problems.form = "Include at least one line.";
    setLocal(problems);
    if (Object.keys(problems).length) return sub.fail(problems.form ?? "Fix the highlighted fields and try again.");

    if (mode === "create") {
      const payload = {
        salesOrderId,
        lines: payloadLines,
        customerReference: customerReference.trim() || undefined,
        notes: notes.trim() || undefined,
      };
      const prepared = idem.current.prepare(payload);
      if (!prepared.ok) return sub.fail(prepared.reason);
      const result = await sub.run(
        () => apiRequest<{ id: string }>("/api/v1/invoices", { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...payload } }),
        { idempotency: idem.current },
      );
      if (result?.ok) {
        router.push(`/invoices/${result.data.id}`);
        router.refresh();
      }
    } else {
      const result = await sub.run(() =>
        apiRequest(`/api/v1/invoices/${invoiceId}`, {
          method: "PATCH",
          body: { lines: payloadLines, customerReference: customerReference.trim() || null, notes: notes.trim() || null },
        }),
      );
      if (result?.ok) {
        router.push(`/invoices/${invoiceId}`);
        router.refresh();
      }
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
              <TH>Product</TH>
              <TH className="text-right">Ordered</TH>
              <TH className="text-right">Shipped</TH>
              <TH className="text-right">Already invoiced</TH>
              <TH className="text-right">Bill now</TH>
              <TH className="text-right">Unit price</TH>
            </tr>
          </THead>
          <TBody>
            {lines.map((l) => {
              const r = rows[l.salesOrderLineId]!;
              const err = errors[`${l.salesOrderLineId}.quantity`];
              const nothing = Number(l.billableQty) <= 0;
              return (
                <TR key={l.salesOrderLineId} className={nothing ? "opacity-60" : undefined}>
                  <TD>
                    <input
                      type="checkbox"
                      aria-label={`Include ${l.description}`}
                      checked={r.included}
                      disabled={nothing}
                      onChange={(e) => setRow(l.salesOrderLineId, { included: e.target.checked, quantity: e.target.checked && !r.quantity ? l.billableQty : r.quantity })}
                      className="size-4 rounded border-border"
                    />
                  </TD>
                  <TD><span className="font-medium">{l.description}</span><span className="block text-xs text-muted-foreground">{l.sku}</span></TD>
                  <TD className="text-right">{formatQuantity(l.orderedQty, l.uom)}</TD>
                  <TD className="text-right">{formatQuantity(l.dispatchedQty, l.uom)}</TD>
                  <TD className="text-right">{formatQuantity(l.invoicedQty, l.uom)}</TD>
                  <TD className="text-right">
                    {nothing ? (
                      <span className="text-xs text-muted-foreground">Nothing billable</span>
                    ) : (
                      <div className="ml-auto w-32">
                        <Field id={`q-${l.salesOrderLineId}`} label={`Quantity (${l.uom})`} error={err} className="[&_label]:sr-only">
                          <Input
                            id={`q-${l.salesOrderLineId}`}
                            inputMode="decimal"
                            className="text-right"
                            value={r.quantity}
                            disabled={!r.included}
                            onChange={(e) => setRow(l.salesOrderLineId, { quantity: e.target.value })}
                            aria-invalid={err ? true : undefined}
                          />
                        </Field>
                        <span className="text-xs text-muted-foreground">of {formatQuantity(l.billableQty, l.uom)}</span>
                      </div>
                    )}
                  </TD>
                  <TD className="text-right">{formatMoney(l.unitPrice, currency)}</TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
        <p className="border-t border-border px-4 py-3 text-right text-sm">
          Estimated total (no tax or discounts): <strong>{formatMoney(estimate.toFixed(2), currency)}</strong>
          <span className="block text-xs text-muted-foreground">Each line is rounded to the currency&apos;s smallest unit when saved.</span>
        </p>
      </Card>

      <Card className="grid gap-4 p-4 sm:grid-cols-2">
        <Field id="inv-ref" label="Customer reference" hint="Optional — e.g. the customer's own purchase order number.">
          <Input id="inv-ref" value={customerReference} maxLength={100} onChange={(e) => setCustomerReference(e.target.value)} />
        </Field>
        <Field id="inv-notes" label="Notes" hint="Optional — printed on the invoice.">
          <Textarea id="inv-notes" rows={2} value={notes} maxLength={2000} onChange={(e) => setNotes(e.target.value)} />
        </Field>
      </Card>

      <div className="flex gap-2">
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">{mode === "create" ? "Save draft invoice" : "Save changes"}</SubmitButton>
        <Button type="button" variant="outline" disabled={sub.pending} onClick={() => router.back()}>Cancel</Button>
      </div>
    </form>
  );
}
