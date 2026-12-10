"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Download, Paperclip, Trash2, Upload } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Input } from "../../ui/input";
import { Modal } from "../../ui/modal";
import { Textarea } from "../../ui/textarea";
import { FormError, SubmitButton } from "../shared/form-bits";
import { apiRequest, describeError, type ApiError } from "../../../lib/api-client";
import { formatDateTimeLocal } from "../../../lib/format";

interface AttachmentRow {
  id: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  description: string | null;
  createdAt: string;
  scanStatus: "not_scanned" | "clean" | "infected" | "error";
}

const SCAN_LABEL: Record<AttachmentRow["scanStatus"], string> = {
  clean: "Virus-scanned: clean",
  not_scanned: "Not virus-scanned",
  error: "Scan pending (scanner was unavailable)",
  infected: "Blocked: virus found",
};

const ACCEPT = ".pdf,.png,.jpg,.jpeg,.webp,.docx,.xlsx,.dwg,.dxf,.step,.stp,.csv,.txt";
const MAX = 10 * 1024 * 1024;
const size = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

/**
 * Files on one record. Who can see or add them is decided by the server from the record
 * (its read / update capability and branch); `canUpload` only hides controls.
 */
export function AttachmentsPanel({ entityType, entityId, canUpload }: { entityType: string; entityId: string; canUpload: boolean }) {
  const [rows, setRows] = useState<AttachmentRow[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [description, setDescription] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const [removing, setRemoving] = useState<AttachmentRow | null>(null);
  const [reason, setReason] = useState("");

  const listUrl = `/api/v1/attachments?entityType=${encodeURIComponent(entityType)}&entityId=${encodeURIComponent(entityId)}`;
  const apply = useCallback((r: Awaited<ReturnType<typeof apiRequest<AttachmentRow[]>>>) => {
    if (r.ok) {
      setRows(r.data);
      setLoadError(null);
    } else setLoadError(r.error.message);
  }, []);
  const refresh = useCallback(async () => apply(await apiRequest<AttachmentRow[]>(listUrl)), [apply, listUrl]);

  useEffect(() => {
    let cancelled = false;
    apiRequest<AttachmentRow[]>(listUrl).then((r) => {
      if (!cancelled) apply(r);
    });
    return () => {
      cancelled = true;
    };
  }, [apply, listUrl]);

  async function upload() {
    const file = fileRef.current?.files?.[0];
    if (!file) return setError("Choose a file first.");
    if (file.size > MAX) return setError("Files can be at most 10 MB.");
    setBusy(true);
    setError(null);
    try {
      const form = new FormData();
      form.set("entityType", entityType);
      form.set("entityId", entityId);
      if (description.trim()) form.set("description", description.trim());
      form.set("file", file);
      const res = await fetch("/api/v1/attachments", { method: "POST", body: form, cache: "no-store" });
      if (!res.ok) {
        const j = (await res.json().catch(() => null)) as { error?: ApiError } | null;
        setError(j?.error ? describeError(j.error, ["file", "description"]) : `Upload failed (${res.status}).`);
        return;
      }
      setDescription("");
      if (fileRef.current) fileRef.current.value = "";
      await refresh();
    } catch {
      setError("Couldn't reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    if (!removing) return;
    if (reason.trim().length < 3) return setError("Say why in at least 3 characters.");
    setBusy(true);
    const r = await apiRequest(`/api/v1/attachments/${removing.id}/remove`, { method: "POST", body: { reason: reason.trim() } });
    setBusy(false);
    if (!r.ok) return setError(r.error.message);
    setRemoving(null);
    setReason("");
    setError(null);
    await refresh();
  }

  return (
    <section aria-labelledby={`att-${entityId}`} className="mt-5" data-print-hide>
      <h2 id={`att-${entityId}`} className="mb-2 flex items-center gap-1.5 text-sm font-semibold"><Paperclip className="size-4" aria-hidden /> Files</h2>
      <Card className="p-4">
        {loadError ? <FormError message={loadError} /> : null}
        {rows === null && !loadError ? <p className="text-sm text-muted-foreground">Loading files…</p> : null}
        {rows && rows.length === 0 ? <p className="text-sm text-muted-foreground">No files yet.</p> : null}
        {rows && rows.length > 0 ? (
          <ul className="divide-y divide-border text-sm">
            {rows.map((a) => (
              <li key={a.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                <a href={`/api/v1/attachments/${a.id}/download`} className="inline-flex items-center gap-1 font-medium text-primary hover:underline">
                  <Download className="size-3.5" aria-hidden /> {a.fileName}
                </a>
                <span className="text-xs text-muted-foreground">{size(a.sizeBytes)} · {formatDateTimeLocal(a.createdAt)} · <span className={a.scanStatus === "infected" ? "text-status-danger" : undefined}>{SCAN_LABEL[a.scanStatus]}</span></span>
                {a.description ? <span className="basis-full text-xs text-muted-foreground">{a.description}</span> : null}
                {canUpload ? (
                  <Button variant="ghost" size="sm" className="ml-auto" onClick={() => { setRemoving(a); setError(null); }} aria-label={`Remove ${a.fileName}`}>
                    <Trash2 /> Remove
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : null}

        {canUpload ? (
          <form onSubmit={(e) => { e.preventDefault(); void upload(); }} className="mt-3 grid gap-3 border-t border-border pt-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
            <div className="sm:col-span-3">{!removing ? <FormError message={error} /> : null}</div>
            <Field id={`file-${entityId}`} label="File" hint="PDF, images, Word/Excel, DWG/DXF/STEP drawings, CSV or text — up to 10 MB.">
              <Input id={`file-${entityId}`} ref={fileRef} type="file" accept={ACCEPT} />
            </Field>
            <Field id={`desc-${entityId}`} label="Description" hint="Optional — e.g. “Drawing rev C” or “Material certificate”.">
              <Input id={`desc-${entityId}`} maxLength={500} value={description} onChange={(e) => setDescription(e.target.value)} />
            </Field>
            <SubmitButton pending={busy && !removing} pendingLabel="Uploading…"><Upload /> Upload</SubmitButton>
          </form>
        ) : null}
      </Card>

      <Modal
        open={removing !== null}
        onClose={() => { if (!busy) { setRemoving(null); setError(null); } }}
        title={`Remove ${removing?.fileName ?? "file"}?`}
        description="It disappears from this record but is kept on the audit trail."
        footer={<><Button variant="outline" disabled={busy} onClick={() => { setRemoving(null); setError(null); }}>Keep it</Button><SubmitButton pending={busy} pendingLabel="Removing…" form={`rm-${entityId}`}>Remove file</SubmitButton></>}
      >
        <form id={`rm-${entityId}`} onSubmit={(e) => { e.preventDefault(); void remove(); }} className="space-y-3">
          <FormError message={removing ? error : null} />
          <Field id={`rm-reason-${entityId}`} label="Reason" required>
            <Textarea id={`rm-reason-${entityId}`} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
          </Field>
        </form>
      </Modal>
    </section>
  );
}
