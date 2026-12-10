"use client";

import { Field } from "../../ui/field";
import { Select } from "../../ui/select";

export interface BankAccountOption { id: string; name: string; currency: string; kind: "bank" | "cash" }

/**
 * Which bank or cash account the money went through. Only the accounts in the payment's currency are offered;
 * "Not specified" posts to the system Cash or Bank account by method, as before bank accounts existed.
 * Renders nothing when the organization has no bank accounts set up.
 */
export function BankAccountField({ id, accounts, currency, value, onChange, label = "Bank / cash account" }: { id: string; accounts: BankAccountOption[]; currency: string; value: string; onChange: (v: string) => void; label?: string }) {
  if (!accounts.length) return null;
  const inCurrency = accounts.filter((a) => a.currency === currency);
  return (
    <Field id={id} label={label} hint={inCurrency.length ? "Optional. Decides which account the ledger posts to." : `No ${currency || "matching"} account is set up; the system account for the method is used.`}>
      <Select id={id} value={inCurrency.some((a) => a.id === value) ? value : ""} onChange={(e) => onChange(e.target.value)} disabled={!inCurrency.length}>
        <option value="">Not specified</option>
        {inCurrency.map((a) => <option key={a.id} value={a.id}>{a.name}{a.kind === "cash" ? " (cash)" : ""}</option>)}
      </Select>
    </Field>
  );
}
