"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Ban, HandCoins, Send } from "lucide-react";

import { Button } from "../../ui/button";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Modal } from "../../ui/modal";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { formatMoney } from "../../../lib/format";
import { parseDecimalInput } from "../../../lib/validate";
import { isoDateFromToday } from "../../../lib/receivables-types";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Issuing assigns the legal invoice number and makes the invoice permanent. */
export function IssueInvoiceAction({ invoiceId, total, currency }: { invoiceId: string; total: string; currency: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const [open, setOpen] = useState(false);
  const [issueDate, setIssueDate] = useState(isoDateFromToday());
  // A visible, editable suggestion -- payment terms are the user's decision, and the server never defaults them.
  const [dueDate, setDueDate] = useState(isoDateFromToday(30));

  async function issue() {
    if (!ISO.test(issueDate) || !ISO.test(dueDate)) return sub.fail("Enter both dates.");
    if (dueDate < issueDate) return sub.fail("The due date can't be before the issue date.");
    const r = await sub.run(() => apiRequest(`/api/v1/invoices/${invoiceId}/issue`, { method: "POST", body: { issueDate, dueDate } }), {
      visibleFields: ["issueDate", "dueDate"],
    });
    if (r?.ok) {
      setOpen(false);
      router.refresh();
    }
  }
  const close = () => { if (!sub.pending) { setOpen(false); sub.clear(); } };

  return (
    <>
      <Button onClick={() => setOpen(true)}><Send /> Issue invoice</Button>
      <Modal
        open={open}
        onClose={close}
        title="Issue this invoice?"
        description={<>It gets the next invoice number and can no longer be edited — only voided with a reason. Total: <strong>{formatMoney(total, currency)}</strong>.</>}
        footer={<><Button variant="outline" onClick={close} disabled={sub.pending}>Not yet</Button><SubmitButton pending={sub.pending} pendingLabel="Issuing…" form="issue-invoice">Issue invoice</SubmitButton></>}
      >
        <form id="issue-invoice" onSubmit={(e) => { e.preventDefault(); void issue(); }} className="grid gap-3 sm:grid-cols-2">
          <div className="sm:col-span-2"><FormError message={sub.error} /></div>
          <Field id="issue-date" label="Issue date" required hint="Today or earlier.">
            <Input id="issue-date" type="date" value={issueDate} max={isoDateFromToday()} onChange={(e) => setIssueDate(e.target.value)} />
          </Field>
          <Field id="due-date" label="Due date" required hint="Your payment terms with this customer.">
            <Input id="due-date" type="date" value={dueDate} min={issueDate} onChange={(e) => setDueDate(e.target.value)} />
          </Field>
        </form>
      </Modal>
    </>
  );
}

function VoidAction({ path, title, description, label }: { path: string; title: string; description: string; label: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");

  async function submit() {
    if (reason.trim().length < 5) return sub.fail("Give a reason of at least 5 characters.");
    const r = await sub.run(() => apiRequest(path, { method: "POST", body: { reason: reason.trim() } }), { visibleFields: ["reason"] });
    if (r?.ok) {
      setOpen(false);
      setReason("");
      router.refresh();
    }
  }
  const close = () => { if (!sub.pending) { setOpen(false); sub.clear(); } };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}><Ban /> {label}</Button>
      <Modal
        open={open}
        onClose={close}
        title={title}
        description={description}
        footer={<><Button variant="outline" onClick={close} disabled={sub.pending}>Keep it</Button><SubmitButton pending={sub.pending} pendingLabel="Voiding…" variant="destructive" form="void-form">{label}</SubmitButton></>}
      >
        <form id="void-form" onSubmit={(e) => { e.preventDefault(); void submit(); }} className="space-y-3">
          <FormError message={sub.error} />
          <Field id="void-reason" label="Reason" required hint="Recorded permanently in the audit log.">
            <Textarea id="void-reason" rows={2} value={reason} maxLength={500} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </form>
      </Modal>
    </>
  );
}

