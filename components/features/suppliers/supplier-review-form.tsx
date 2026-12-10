"use client";

import { useRef, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";

import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Select } from "../../ui/select";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";
import { isoDateFromToday } from "../../../lib/receivables-types";

const SCORES = ["", "1", "2", "3", "4", "5"];

/** Records a dated review; the latest review sets the supplier's qualification and risk. */
export function SupplierReviewForm({ supplierId }: { supplierId: string }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const [reviewDate, setDate] = useState(isoDateFromToday());
  const [qualificationStatus, setQ] = useState("approved");
  const [riskLevel, setRisk] = useState("");
  const [quality, setQuality] = useState("");
  const [delivery, setDelivery] = useState("");
  const [service, setService] = useState("");
  const [notes, setNotes] = useState("");

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    if (notes.trim().length < 5) return sub.fail("Record the reasons (at least 5 characters).");
    const body = {
      reviewDate, qualificationStatus, riskLevel: riskLevel || null, notes: notes.trim(),
      ...(quality ? { qualityScore: Number(quality) } : {}), ...(delivery ? { deliveryScore: Number(delivery) } : {}), ...(service ? { serviceScore: Number(service) } : {}),
    };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest(`/api/v1/suppliers/${supplierId}/reviews`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, ...body } }), { idempotency: idem.current });
    if (r?.ok) { setNotes(""); idem.current = new IdempotentRequest(); router.refresh(); }
  }
  return (
    <form onSubmit={onSubmit} noValidate>
      <Card className="grid gap-4 p-4 sm:grid-cols-3">
        <div className="sm:col-span-3"><FormError message={sub.error} /></div>
        <Field id="sr-date" label="Review date" required><Input id="sr-date" type="date" max={isoDateFromToday()} value={reviewDate} onChange={(e) => setDate(e.target.value)} /></Field>
        <Field id="sr-q" label="Qualification" required hint="Blocked: no new orders or standalone bills."><Select id="sr-q" value={qualificationStatus} onChange={(e) => setQ(e.target.value)}><option value="approved">Approved</option><option value="conditional">Conditional</option><option value="blocked">Blocked</option></Select></Field>
        <Field id="sr-risk" label="Risk"><Select id="sr-risk" value={riskLevel} onChange={(e) => setRisk(e.target.value)}><option value="">Not assessed</option><option value="low">Low</option><option value="medium">Medium</option><option value="high">High</option></Select></Field>
        <Field id="sr-quality" label="Quality (1–5)"><Select id="sr-quality" value={quality} onChange={(e) => setQuality(e.target.value)}>{SCORES.map((s) => <option key={s} value={s}>{s || "—"}</option>)}</Select></Field>
        <Field id="sr-delivery" label="Delivery (1–5)"><Select id="sr-delivery" value={delivery} onChange={(e) => setDelivery(e.target.value)}>{SCORES.map((s) => <option key={s} value={s}>{s || "—"}</option>)}</Select></Field>
        <Field id="sr-service" label="Service (1–5)"><Select id="sr-service" value={service} onChange={(e) => setService(e.target.value)}>{SCORES.map((s) => <option key={s} value={s}>{s || "—"}</option>)}</Select></Field>
        <div className="sm:col-span-3"><Field id="sr-notes" label="Findings and reasons" required><Textarea id="sr-notes" maxLength={2000} rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} /></Field></div>
        <div className="sm:col-span-3"><SubmitButton pending={sub.pending} pendingLabel="Recording…">Record review</SubmitButton></div>
      </Card>
    </form>
  );
}
