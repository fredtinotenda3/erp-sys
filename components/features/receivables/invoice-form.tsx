"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Textarea } from "../../ui/textarea";
import { Select } from "../../ui/select";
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
  /** Percent off the line, "" = none. */
  discount: string;
  /** "" = the organization's default rate, "none" = no tax, else a tax rate id. */
  tax: string;
}

export interface TaxRateOption {
  id: string;
  code: string;
  name: string;
  ratePercent: string;
  isDefault: boolean;
  isActive: boolean;
}

/**
 * Drafts an invoice for shipped goods (create), or edits a draft's lines (edit).
 * Billable = dispatched minus what other non-void invoices already claim; the
 * server re-checks it under a lock, so this is guidance, not the authority.
 * Unit prices come from the order; a line can take a discount % and a tax rate
 * (default = the organization's default rate). The totals shown are an estimate
 * using the same order of rounding as the server (gross, discount, net, tax per
 * line); the server freezes the real figures and the tax code/% used.
 */
export function InvoiceForm({
  mode,
  salesOrderId,
  invoiceId,
  currency,
  lines,
  initial,
  taxRates,
}: {
  mode: "create" | "edit";
  salesOrderId: string;
  invoiceId?: string;
  currency: string;
  /** For edit, billableQty must already include this draft's own quantities. */
  lines: InvoiceableLine[];
  /** Active rates the user can pick; empty = the organization has no tax rates. */
  taxRates: TaxRateOption[];
  initial?: {
    quantities: Record<string, string>;
    discounts?: Record<string, string>;
    /** taxRateId per order line: null = no tax. */
    taxes?: Record<string, string | null>;
    customerReference: string | null;
    notes: string | null;
  };
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [rows, setRows] = useState<Record<string, Row>>(() =>
    Object.fromEntries(
      lines.map((l) => {
        const q = initial ? initial.quantities[l.salesOrderLineId] : Number(l.billableQty) > 0 ? l.billableQty : undefined;
        const d = initial?.discounts?.[l.salesOrderLineId];
        const t = initial?.taxes ? initial.taxes[l.salesOrderLineId] : undefined;
        return [l.salesOrderLineId, { included: q !== undefined, quantity: q ?? "", discount: d && Number(d) !== 0 ? d : "", tax: t === undefined ? "" : t === null ? "none" : t }];
      }),
    ),
  );
  const [customerReference, setCustomerReference] = useState(initial?.customerReference ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [local, setLocal] = useState<Record<string, string>>({});
  const errors = { ...sub.fieldErrors, ...local };
  const setRow = (id: string, patch: Partial<Row>) => setRows((r) => ({ ...r, [id]: { ...r[id]!, ...patch } }));

  const defaultRate = taxRates.find((t) => t.isDefault && t.isActive) ?? null;
  const rateOf = (r: Row) => (r.tax === "none" ? 0 : Number((r.tax ? taxRates.find((t) => t.id === r.tax) : defaultRate)?.ratePercent ?? 0));
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const estimate = lines.reduce(
    (t, l) => {
      const r = rows[l.salesOrderLineId]!;
      const q = Number(r.quantity);
      if (!r.included || !Number.isFinite(q) || q <= 0) return t;
      const gross = round2(q * Number(l.unitPrice));
      const net = gross - round2((gross * (Number(r.discount) || 0)) / 100);
      const tax = round2((net * rateOf(r)) / 100);
      return { net: t.net + net, tax: t.tax + tax };
    },
    { net: 0, tax: 0 },
  );

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const problems: Record<string, string> = {};
    const payloadLines: { salesOrderLineId: string; quantity: number; discountPercent?: number; taxRateId?: string | null }[] = [];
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
      let discountPercent: number | undefined;
      if (r.discount.trim()) {
        const d = parseDecimalInput(r.discount, { maxDecimals: 4, min: "nonnegative", label: "Discount" });
        if (!d.ok || d.value > 100) {
          problems[`${l.salesOrderLineId}.discount`] = d.ok ? "A discount can be at most 100%." : d.message;
          continue;
        }
        discountPercent = d.value;
      }
      payloadLines.push({
        salesOrderLineId: l.salesOrderLineId,
        quantity: parsed.value,
        ...(discountPercent ? { discountPercent } : {}),
        ...(r.tax === "none" ? { taxRateId: null } : r.tax ? { taxRateId: r.tax } : {}),
      });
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
              <TH className="text-right">Discount %</TH>
              <TH>Tax</TH>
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
                  <TD className="text-right">
                    <div className="ml-auto w-20">
                      <Field id={`d-${l.salesOrderLineId}`} label="Discount percent" error={errors[`${l.salesOrderLineId}.discount`]} className="[&_label]:sr-only">
                        <Input id={`d-${l.salesOrderLineId}`} inputMode="decimal" className="text-right" placeholder="0" value={r.discount} disabled={!r.included || nothing} onChange={(e) => setRow(l.salesOrderLineId, { discount: e.target.value })} />
                      </Field>
                    </div>
                  </TD>
                  <TD>
                    <label htmlFor={`t-${l.salesOrderLineId}`} className="sr-only">Tax rate</label>
                    <Select id={`t-${l.salesOrderLineId}`} value={r.tax} disabled={!r.included || nothing} onChange={(e) => setRow(l.salesOrderLineId, { tax: e.target.value })}>
                      <option value="">{defaultRate ? `Default (${defaultRate.code} ${defaultRate.ratePercent}%)` : "Default (no tax)"}</option>
                      <option value="none">No tax</option>
                      {taxRates.filter((t) => t.isActive).map((t) => <option key={t.id} value={t.id}>{t.code} — {t.ratePercent}%</option>)}
                    </Select>
                  </TD>
                </TR>
              );
            })}
          </TBody>
        </Table>
        <p className="border-t border-border px-4 py-3 text-right text-sm">
          Net {formatMoney(estimate.net.toFixed(2), currency)} + tax {formatMoney(estimate.tax.toFixed(2), currency)} = estimated total <strong>{formatMoney((estimate.net + estimate.tax).toFixed(2), currency)}</strong>
          <span className="block text-xs text-muted-foreground">Estimate. Amounts are rounded per line to the currency&apos;s smallest unit when saved; the saved invoice is authoritative.</span>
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
