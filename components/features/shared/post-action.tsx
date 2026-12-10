"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { Button } from "../../ui/button";
import { Field } from "../../ui/field";
import { Modal } from "../../ui/modal";
import { Notice } from "../../ui/notice";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "./form-bits";
import { useSubmission } from "./use-submission";
import { apiRequest } from "../../../lib/api-client";

/**
 * One confirmed POST (issue, post, void, cancel, release, decide...), optionally with a
 * reason/note. When the server answers 409 APPROVAL_REQUIRED, the dialog offers to send the
 * document for approval instead (POST /api/v1/approvals) -- the gate itself is enforced on the
 * server; this only makes the next step obvious.
 */
export function PostAction({
  path,
  label,
  icon,
  title,
  description,
  confirmLabel,
  variant = "primary",
  reason,
  extraBody,
  approval,
  redirectTo,
}: {
  path: string;
  label: string;
  icon?: ReactNode;
  title: string;
  description?: ReactNode;
  confirmLabel?: string;
  variant?: "primary" | "secondary" | "outline" | "destructive";
  /** Ask for text sent as `field` (reason/note); minLength 0 = optional. */
  reason?: { field: "reason" | "note"; label: string; minLength: number; hint?: string };
  extraBody?: Record<string, unknown>;
  /** The document this action belongs to, for the "request approval" fallback. */
  approval?: { entityType: "purchase_order" | "credit_note" | "stocktake" | "customer_refund" | "supplier_invoice" | "supplier_payment"; entityId: string };
  redirectTo?: string;
}) {
  const router = useRouter();
  const sub = useSubmission();
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [needsApproval, setNeedsApproval] = useState<string | null>(null);
  const [requested, setRequested] = useState(false);

  async function submit() {
    const t = text.trim();
    if (reason && t.length < reason.minLength) return sub.fail(`${reason.label} needs at least ${reason.minLength} characters.`);
    const body = { ...(extraBody ?? {}), ...(reason && t ? { [reason.field]: t } : {}) };
    const r = await sub.run(() => apiRequest(path, { method: "POST", body }), { visibleFields: reason ? [reason.field] : [] });
    if (r && !r.ok && r.error.code === "APPROVAL_REQUIRED" && approval) {
      sub.clear();
      setNeedsApproval(r.error.message);
      return;
    }
    if (r?.ok) {
      setOpen(false);
      setText("");
      if (redirectTo) router.push(redirectTo);
      router.refresh();
    }
  }

  async function requestApproval() {
    if (!approval) return;
    const r = await sub.run(() => apiRequest("/api/v1/approvals", { method: "POST", body: { ...approval, ...(text.trim() ? { note: text.trim() } : {}) } }));
    if (r?.ok) {
      setRequested(true);
      router.refresh();
    }
  }

  const close = () => {
    if (sub.pending) return;
    setOpen(false);
    setNeedsApproval(null);
    setRequested(false);
    sub.clear();
  };

  const formId = `post-${path.replace(/[^a-z0-9]/gi, "-")}`;
  return (
    <>
      <Button variant={variant} onClick={() => setOpen(true)}>{icon}{label}</Button>
      <Modal
        open={open}
        onClose={close}
        title={needsApproval ? "Approval needed" : title}
        description={needsApproval ? undefined : description}
        footer={
          needsApproval ? (
            requested ? (
              <Button onClick={close}>Done</Button>
            ) : (
              <>
                <Button variant="outline" onClick={close} disabled={sub.pending}>Close</Button>
                <SubmitButton pending={sub.pending} pendingLabel="Sending…" form={`${formId}-approval`}>Request approval</SubmitButton>
              </>
            )
          ) : (
            <>
              <Button variant="outline" onClick={close} disabled={sub.pending}>Cancel</Button>
              <SubmitButton pending={sub.pending} pendingLabel="Working…" form={formId}>{confirmLabel ?? label}</SubmitButton>
            </>
          )
        }
      >
        {needsApproval ? (
          <form id={`${formId}-approval`} onSubmit={(e) => { e.preventDefault(); void requestApproval(); }} className="space-y-3">
            <FormError message={sub.error} />
            {requested ? (
              <Notice tone="success">Sent. The people who can approve it in this branch have been notified; try again once it is approved.</Notice>
            ) : (
              <>
                <Notice tone="info">{needsApproval}</Notice>
                <p className="text-sm text-muted-foreground">Send it for approval? Someone other than you with approval rights must approve it. Changing the document afterwards needs a new approval.</p>
              </>
            )}
          </form>
        ) : (
          <form id={formId} onSubmit={(e) => { e.preventDefault(); void submit(); }} className="space-y-3">
            <FormError message={sub.error} />
            {reason ? (
              <Field id={`${formId}-text`} label={reason.label} required={reason.minLength > 0} hint={reason.hint} error={sub.fieldErrors[reason.field]}>
                <Textarea id={`${formId}-text`} rows={3} maxLength={500} value={text} onChange={(e) => setText(e.target.value)} />
              </Field>
            ) : null}
          </form>
        )}
      </Modal>
    </>
  );
}
