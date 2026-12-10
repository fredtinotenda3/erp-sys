"use client";

import { useRef, useState, type FormEvent, type ReactNode } from "react";
import { useRouter } from "next/navigation";

import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "./form-bits";
import { useSubmission } from "./use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";

// A small declarative form for the many one-step actions of scheduling, maintenance, quality and bins:
// the server page describes the fields (all plain data, so it can cross the server/client boundary), and this
// turns them into a labelled form, coerces the values, and sends ONE request. The service still validates
// everything; client checks here only catch the obvious before a round trip.
//
// Field types and what they send:
//   text / textarea / select / date -> the trimmed string (omitted when empty and not required)
//   number                          -> a number
//   datetime                        -> an ISO instant with offset, from the browser's local time
//   checkbox                        -> true / false
//   weekdays                        -> an array of ISO weekdays 1..7 from a comma list ("1,2,3,4,5")
export interface ApiField {
  name: string;
  label: string;
  type?: "text" | "textarea" | "number" | "date" | "datetime" | "select" | "checkbox" | "weekdays";
  required?: boolean;
  options?: { value: string; label: string }[];
  defaultValue?: string | number | boolean;
  hint?: string;
  placeholder?: string;
  step?: string;
  minLength?: number;
  className?: string;
}

export function ApiForm({
  path,
  method = "POST",
  fields = [],
  extraBody,
  submitLabel,
  pendingLabel = "Saving…",
  idempotent = false,
  confirm,
  redirectTo,
  resetOnSuccess = true,
  variant = "primary",
  inline = false,
  children,
}: {
  path: string;
  method?: "POST" | "PATCH" | "DELETE";
  fields?: ApiField[];
  extraBody?: Record<string, unknown>;
  submitLabel: ReactNode;
  pendingLabel?: string;
  /** Adds a clientRequestId kept across retries of the same values (see lib/idempotency.ts). */
  idempotent?: boolean;
  confirm?: string;
  /** Navigate here on success; "{id}" is replaced by the created record's id. */
  redirectTo?: string;
  resetOnSuccess?: boolean;
  variant?: "primary" | "destructive";
  inline?: boolean;
  children?: ReactNode;
}) {
  const router = useRouter();
  const sub = useSubmission();
  const formRef = useRef<HTMLFormElement>(null);
  const idem = useRef(new IdempotentRequest());
  const [checked, setChecked] = useState<Record<string, boolean>>(() => Object.fromEntries(fields.filter((f) => f.type === "checkbox").map((f) => [f.name, Boolean(f.defaultValue)])));

  function collect(form: HTMLFormElement): Record<string, unknown> | null {
    const out: Record<string, unknown> = { ...(extraBody ?? {}) };
    const data = new FormData(form);
    for (const f of fields) {
      if (f.type === "checkbox") { out[f.name] = checked[f.name] ?? false; continue; }
      const raw = String(data.get(f.name) ?? "").trim();
      if (!raw) {
        if (f.required) { sub.fail(`${f.label} is required.`, { [f.name]: "Required" }); return null; }
        continue;
      }
      if (f.minLength && raw.length < f.minLength) { sub.fail(`${f.label} needs at least ${f.minLength} characters.`, { [f.name]: `At least ${f.minLength} characters` }); return null; }
      if (f.type === "number") {
        const n = Number(raw);
        if (!Number.isFinite(n)) { sub.fail(`${f.label} must be a number.`, { [f.name]: "Not a number" }); return null; }
        out[f.name] = n;
      } else if (f.type === "datetime") {
        const t = new Date(raw);
        if (Number.isNaN(t.getTime())) { sub.fail(`${f.label} is not a valid date and time.`); return null; }
        out[f.name] = t.toISOString();
      } else if (f.type === "weekdays") {
        const days = raw.split(/[\s,]+/).filter(Boolean).map(Number);
        if (days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) { sub.fail(`${f.label}: use numbers 1 (Monday) to 7 (Sunday).`); return null; }
        out[f.name] = [...new Set(days)].sort();
      } else out[f.name] = raw;
    }
    return out;
  }

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const body = collect(e.currentTarget);
    if (!body) return;
    if (confirm && !window.confirm(confirm)) return;
    let payload: Record<string, unknown> = body;
    if (idempotent) {
      const prep = idem.current.prepare(body);
      if (!prep.ok) return sub.fail(prep.reason);
      payload = { ...body, clientRequestId: prep.clientRequestId };
    }
    const r = await sub.run(
      () => apiRequest<{ id?: string }>(path, { method, ...(method === "DELETE" && Object.keys(payload).length === 0 ? {} : { body: payload }) }),
      { idempotency: idempotent ? idem.current : undefined, visibleFields: fields.map((f) => f.name) },
    );
    if (r?.ok) {
      if (idempotent) idem.current = new IdempotentRequest();
      if (resetOnSuccess) formRef.current?.reset();
      if (redirectTo) router.push(redirectTo.replace("{id}", (r.data as { id?: string } | null)?.id ?? ""));
      router.refresh();
    }
  }

  return (
    <form ref={formRef} onSubmit={onSubmit} noValidate className={inline ? "flex flex-wrap items-end gap-3" : "space-y-3"}>
      {sub.error ? <div className="w-full"><FormError message={sub.error} /></div> : null}
      <div className={inline ? "contents" : "grid gap-3 sm:grid-cols-2 lg:grid-cols-3"}>
        {fields.map((f) => {
          const id = `${path.replace(/[^a-z0-9]/gi, "-")}-${f.name}`;
          const err = sub.fieldErrors[f.name];
          if (f.type === "checkbox") {
            return (
              <label key={f.name} htmlFor={id} className="flex items-center gap-2 self-end pb-2 text-sm">
                <input id={id} type="checkbox" checked={checked[f.name] ?? false} onChange={(e) => setChecked((c) => ({ ...c, [f.name]: e.target.checked }))} />
                {f.label}
              </label>
            );
          }
          return (
            <Field key={f.name} id={id} label={f.label} required={f.required} hint={f.hint} error={err} className={f.className ?? (f.type === "textarea" ? "sm:col-span-2 lg:col-span-3" : undefined)}>
              {f.type === "textarea" ? (
                <Textarea id={id} name={f.name} rows={3} defaultValue={f.defaultValue as string | undefined} placeholder={f.placeholder} />
              ) : f.type === "select" ? (
                <Select id={id} name={f.name} defaultValue={f.defaultValue as string | undefined}>
                  {!f.required ? <option value="">—</option> : null}
                  {(f.options ?? []).map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                </Select>
              ) : (
                <Input
                  id={id}
                  name={f.name}
                  type={f.type === "number" ? "text" : f.type === "datetime" ? "datetime-local" : f.type === "date" ? "date" : "text"}
                  inputMode={f.type === "number" ? "decimal" : undefined}
                  defaultValue={f.defaultValue as string | number | undefined}
                  placeholder={f.placeholder}
                />
              )}
            </Field>
          );
        })}
      </div>
      {children}
      <SubmitButton pending={sub.pending} pendingLabel={pendingLabel} variant={variant}>{submitLabel}</SubmitButton>
    </form>
  );
}
