// Attachments: documents, drawings and certificates on business records (core).
//
// Security model
//   * A file belongs to exactly one parent record and inherits its visibility: every read,
//     upload and removal first resolves the parent IN THE CALLER'S SCOPE (organization, and
//     branch for branch-owned records). Out of scope = Not Found, same as the parent itself.
//   * Each parent type names the capability to see its files (its own read capability) and
//     the one to add/remove them (its own update capability) -- no new role grants.
//   * The client's Content-Type is never trusted. The type comes from the file extension
//     (allowlist), and the bytes must carry that type's signature (magic bytes); text types
//     must be valid UTF-8 without NUL bytes. No SVG/HTML (script-capable). Max 10 MiB.
//   * Downloads are served by the route with Content-Disposition: attachment, nosniff and a
//     sandbox CSP, and a sanitized file name.
//   * Bytes and metadata never change; removal is a soft delete with a reason (DB-enforced).
//
// Storage: per file, the database (attachment_blob) or S3-compatible object storage (object-store.ts,
// ATTACHMENT_STORAGE=s3). Every upload can be virus-scanned first (virus-scanner.ts, ClamAV clamd):
// infected files are refused and never stored; with ATTACHMENT_SCAN_REQUIRED=true uploads fail
// closed when the scanner is down and only clean files are served. Downloads re-check the SHA-256.
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability, type Capability } from "../../shared/authz";
import { ConflictError, NotFoundError, ServiceUnavailableError, ValidationError } from "../../shared/errors";
import { currentObjectStore, objectKey } from "./object-store";
import { currentScanner, scanRequired } from "./virus-scanner";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";

export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export const ATTACHMENT_ENTITY_TYPES = ["invoice", "credit_note", "sales_order", "purchase_order", "production_job", "item", "customer", "supplier", "stocktake"] as const;
export type AttachmentEntityType = (typeof ATTACHMENT_ENTITY_TYPES)[number];

// ---------------------------------------------------------------------------------------------
// Storage: bytes live in the database (attachment_blob) or in S3-compatible object storage
// (object-store.ts), per row; new uploads use what the deployment configures.
// ---------------------------------------------------------------------------------------------
async function readBytes(orgId: string, row: { id: string; storageBackend: string; storageKey: string | null }) {
  if (row.storageBackend === "s3") {
    const store = await currentObjectStore();
    if (!store) throw new ServiceUnavailableError("This file is in object storage, which isn't configured on this server");
    return store.get(row.storageKey!);
  }
  const b = await prisma.attachmentBlob.findFirst({ where: { orgId, attachmentId: row.id } });
  return b ? new Uint8Array(b.data) : null;
}