export function VoidInvoiceAction({ invoiceId, issued }: { invoiceId: string; issued: boolean }) {
  return (
    <VoidAction
      path={`/api/v1/invoices/${invoiceId}/void`}
      label={issued ? "Void invoice" : "Discard draft"}
      title={issued ? "Void this invoice?" : "Discard this draft?"}
      description={
        issued
          ? "The invoice keeps its number but no longer counts as owed, and its quantities can be invoiced again. This can't be undone."
          : "The draft is kept on record as void and its quantities become billable again."
      }
    />
  );
}

export function VoidPaymentAction({ paymentId }: { paymentId: string }) {
  return (
    <VoidAction
      path={`/api/v1/payments/${paymentId}/void`}
      label="Void payment"
      title="Void this payment?"
      description="Use this when money didn't actually arrive (e.g. a bounced cheque) or was recorded twice. Every invoice it paid becomes outstanding again. This can't be undone."
    />
  );
}

/** Applies part of a payment's unallocated money to one open invoice of the same customer, branch and currency. */
export function AllocatePaymentAction({
  paymentId,
  currency,
  unallocated,
  openInvoices,
}: {
  paymentId: string;
  currency: string;
  unallocated: string;
  openInvoices: { id: string; invoiceNumber: string; outstanding: string; dueDate: string }[];
}) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [open, setOpen] = useState(false);
  const [invoiceId, setInvoiceId] = useState(openInvoices[0]?.id ?? "");
  const [amount, setAmount] = useState("");
  const chosen = openInvoices.find((i) => i.id === invoiceId);

  async function submit() {
    if (!chosen) return sub.fail("Choose an invoice.");
    const parsed = parseDecimalInput(amount, { maxDecimals: 2, min: "positive", label: "Amount" });
    if (!parsed.ok) return sub.fail(parsed.message);
    if (parsed.value > Number(unallocated)) return sub.fail(`Only ${formatMoney(unallocated, currency)} is left to allocate.`);
    if (parsed.value > Number(chosen.outstanding)) return sub.fail(`${chosen.invoiceNumber} has only ${formatMoney(chosen.outstanding, currency)} outstanding.`);
    const body = { invoiceId: chosen.id, amount: parsed.value };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest(`/api/v1/payments/${paymentId}/allocations`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), {
      idempotency: idem.current,
    });
    if (r?.ok) {
      setOpen(false);
      idem.current = new IdempotentRequest();
      router.refresh();
    }
  }
  const close = () => { if (!sub.pending) { setOpen(false); sub.clear(); } };

  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={openInvoices.length === 0} title={openInvoices.length === 0 ? "This customer has no open invoices in this currency and branch" : undefined}>
        <HandCoins /> Allocate to invoice
      </Button>
      <Modal
        open={open}
        onClose={close}
        title="Allocate to an invoice"
        description={<>Left to allocate: <strong>{formatMoney(unallocated, currency)}</strong>. Only open {currency} invoices of this customer and branch are listed.</>}
        footer={<><Button variant="outline" onClick={close} disabled={sub.pending}>Cancel</Button><SubmitButton pending={sub.pending} pendingLabel="Allocating…" form="allocate-form">Allocate</SubmitButton></>}
      >
        <form id="allocate-form" onSubmit={(e) => { e.preventDefault(); void submit(); }} className="space-y-3">
          <FormError message={sub.error} />
          <Field id="alloc-invoice" label="Invoice" required>
            <Select id="alloc-invoice" value={invoiceId} onChange={(e) => setInvoiceId(e.target.value)}>
              {openInvoices.map((i) => (
                <option key={i.id} value={i.id}>{i.invoiceNumber} — {formatMoney(i.outstanding, currency)} outstanding, due {i.dueDate}</option>
              ))}
            </Select>
          </Field>
          <Field id="alloc-amount" label={`Amount (${currency})`} required>
            <Input id="alloc-amount" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={chosen ? String(Math.min(Number(chosen.outstanding), Number(unallocated))) : ""} />
          </Field>
        </form>
      </Modal>
    </>
  );
}
