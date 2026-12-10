"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCheck } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { parseDecimalInput } from "../../../lib/validate";

export function MarkAllReadButton({ disabled }: { disabled: boolean }) {
  const router = useRouter();
  const sub = useSubmission();
  return (
    <Button variant="outline" disabled={disabled || sub.pending} onClick={async () => { const r = await sub.run(() => apiRequest("/api/v1/notifications/read", { method: "POST", body: { all: true } })); if (r?.ok) router.refresh(); }}>
      <CheckCheck /> Mark all read
    </Button>
  );
}

/** One policy row: on/off, and an optional threshold that applies only to documents in its currency. */
export function ApprovalPolicyForm({ entityType, label, initial, currencies }: { entityType: string; label: string; initial: { isActive: boolean; minAmount: string | null; currency: string | null }; currencies: string[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const [isActive, setActive] = useState(initial.isActive);
  const [minAmount, setMin] = useState(initial.minAmount ?? "");
  const [currency, setCurrency] = useState(initial.currency ?? currencies[0] ?? "");
  const amountless = entityType === "stocktake";

  async function save() {
    let min: number | null = null;
    if (!amountless && minAmount.trim()) {
      const p = parseDecimalInput(minAmount, { maxDecimals: 4, min: "nonnegative", label: "Threshold" });
      if (!p.ok) return sub.fail(p.message);
      min = p.value;
    }
    const body = { isActive, ...(min !== null ? { minAmount: min, currency } : { minAmount: null, currency: null }) };
    const r = await sub.run(() => apiRequest(`/api/v1/approval-policies/${entityType}`, { method: "PUT", body }));
    if (r?.ok) router.refresh();
  }

  return (
    <Card className="p-4">
      <form onSubmit={(e) => { e.preventDefault(); void save(); }} className="grid gap-3 sm:grid-cols-[1fr_auto_auto_auto] sm:items-end">
        <div className="sm:col-span-4"><FormError message={sub.error} /></div>
        <label className="flex items-center gap-2 text-sm font-medium">
          <input type="checkbox" className="size-4" checked={isActive} onChange={(e) => setActive(e.target.checked)} />
          Require approval before a {label} is {entityType === "purchase_order" ? "confirmed" : entityType === "credit_note" ? "issued" : "posted"}
        </label>
        {amountless ? (
          <p className="text-xs text-muted-foreground sm:col-span-2">Applies to every stocktake (its value isn&apos;t known before posting).</p>
        ) : (
          <>
            <Field id={`min-${entityType}`} label="Only from" hint="Blank = always">
              <Input id={`min-${entityType}`} inputMode="decimal" className="w-32 text-right" value={minAmount} disabled={!isActive} onChange={(e) => setMin(e.target.value)} />
            </Field>
            <Field id={`cur-${entityType}`} label="Currency" hint="Other currencies always need approval">
              <Select id={`cur-${entityType}`} value={currency} disabled={!isActive || !minAmount.trim()} onChange={(e) => setCurrency(e.target.value)}>
                {currencies.map((c) => <option key={c} value={c}>{c}</option>)}
              </Select>
            </Field>
          </>
        )}
        <SubmitButton pending={sub.pending} pendingLabel="Saving…">Save</SubmitButton>
      </form>
    </Card>
  );
}

/** The signed-in user's own email preference. In-app notifications always arrive. */
export function EmailPreferenceForm({ emailNotifications, email }: { emailNotifications: boolean; email: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const [on, setOn] = useState(emailNotifications);
  async function save(next: boolean) {
    setOn(next);
    const r = await sub.run(() => apiRequest("/api/v1/account/notification-preferences", { method: "PUT", body: { emailNotifications: next } }));
    if (r?.ok) router.refresh();
    else setOn(!next);
  }
  return (
    <Card className="max-w-xl p-4">
      <FormError message={sub.error} />
      <label className="flex items-center gap-2 text-sm font-medium">
        <input type="checkbox" className="size-4" checked={on} disabled={sub.pending} onChange={(e) => void save(e.target.checked)} />
        Also email my notifications to {email}
      </label>
      <p className="mt-1 text-xs text-muted-foreground">Approval requests and decisions, and changes to documents you created (confirmed, completed, issued, posted, voided). Turning this off doesn&apos;t affect the bell.</p>
    </Card>
  );
}
