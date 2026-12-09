// Attachments -- real PostgreSQL as the least-privilege runtime role.
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { createBranch } from "../../iam/branch-service";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createCustomer } from "../../customers/customer-service";
import { createSalesOrder } from "../../sales/sales-order-service";
import { createItem } from "../../catalog/item-service";
import { contentDisposition, downloadAttachment, listAttachments, removeAttachment, sanitizeFileName, uploadAttachment } from "../attachment-service";
import { prisma } from "../../../shared/db";
import { ForbiddenError, NotFoundError, ValidationError } from "../../../shared/errors";

const pdf = new TextEncoder().encode("%PDF-1.7\n1 0 obj << >> endobj\n%%EOF\n");
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const branch2 = (await createBranch(owner, { name: "Second" })).id;
  const customer: any = await createCustomer(owner, { name: "Acme" });
  const item: any = await createItem(owner, { sku: `ATT-${label}-${Date.now().toString(36)}`, itemType: "finished_good", name: "Widget", uom: "ea" });
  const order: any = await createSalesOrder(owner, { branchId: branch2, customerId: customer.id, currency: "USD", lines: [{ itemId: item.id, quantity: 1, unitPrice: 5 }] });
  return { org, owner, branch2, customer, item, order };
}

describe("attachments", () => {
  it("stores files on a record with type sniffing, inherits the record's visibility, and only soft-deletes", async () => {
    const t = await setup("att");
    const a = await uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "C:\\drawings\\bracket rev B.pdf", bytes: pdf, description: "Drawing rev B" });
    expect(a).toMatchObject({ fileName: "bracket rev B.pdf", contentType: "application/pdf", sizeBytes: pdf.byteLength, description: "Drawing rev B" });
    expect(a.sha256).toMatch(/^[0-9a-f]{64}$/);
    const dl = await downloadAttachment(t.owner, a.id);
    expect(Buffer.from(dl.bytes).equals(Buffer.from(pdf))).toBe(true);
    expect(await listAttachments(t.owner, "item", t.item.id)).toHaveLength(1);

    // The client can't choose the type: extension allowlist + magic bytes.
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "evil.html", bytes: pdf })).rejects.toThrow(/isn't accepted/);
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "logo.svg", bytes: pdf })).rejects.toThrow(/isn't accepted/);
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "fake.pdf", bytes: png })).rejects.toThrow(/don't match/);
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "notes.txt", bytes: new Uint8Array([0x61, 0, 0x62]) })).rejects.toThrow(/don't match/);
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "empty.pdf", bytes: new Uint8Array() })).rejects.toThrow(/empty/);
    await expect(uploadAttachment(t.owner, { entityType: "item", entityId: t.item.id, fileName: "huge.txt", bytes: new Uint8Array(10 * 1024 * 1024 + 1).fill(0x61) })).rejects.toThrow(/at most 10 MB/);
    await expect(uploadAttachment(t.owner, { entityType: "user", entityId: t.item.id, fileName: "a.pdf", bytes: pdf })).rejects.toBeInstanceOf(ValidationError);
    expect((await uploadAttachment(t.owner, { entityType: "customer", entityId: t.customer.id, fileName: "cert.png", bytes: png })).contentType).toBe("image/png");

    // Visibility follows the parent: a branch-1-only user can't see a branch-2 order's files,
    // nor can another organization; a role without the parent's update capability can't upload.
    const onOrder = await uploadAttachment(t.owner, { entityType: "sales_order", entityId: t.order.id, fileName: "PO from customer.pdf", bytes: pdf });
    const ops1 = await sessionWithRole(t.owner, t.org.organizationId, "OPERATIONS_MANAGER", "att-ops1", [t.org.branchId]);
    const viewer2 = await sessionWithRole(t.owner, t.org.organizationId, "VIEWER", "att-v2", [t.branch2]);
    await expect(downloadAttachment(ops1, onOrder.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(listAttachments(ops1, "sales_order", t.order.id)).rejects.toBeInstanceOf(NotFoundError);
    expect(await listAttachments(viewer2, "sales_order", t.order.id)).toHaveLength(1);
    await expect(uploadAttachment(viewer2, { entityType: "sales_order", entityId: t.order.id, fileName: "x.pdf", bytes: pdf })).rejects.toBeInstanceOf(ForbiddenError);
    const other = await setup("att2");
    await expect(downloadAttachment(other.owner, a.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(uploadAttachment(other.owner, { entityType: "item", entityId: t.item.id, fileName: "x.pdf", bytes: pdf })).rejects.toBeInstanceOf(NotFoundError);

    // Removal is a soft delete with a reason; bytes and metadata are immutable at the DB.
    await expect(removeAttachment(t.owner, a.id, {})).rejects.toBeInstanceOf(ValidationError);
    expect(await removeAttachment(t.owner, a.id, { reason: "superseded by rev C" })).toEqual({ removed: true });
    expect(await listAttachments(t.owner, "item", t.item.id)).toHaveLength(0);
    await expect(downloadAttachment(t.owner, a.id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(prisma.attachment.update({ where: { id: onOrder.id }, data: { fileName: "renamed.pdf" } })).rejects.toThrow(/never changes|permission denied/);
    await expect(prisma.attachmentBlob.update({ where: { attachmentId: onOrder.id }, data: { data: Buffer.from("x") } })).rejects.toThrow();
    await expect(prisma.attachment.delete({ where: { id: onOrder.id } })).rejects.toThrow();
  });

  it("sanitizes file names for storage and the download header", () => {
    expect(sanitizeFileName("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFileName('a"b<c>.pdf')).toBe("abc.pdf");
    expect(sanitizeFileName("...hidden.txt")).toBe("hidden.txt");
    expect(contentDisposition("Zertifikat Ü.pdf")).toBe(`attachment; filename="Zertifikat _.pdf"; filename*=UTF-8''Zertifikat%20%C3%9C.pdf`);
  });
});