// ---------------------------------------------------------------------------------------------
// File types: extension decides the type; the bytes must agree.
// ---------------------------------------------------------------------------------------------
type Kind = { contentType: string; check: (b: Uint8Array) => boolean };
const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0));
const isUtf8Text = (b: Uint8Array) => {
  if (b.includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(b);
    return true;
  } catch {
    return false;
  }
};
const ZIP = [0x50, 0x4b, 0x03, 0x04];
const KINDS: Record<string, Kind> = {
  pdf: { contentType: "application/pdf", check: (b) => startsWith(b, ascii("%PDF-")) },
  png: { contentType: "image/png", check: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  jpg: { contentType: "image/jpeg", check: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  jpeg: { contentType: "image/jpeg", check: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  webp: { contentType: "image/webp", check: (b) => startsWith(b, ascii("RIFF")) && startsWith(b, ascii("WEBP"), 8) },
  docx: { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", check: (b) => startsWith(b, ZIP) },
  xlsx: { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", check: (b) => startsWith(b, ZIP) },
  dwg: { contentType: "image/vnd.dwg", check: (b) => startsWith(b, ascii("AC10")) },
  dxf: { contentType: "image/vnd.dxf", check: isUtf8Text },
  step: { contentType: "model/step", check: (b) => isUtf8Text(b) && startsWith(b, ascii("ISO-10303-21")) },
  stp: { contentType: "model/step", check: (b) => isUtf8Text(b) && startsWith(b, ascii("ISO-10303-21")) },
  csv: { contentType: "text/csv", check: isUtf8Text },
  txt: { contentType: "text/plain", check: isUtf8Text },
};
export const ALLOWED_EXTENSIONS = Object.keys(KINDS);

/** Strips paths and control/reserved characters; keeps the extension. */
export function sanitizeFileName(raw: string) {
  const base = raw.split(/[\\/]/).pop() ?? "";
  const clean = base.replace(/[\u0000-\u001f\u007f"<>:|?*]/g, "").replace(/\s+/g, " ").trim().replace(/^\.+/, "");
  return clean.slice(-200);
}

// ---------------------------------------------------------------------------------------------
// Parents: capability pair and in-scope lookup per type.
// ---------------------------------------------------------------------------------------------
type Parent = { read: Capability; write: Capability; find: (s: AuthenticatedSession, id: string) => Promise<{ branchId: string | null } | null> };
const branchScope = (s: AuthenticatedSession) => (s.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...s.branchIds] } });
const PARENTS: Record<AttachmentEntityType, Parent> = {
  invoice: { read: "invoice:read", write: "invoice:create", find: (s, id) => prisma.invoice.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  credit_note: { read: "invoice:read", write: "credit_note:create", find: (s, id) => prisma.creditNote.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  sales_order: { read: "sales_order:read", write: "sales_order:update", find: (s, id) => prisma.salesOrder.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  purchase_order: { read: "purchase_order:read", write: "purchase_order:update", find: (s, id) => prisma.purchaseOrder.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  production_job: { read: "production_job:read", write: "production_job:update", find: (s, id) => prisma.productionJob.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  stocktake: { read: "stock:read", write: "stocktake:count", find: (s, id) => prisma.stocktake.findFirst({ where: { orgId: s.orgId, id, ...branchScope(s) }, select: { branchId: true } }) },
  item: { read: "item:read", write: "item:update", find: async (s, id) => ((await prisma.item.findFirst({ where: { orgId: s.orgId, id }, select: { id: true } })) ? { branchId: null } : null) },
  customer: { read: "customer:read", write: "customer:update", find: async (s, id) => ((await prisma.customer.findFirst({ where: { orgId: s.orgId, id }, select: { id: true } })) ? { branchId: null } : null) },
  supplier: { read: "supplier:read", write: "supplier:update", find: async (s, id) => ((await prisma.supplier.findFirst({ where: { orgId: s.orgId, id }, select: { id: true } })) ? { branchId: null } : null) },
};

async function resolveParent(session: AuthenticatedSession, entityType: string, entityId: string, need: "read" | "write") {
  if (!(ATTACHMENT_ENTITY_TYPES as readonly string[]).includes(entityType)) throw new ValidationError("Files can't be attached to that kind of record");
  const p = PARENTS[entityType as AttachmentEntityType];
  assertCapability(session.role, p[need]);
  if (!z.string().uuid().safeParse(entityId).success) throw new NotFoundError("Record");
  const parent = await p.find(session, entityId);
  if (!parent) throw new NotFoundError("Record");
  return parent;
}

const SELECT = {
  id: true, entityType: true, entityId: true, fileName: true, contentType: true, sizeBytes: true, sha256: true, description: true, uploadedById: true, createdAt: true,
  storageBackend: true, storageKey: true, scanStatus: true, scannedAt: true,
} as const;
type MetaRow = Prisma.AttachmentGetPayload<{ select: typeof SELECT }>;
// The object key and backend are internal; the scan verdict is shown on the file.
const toView = (row: MetaRow) => {
  const r: Partial<MetaRow> = { ...row };
  delete r.storageKey;
  delete r.storageBackend;
  return { ...(r as Omit<MetaRow, "storageKey" | "storageBackend">), scanStatus: row.scanStatus as "not_scanned" | "clean" | "infected" | "error" };
};
export type AttachmentView = ReturnType<typeof toView>;

export async function listAttachments(session: AuthenticatedSession, entityType: string, entityId: string) {
  await resolveParent(session, entityType, entityId, "read");
  const rows = await prisma.attachment.findMany({ where: { orgId: session.orgId, entityType, entityId, deletedAt: null }, select: SELECT, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  return rows.map(toView);
}

export async function uploadAttachment(
  session: AuthenticatedSession,
  input: { entityType: string; entityId: string; fileName: string; bytes: Uint8Array; description?: string | null },
) {
  const parent = await resolveParent(session, input.entityType, input.entityId, "write");
  const fileName = sanitizeFileName(input.fileName);
  const ext = fileName.includes(".") ? fileName.split(".").pop()!.toLowerCase() : "";
  const kind = KINDS[ext];
  if (!fileName || !kind) throw new ValidationError(`That file type isn't accepted. Allowed: ${ALLOWED_EXTENSIONS.join(", ")}`);
  if (input.bytes.byteLength === 0) throw new ValidationError("The file is empty");
  if (input.bytes.byteLength > MAX_ATTACHMENT_BYTES) throw new ValidationError("Files can be at most 10 MB");
  if (!kind.check(input.bytes)) throw new ValidationError(`The file's contents don't match a .${ext} file`);
  const description = input.description?.trim() || null;
  if (description && description.length > 500) throw new ValidationError("Description can be at most 500 characters");
  const sha256 = createHash("sha256").update(input.bytes).digest("hex");

  // 1. Scan before anything is stored. Infected: refused, never stored, and recorded.
  const scan = await scanUpload(input.bytes);
  if (scan.status === "infected") {
    await recordAudit(prisma, {
      orgId: session.orgId, branchId: parent.branchId, actorUserId: session.userId, entityType: "attachment", entityId: randomUUID(), action: "create",
      afterValue: { rejected: "infected", parent: `${input.entityType}:${input.entityId}`, fileName, sha256, signature: scan.signature, engine: scan.engine },
    });
    throw new ValidationError("The file was rejected by the virus scanner");
  }

  // 2. Object storage: the object is written first (outside the DB transaction); if the DB write
  //    then fails, the object is deleted again. Database storage: the blob is written in the transaction.
  const id = randomUUID();
  const store = await currentObjectStore();
  const key = store ? objectKey(session.orgId, id) : null;
  if (store) await store.put(key!, input.bytes, { contentType: kind.contentType, sha256 });

  const row = await prisma.$transaction(async (tx) => {
    const a = await tx.attachment.create({
      data: {
        id, orgId: session.orgId, entityType: input.entityType, entityId: input.entityId, fileName, contentType: kind.contentType, sizeBytes: input.bytes.byteLength,
        sha256, description, uploadedById: session.userId, storageBackend: store ? "s3" : "postgres", storageKey: key,
        scanStatus: scan.status, scanEngine: scan.engine, scannedAt: scan.status === "not_scanned" ? null : new Date(),
      },
      select: SELECT,
    });
    if (!store) await tx.attachmentBlob.create({ data: { attachmentId: a.id, orgId: session.orgId, data: Buffer.from(input.bytes) } });
    await recordAudit(tx, {
      orgId: session.orgId,
      branchId: parent.branchId,
      actorUserId: session.userId,
      entityType: "attachment",
      entityId: a.id,
      action: "create",
      afterValue: { parent: `${input.entityType}:${input.entityId}`, fileName, contentType: kind.contentType, sizeBytes: input.bytes.byteLength, sha256, storage: store ? "s3" : "postgres", scan: scan.status },
    });
    return a;
  }).catch(async (err) => {
    if (store) await store.delete(key!).catch(() => undefined); // best effort: don't leave an orphan object
    throw err;
  });
  return toView(row);
}

async function findLive(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.attachment.findFirst({ where: { orgId: session.orgId, id, deletedAt: null }, select: SELECT });
}

/** Metadata + bytes, after the parent visibility check. */
export async function downloadAttachment(session: AuthenticatedSession, id: string) {
  const a = await findLive(session, id);
  if (!a) throw new NotFoundError("File");
  await resolveParent(session, a.entityType, a.entityId, "read");
  if (a.scanStatus === "infected") throw new ConflictError("This file was found to contain a virus and can't be downloaded");
  if (scanRequired() && a.scanStatus !== "clean") throw new ConflictError("This file hasn't been virus-scanned yet; try again shortly");
  const bytes = await readBytes(session.orgId, a);
  if (!bytes) throw new NotFoundError("File");
  // Integrity: what comes back must be what was uploaded.
  if (createHash("sha256").update(bytes).digest("hex") !== a.sha256) throw new ConflictError("The stored file doesn't match its checksum; it was not served");
  return { meta: toView(a), bytes };
}

export async function removeAttachment(session: AuthenticatedSession, id: string, input: unknown) {
  const parsed = z.object({ reason: z.string().trim().min(3, "Say why in at least 3 characters").max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("A reason is required to remove a file", parsed.error.issues);
  const a = await findLive(session, id);
  if (!a) throw new NotFoundError("File");
  const parent = await resolveParent(session, a.entityType, a.entityId, "write");
  await prisma.$transaction(async (tx) => {
    const res = await tx.attachment.updateMany({ where: { id: a.id, deletedAt: null }, data: { deletedAt: new Date(), deletedById: session.userId, deleteReason: parsed.data.reason } });
    if (res.count !== 1) return;
    await recordAudit(tx, { orgId: session.orgId, branchId: parent.branchId, actorUserId: session.userId, entityType: "attachment", entityId: a.id, action: "delete", beforeValue: { fileName: a.fileName }, reason: parsed.data.reason });
  });
  return { removed: true };
}

/** RFC 6266 / 5987 Content-Disposition for a stored (already sanitized) name. */
export function contentDisposition(fileName: string) {
  const fallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

// ---------------------------------------------------------------------------------------------
// Scanning
// ---------------------------------------------------------------------------------------------
type ScanOutcome =
  | { status: "clean"; engine: string }
  | { status: "infected"; engine: string; signature: string }
  | { status: "not_scanned"; engine: null }
  | { status: "error"; engine: string };

async function scanUpload(bytes: Uint8Array): Promise<ScanOutcome> {
  const scanner = currentScanner();
  if (!scanner) {
    if (scanRequired()) throw new ServiceUnavailableError("Uploads are paused: virus scanning is required but no scanner is configured");
    return { status: "not_scanned", engine: null };
  }
  try {
    const v = await scanner.scan(bytes);
    return v.verdict === "clean" ? { status: "clean", engine: v.engine } : { status: "infected", engine: v.engine, signature: v.signature };
  } catch {
    // Fail closed when required; otherwise keep the file, marked for a later rescan.
    if (scanRequired()) throw new ServiceUnavailableError("The virus scanner is unavailable; try the upload again shortly");
    return { status: "error", engine: scanner.engine };
  }
}

/**
 * Background jobs (internal endpoints / scripts, not user actions): scan files stored while the
 * scanner was down or absent; and move database-stored files into object storage.
 */
export async function rescanAttachments(opts: { limit?: number; /** Narrow to one organization (tests, targeted runs). */ orgId?: string } = {}) {
  const scanner = currentScanner();
  if (!scanner) return { configured: false as const, scanned: 0, clean: 0, infected: 0, errors: 0 };
  const rows = await prisma.attachment.findMany({
    where: { scanStatus: { in: ["not_scanned", "error"] }, ...(opts.orgId ? { orgId: opts.orgId } : {}) },
    select: { id: true, orgId: true, storageBackend: true, storageKey: true, sha256: true },
    orderBy: { createdAt: "asc" },
    take: Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 500),
  });
  let clean = 0;
  let infected = 0;
  let errors = 0;
  for (const r of rows) {
    const bytes = await readBytes(r.orgId, r).catch(() => null);
    if (!bytes) {
      errors += 1;
      continue;
    }
    try {
      const v = await scanner.scan(bytes);
      await prisma.attachment.updateMany({
        where: { id: r.id, scanStatus: { in: ["not_scanned", "error"] } },
        data: { scanStatus: v.verdict, scanEngine: v.engine, scanSignature: v.verdict === "infected" ? v.signature : null, scannedAt: new Date() },
      });
      if (v.verdict === "clean") clean += 1;
      else {
        infected += 1;
        await recordAudit(prisma, { orgId: r.orgId, actorUserId: null, entityType: "attachment", entityId: r.id, action: "update", afterValue: { scan: "infected", signature: v.signature, engine: v.engine } });
      }
    } catch {
      await prisma.attachment.updateMany({ where: { id: r.id, scanStatus: "not_scanned" }, data: { scanStatus: "error", scanEngine: scanner.engine, scannedAt: new Date() } });
      errors += 1;
    }
  }
  return { configured: true as const, scanned: rows.length, clean, infected, errors };
}

export async function moveAttachmentsToObjectStorage(opts: { limit?: number; /** Narrow to one organization (tests, targeted runs). */ orgId?: string } = {}) {
  const store = await currentObjectStore();
  if (!store) return { configured: false as const, moved: 0, failed: 0 };
  const rows = await prisma.attachment.findMany({
    where: { storageBackend: "postgres", ...(opts.orgId ? { orgId: opts.orgId } : {}) },
    select: { id: true, orgId: true, sha256: true, contentType: true },
    orderBy: { createdAt: "asc" },
    take: Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 500),
  });
  let moved = 0;
  let failed = 0;
  for (const r of rows) {
    try {
      const blob = await prisma.attachmentBlob.findFirst({ where: { attachmentId: r.id } });
      if (!blob) throw new Error("missing blob");
      const key = objectKey(r.orgId, r.id);
      await store.put(key, new Uint8Array(blob.data), { contentType: r.contentType, sha256: r.sha256 });
      // Verify the copy before the original is deleted.
      const back = await store.get(key);
      if (!back || createHash("sha256").update(back).digest("hex") !== r.sha256) throw new Error("copy verification failed");
      await prisma.$transaction(async (tx) => {
        const res = await tx.attachment.updateMany({ where: { id: r.id, storageBackend: "postgres" }, data: { storageBackend: "s3", storageKey: key } });
        if (res.count !== 1) return;
        await tx.attachmentBlob.delete({ where: { attachmentId: r.id } });
      });
      moved += 1;
    } catch {
      failed += 1;
    }
  }
  return { configured: true as const, target: store.describe, moved, failed };
}
