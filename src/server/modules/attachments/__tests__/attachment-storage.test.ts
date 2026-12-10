// Attachments in object storage, virus scanning, and the background jobs.
// Real PostgreSQL as the runtime role; a real clamd-protocol server in-process; real S3 when
// S3_TEST_ENDPOINT is set (MinIO / moto / AWS), otherwise the S3 code path runs on an in-memory store.
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { createItem } from "../../catalog/item-service";
import { downloadAttachment, moveAttachmentsToObjectStorage, rescanAttachments, uploadAttachment } from "../attachment-service";
import { memoryObjectStore, s3ObjectStoreFromEnv, setObjectStore } from "../object-store";
import { clamdScanner, setVirusScanner } from "../virus-scanner";
import { prisma } from "../../../shared/db";
import { ConflictError, ServiceUnavailableError } from "../../../shared/errors";

const EICAR = "X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*";
const txt = (s: string) => new TextEncoder().encode(s);

afterEach(() => {
  setObjectStore(null);
  setVirusScanner(null);
  delete process.env.ATTACHMENT_SCAN_REQUIRED;
});

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const item: any = await createItem(owner, { sku: `AS-${label}-${Date.now().toString(36)}`, itemType: "raw_material", name: "Resin", uom: "kg" });
  const up = (name: string, bytes: Uint8Array) => uploadAttachment(owner, { entityType: "item", entityId: item.id, fileName: name, bytes });
  return { org, owner, item, up };
}

