"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Download, FileCheck2, Upload } from "lucide-react";

import { Button } from "../../ui/button";
import { Card } from "../../ui/card";
import { Field } from "../../ui/field";
import { Notice } from "../../ui/notice";
import { Select } from "../../ui/select";
import { Table, TBody, TD, TH, THead, TR } from "../../ui/table";
import { FormError } from "../shared/form-bits";
import { useSubmission } from "../shared/use-submission";
import { apiRequest } from "../../../lib/api-client";
import { IdempotentRequest } from "../../../lib/idempotency";

export interface ImportKindOption { kind: string; label: string; description: string; columns: { name: string; required: boolean; help: string }[] }
interface Preview { rowCount: number; valid: boolean; errorCount: number; errors: { line: number | null; column: string | null; message: string }[]; preview: Record<string, string | number>[] }

const MAX_BYTES = 1_000_000;

/** Choose what to import, pick a CSV, check every row, then import all of it (or nothing). */
export function ImportPanel({ kinds }: { kinds: ImportKindOption[] }) {
  const router = useRouter();
  const sub = useSubmission();
  const idem = useRef(new IdempotentRequest());
  const fileRef = useRef<HTMLInputElement>(null);
  const [kind, setKind] = useState(kinds[0]?.kind ?? "");
  const [file, setFile] = useState<{ name: string; text: string } | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const current = kinds.find((k) => k.kind === kind);

  function reset() {
    setPreview(null);
    setDone(null);
    idem.current = new IdempotentRequest();
  }

  async function onFile(f: File | undefined) {
    reset();
    if (!f) return setFile(null);
    if (f.size > MAX_BYTES) { setFile(null); return sub.fail("The file is larger than 1 MB; split it into smaller files."); }
    sub.clear();
    setFile({ name: f.name, text: await f.text() });
  }

  async function check() {
    if (!file) return sub.fail("Choose a CSV file first.");
    const r = await sub.run(() => apiRequest<Preview>(`/api/v1/imports/${kind}/preview`, { method: "POST", body: { csv: file.text, fileName: file.name } }));
    if (r?.ok) setPreview(r.data);
  }

  async function commit() {
    if (!file || !preview?.valid) return;
    const body = { kind, csv: file.text };
    const prepared = idem.current.prepare(body);
    if (!prepared.ok) return sub.fail(prepared.reason);
    const r = await sub.run(() => apiRequest<{ rowCount: number }>(`/api/v1/imports/${kind}`, { method: "POST", body: { clientRequestId: prepared.clientRequestId, csv: file.text, fileName: file.name } }), { idempotency: idem.current });
    if (r?.ok) {
      setDone(`Imported ${r.data.rowCount} row${r.data.rowCount === 1 ? "" : "s"} from ${file.name}.`);
      setPreview(null);
      setFile(null);
      if (fileRef.current) fileRef.current.value = "";
      router.refresh();
    }
  }

  const headers = preview?.preview[0] ? Object.keys(preview.preview[0]) : [];
  return (
    <div className="space-y-4">
      <Card className="grid gap-4 p-4 sm:grid-cols-[16rem_1fr]">
        <Field id="imp-kind" label="What to import">
          <Select id="imp-kind" value={kind} onChange={(e) => { setKind(e.target.value); reset(); }}>
            {kinds.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
          </Select>
        </Field>
        <div className="text-sm">
          <p>{current?.description}</p>
          <a href={`/api/v1/imports/${kind}/template`} download className="mt-1 inline-flex items-center gap-1 text-primary hover:underline"><Download className="size-4" /> Download the empty template</a>
        </div>
        <div className="sm:col-span-2">
          <Table>
            <THead><tr><TH>Column</TH><TH>Required</TH><TH>What to put in it</TH></tr></THead>
            <TBody>{current?.columns.map((c) => <TR key={c.name}><TD className="font-mono">{c.name}</TD><TD>{c.required ? "Yes" : "No"}</TD><TD>{c.help}</TD></TR>)}</TBody>
          </Table>
        </div>
        <Field id="imp-file" label="CSV file" hint="UTF-8, comma or semicolon separated, first row = column names. Up to 2,000 rows / 1 MB.">
          <input ref={fileRef} id="imp-file" type="file" accept=".csv,text/csv" className="block text-sm" onChange={(e) => onFile(e.target.files?.[0])} />
        </Field>
        <div className="flex items-end gap-2">
          <Button type="button" variant="outline" disabled={!file || sub.pending} onClick={check}><FileCheck2 /> Check the file</Button>
          <Button type="button" disabled={!preview?.valid || sub.pending} onClick={commit}><Upload /> Import {preview?.valid ? `${preview.rowCount} rows` : ""}</Button>
        </div>
      </Card>
      <FormError message={sub.error} />
      {done ? <Notice tone="success">{done}</Notice> : null}
      {preview && !preview.valid ? (
        <Card>
          <p className="border-b border-border p-3 text-sm font-medium text-destructive">{preview.errorCount} problem{preview.errorCount === 1 ? "" : "s"} found — nothing will be imported until the file is fixed.</p>
          <Table>
            <THead><tr><TH className="w-20">Line</TH><TH className="w-40">Column</TH><TH>Problem</TH></tr></THead>
            <TBody>{preview.errors.map((e, i) => <TR key={i}><TD>{e.line ?? "—"}</TD><TD className="font-mono">{e.column ?? "—"}</TD><TD>{e.message}</TD></TR>)}</TBody>
          </Table>
        </Card>
      ) : null}
      {preview?.valid ? (
        <Card>
          <p className="border-b border-border p-3 text-sm">All {preview.rowCount} rows are valid. {preview.rowCount > preview.preview.length ? `The first ${preview.preview.length} are shown.` : ""}</p>
          <Table>
            <THead><tr>{headers.map((h) => <TH key={h} className="capitalize">{h}</TH>)}</tr></THead>
            <TBody>{preview.preview.map((r, i) => <TR key={i}>{headers.map((h) => <TD key={h}>{String(r[h] ?? "")}</TD>)}</TR>)}</TBody>
          </Table>
        </Card>
      ) : null}
    </div>
  );
}