/** A minimal clamd: parses INSTREAM chunks, reports EICAR as found. */
async function fakeClamd() {
  const server = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let started = false;
    const body: Buffer[] = [];
    sock.on("data", (d) => {
      buf = Buffer.concat([buf, d]);
      if (!started) {
        const z = buf.indexOf(0);
        if (z < 0) return;
        if (buf.subarray(0, z).toString() !== "zINSTREAM") return sock.end("UNKNOWN COMMAND\0");
        started = true;
        buf = buf.subarray(z + 1);
      }
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (n === 0) {
          const all = Buffer.concat(body).toString("latin1");
          return sock.end(all.includes("EICAR-STANDARD-ANTIVIRUS-TEST-FILE") ? "stream: Eicar-Test-Signature FOUND\0" : "stream: OK\0");
        }
        if (buf.length < 4 + n) return;
        body.push(buf.subarray(4, 4 + n));
        buf = buf.subarray(4 + n);
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { port: (server.address() as net.AddressInfo).port, close: () => new Promise((r) => server.close(r)) };
}

describe("attachments in object storage", () => {
  it("stores new uploads as objects, verifies them on download, and moves old database files across", async () => {
    const t = await setup("as-s3");
    const old = await t.up("old.txt", txt("stored in the database"));
    expect(await prisma.attachmentBlob.count({ where: { attachmentId: old.id } })).toBe(1);
    // The database refuses to drop a blob whose file still lives there.
    await expect(prisma.attachmentBlob.delete({ where: { attachmentId: old.id } })).rejects.toThrow(/only be deleted after/);

    const store = memoryObjectStore();
    setObjectStore(store);
    const a = await t.up("drawing.txt", txt("rev C"));
    const row = await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } });
    expect(row).toMatchObject({ storageBackend: "s3", storageKey: `attachments/${t.org.organizationId}/${a.id}` });
    expect(await prisma.attachmentBlob.count({ where: { attachmentId: a.id } })).toBe(0);
    expect(Buffer.from((await downloadAttachment(t.owner, a.id)).bytes).toString()).toBe("rev C");
    expect(Buffer.from((await downloadAttachment(t.owner, old.id)).bytes).toString()).toBe("stored in the database"); // mixed storage works

    // A tampered object is refused, not served.
    store.objects.set(row.storageKey!, txt("rev X"));
    await expect(downloadAttachment(t.owner, a.id)).rejects.toThrow(/checksum/);

    // Move job: copy, verify, then switch and drop the blob. Moves once; keys never change.
    const res = await moveAttachmentsToObjectStorage({ limit: 500, orgId: t.org.organizationId });
    expect(res).toMatchObject({ configured: true, moved: 1, failed: 0 });
    expect(await prisma.attachment.findUniqueOrThrow({ where: { id: old.id } })).toMatchObject({ storageBackend: "s3" });
    expect(await prisma.attachmentBlob.count({ where: { attachmentId: old.id } })).toBe(0);
    expect(Buffer.from((await downloadAttachment(t.owner, old.id)).bytes).toString()).toBe("stored in the database");
    await expect(prisma.attachment.update({ where: { id: old.id }, data: { storageKey: "elsewhere" } })).rejects.toThrow(/never changes/);
    await expect(prisma.attachment.update({ where: { id: old.id }, data: { storageBackend: "postgres", storageKey: null } })).rejects.toThrow();

    // Without object storage configured, a file that lives there can't be served (and says why).
    setObjectStore(null);
    await expect(downloadAttachment(t.owner, a.id)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it.runIf(!!process.env.S3_TEST_ENDPOINT)("works against a real S3-compatible endpoint", async () => {
    const env = {
      ATTACHMENT_STORAGE: "s3", S3_BUCKET: `operis-test-${Date.now()}`, S3_REGION: "us-east-1", S3_ENDPOINT: process.env.S3_TEST_ENDPOINT,
      S3_FORCE_PATH_STYLE: "true", S3_ACCESS_KEY_ID: process.env.S3_TEST_ACCESS_KEY_ID ?? "test", S3_SECRET_ACCESS_KEY: process.env.S3_TEST_SECRET_ACCESS_KEY ?? "test",
    } as unknown as NodeJS.ProcessEnv;
    const { S3Client, CreateBucketCommand } = await import("@aws-sdk/client-s3");
    await new S3Client({ region: "us-east-1", endpoint: env.S3_ENDPOINT, forcePathStyle: true, credentials: { accessKeyId: env.S3_ACCESS_KEY_ID!, secretAccessKey: env.S3_SECRET_ACCESS_KEY! } }).send(new CreateBucketCommand({ Bucket: env.S3_BUCKET }));
    const s3 = (await s3ObjectStoreFromEnv(env))!;
    expect(await s3.get("missing/key")).toBeNull();
    setObjectStore(s3);
    const t = await setup("as-real-s3");
    const a = await t.up("spec.pdf", txt("%PDF-1.7\n%%EOF\n"));
    expect(Buffer.from((await downloadAttachment(t.owner, a.id)).bytes).toString()).toBe("%PDF-1.7\n%%EOF\n");
    const key = (await prisma.attachment.findUniqueOrThrow({ where: { id: a.id } })).storageKey!;
    await s3.delete(key);
    await expect(downloadAttachment(t.owner, a.id)).rejects.toThrow(/not found/i);
  });
});

describe("virus scanning", () => {
  it("refuses infected uploads (recorded, never stored) and marks clean files", async () => {
    const t = await setup("as-scan");
    const clamd = await fakeClamd();
    try {
      setVirusScanner(clamdScanner("127.0.0.1", clamd.port, 5000));
      await expect(t.up("eicar.txt", txt(EICAR))).rejects.toThrow(/rejected by the virus scanner/);
      expect(await prisma.attachment.count({ where: { orgId: t.org.organizationId } })).toBe(0);
      const audit = await prisma.auditLog.findFirst({ where: { orgId: t.org.organizationId, entityType: "attachment" }, orderBy: { createdAt: "desc" } });
      expect(audit?.afterValue).toMatchObject({ rejected: "infected", signature: "Eicar-Test-Signature" });

      const big = new Uint8Array(200 * 1024).fill(0x61); // several INSTREAM chunks
      const ok = await t.up("big.txt", big);
      expect(ok).toMatchObject({ scanStatus: "clean" });
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id: ok.id } })).scanEngine).toBe(`clamd@127.0.0.1:${clamd.port}`);
      await expect(prisma.attachment.update({ where: { id: ok.id }, data: { scanStatus: "infected", scanSignature: "x" } })).rejects.toThrow(/verdict is final/);
    } finally {
      await clamd.close();
    }
  });

  it("scanner down: kept for rescan when optional, refused when required; rescans later", async () => {
    const t = await setup("as-down");
    setVirusScanner(clamdScanner("127.0.0.1", 1, 2000)); // nothing listens on port 1
    const kept = await t.up("notes.txt", txt("hello"));
    expect(kept.scanStatus).toBe("error");
    expect((await downloadAttachment(t.owner, kept.id)).bytes.byteLength).toBe(5); // optional scanning: served

    process.env.ATTACHMENT_SCAN_REQUIRED = "true";
    await expect(t.up("more.txt", txt("x"))).rejects.toBeInstanceOf(ServiceUnavailableError);
    await expect(downloadAttachment(t.owner, kept.id)).rejects.toBeInstanceOf(ConflictError); // not clean yet
    setVirusScanner(null);
    await expect(t.up("more.txt", txt("x"))).rejects.toThrow(/no scanner is configured/);

    const clamd = await fakeClamd();
    try {
      setVirusScanner(clamdScanner("127.0.0.1", clamd.port, 5000));
      expect(await rescanAttachments({ limit: 500, orgId: t.org.organizationId })).toMatchObject({ configured: true, scanned: 1, clean: 1 });
      expect((await prisma.attachment.findUniqueOrThrow({ where: { id: kept.id } })).scanStatus).toBe("clean");
      expect((await downloadAttachment(t.owner, kept.id)).bytes.byteLength).toBe(5);
    } finally {
      await clamd.close();
    }
  });
});
