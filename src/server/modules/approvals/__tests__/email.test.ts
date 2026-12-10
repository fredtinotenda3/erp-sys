// Email notifications: outbox written with the event, dispatched once, retried, never lost.
// Real PostgreSQL as the least-privilege runtime role; real SMTP against an in-process server.
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { confirmPurchaseOrder, createPurchaseOrder } from "../../purchasing/purchase-order-service";
import { requestApproval, setApprovalPolicy } from "../approval-service";
import { getMyNotificationPreferences, setMyNotificationPreferences } from "../notification-service";
import { backoffMinutes, composeEmail, dispatchDueEmails, MAX_EMAIL_ATTEMPTS, setEmailTransport, smtpTransportFromEnv, type OutgoingEmail } from "../email-outbox";
import { prisma } from "../../../shared/db";
import { isInternalJobAuthorized } from "../../../shared/internal-jobs";

afterEach(() => setEmailTransport(null));

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const b = [org.branchId];
  const inv = await sessionWithRole(owner, org.organizationId, "INVENTORY_MANAGER", `${label}-inv`, b);
  const ops = await sessionWithRole(owner, org.organizationId, "OPERATIONS_MANAGER", `${label}-ops`, b);
  const supplier: any = await createSupplier(owner, { name: "Resin Co" });
  const item: any = await createItem(owner, { sku: `R-${label}-${Date.now().toString(36)}`, itemType: "raw_material", name: "Resin", uom: "kg" });
  const po = (s: typeof owner, qty = 1) => createPurchaseOrder(s, { branchId: org.branchId, supplierId: supplier.id, currency: "USD", lines: [{ itemId: item.id, quantity: qty, uom: "kg", unitPrice: 10 }] }) as Promise<any>;
  return { org, owner, inv, ops, po };
}
const outboxFor = (userId: string) => prisma.emailOutbox.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });

describe("email notifications", () => {
  it("queues an email with each notification, for users who want one, in the same transaction", async () => {
    const t = await setup("em-q");
    // Inventory creates a PO; the owner confirms it -> the creator is told (in-app + email).
    const p1 = await t.po(t.inv);
    await confirmPurchaseOrder(t.owner, p1.id);
    const [mail] = await outboxFor(t.inv.userId);
    expect(mail).toMatchObject({ status: "pending", attempts: 0 });
    expect(mail!.subject).toBe(`[${(await prisma.organization.findUniqueOrThrow({ where: { id: t.org.organizationId } })).name}] Purchase order ${p1.poNumber} was confirmed`);
    expect(mail!.body).toContain(`/purchasing/orders/${p1.id}`);
    expect(await prisma.notification.count({ where: { userId: t.inv.userId, type: "purchase_order_confirmed" } })).toBe(1);

    // Confirming your own order tells nobody.
    const p2 = await t.po(t.owner);
    await confirmPurchaseOrder(t.owner, p2.id);
    expect(await outboxFor(t.owner.userId)).toHaveLength(0);

    // Opted out: the in-app notification still arrives, no email. (Ops asks; the owner and a
    // finance manager decide -- the owner has opted out.)
    const fin = await sessionWithRole(t.owner, t.org.organizationId, "FINANCE_MANAGER", "em-q-fin", [t.org.branchId]);
    expect(await setMyNotificationPreferences(t.owner, { emailNotifications: false })).toEqual({ emailNotifications: false });
    expect(await getMyNotificationPreferences(t.owner)).toEqual({ emailNotifications: false });
    await setApprovalPolicy(t.owner, "purchase_order", { isActive: true });
    const p3 = await t.po(t.ops);
    await requestApproval(t.ops, { entityType: "purchase_order", entityId: p3.id });
    expect(await prisma.notification.count({ where: { userId: t.owner.userId, type: "approval_requested" } })).toBe(1);
    expect(await outboxFor(t.owner.userId)).toHaveLength(0);
    expect((await outboxFor(fin.userId)).map((m) => m.subject)).toEqual([expect.stringMatching(/approval/i)]);

    // Content is fixed once queued; subjects are one line (DB check).
    await expect(prisma.emailOutbox.update({ where: { id: mail!.id }, data: { attempts: 1 } })).resolves.toBeTruthy();
    await expect(prisma.emailOutbox.update({ where: { id: mail!.id }, data: { status: "pending" } })).resolves.toBeTruthy();
    await expect(prisma.emailOutbox.delete({ where: { id: mail!.id } })).rejects.toThrow();
    await expect(
      prisma.emailOutbox.create({ data: { orgId: t.org.organizationId, userId: t.inv.userId, toAddress: "x@example.com", subject: "Hi\r\nBcc: evil@example.com", body: "x" } }),
    ).rejects.toThrow(/email_outbox_subject_one_line/);
  });

  it("dispatches each email once, retries with backoff, gives up after the limit, and waits when not configured", async () => {
    const t = await setup("em-d");
    await confirmPurchaseOrder(t.owner, (await t.po(t.inv)).id);
    await confirmPurchaseOrder(t.owner, (await t.po(t.inv)).id);
    const [a, b] = await outboxFor(t.inv.userId);

    setEmailTransport(null);
    expect(await dispatchDueEmails({ orgId: t.org.organizationId })).toMatchObject({ configured: false, claimed: 0 });
    expect((await outboxFor(t.inv.userId)).every((m) => m.status === "pending")).toBe(true);

    // First email fails once, second goes out.
    const sent: OutgoingEmail[] = [];
    setEmailTransport({ async send(e) { if (e.subject === a!.subject && !sent.some((s) => s.subject === "fail-once")) { sent.push({ ...e, subject: "fail-once" }); throw new Error("421 try later"); } sent.push(e); } });
    expect(await dispatchDueEmails({ orgId: t.org.organizationId })).toMatchObject({ configured: true, claimed: 2, sent: 1, retrying: 1 });
    const failedOnce = await prisma.emailOutbox.findUniqueOrThrow({ where: { id: a!.id } });
    expect(failedOnce).toMatchObject({ status: "pending", attempts: 1, lastError: "421 try later" });
    expect(failedOnce.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + 30_000); // backed off, not retried immediately
    expect(await prisma.emailOutbox.findUniqueOrThrow({ where: { id: b!.id } })).toMatchObject({ status: "sent", attempts: 1 });
    expect(await dispatchDueEmails({ orgId: t.org.organizationId })).toMatchObject({ claimed: 0 }); // nothing due; the sent one never again
    await expect(prisma.emailOutbox.update({ where: { id: b!.id }, data: { status: "pending", sentAt: null } })).rejects.toThrow(/final/);

    // Always failing: gives up after MAX attempts as 'failed'.
    setEmailTransport({ async send() { throw new Error("550 mailbox unavailable"); } });
    for (let i = 1; i < MAX_EMAIL_ATTEMPTS; i++) {
      await prisma.$executeRaw`UPDATE email_outbox SET next_attempt_at = now() WHERE id = ${a!.id}::uuid`;
      await dispatchDueEmails({ orgId: t.org.organizationId });
    }
    expect(await prisma.emailOutbox.findUniqueOrThrow({ where: { id: a!.id } })).toMatchObject({ status: "failed", attempts: MAX_EMAIL_ATTEMPTS, lastError: "550 mailbox unavailable" });
    expect([1, 2, 3, 4, 5].map(backoffMinutes)).toEqual([1, 2, 4, 8, 16]);
  });

  it("sends real SMTP through the configured transport", async () => {
    const t = await setup("em-smtp");
    const received: string[] = [];
    const server = net.createServer((sock) => {
      let data = false;
      let buf = "";
      sock.write("220 test ESMTP\r\n");
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let i: number;
        while ((i = data ? buf.indexOf("\r\n.\r\n") : buf.indexOf("\r\n")) >= 0) {
          if (data) {
            received.push(buf.slice(0, i));
            buf = buf.slice(i + 5);
            data = false;
            sock.write("250 queued\r\n");
            continue;
          }
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const cmd = line.slice(0, 4).toUpperCase();
          if (cmd === "EHLO" || cmd === "HELO") sock.write("250 test\r\n");
          else if (cmd === "DATA") { data = true; sock.write("354 go\r\n"); }
          else if (cmd === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
          else sock.write("250 ok\r\n");
        }
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as net.AddressInfo).port;
    process.env.SMTP_URL = `smtp://127.0.0.1:${port}?ignoreTLS=true`;
    process.env.EMAIL_FROM = "Operis <noreply@example.com>";
    try {
      const smtp = await smtpTransportFromEnv();
      expect(smtp).not.toBeNull();
      setEmailTransport(smtp);
      await confirmPurchaseOrder(t.owner, (await t.po(t.inv)).id);
      expect(await dispatchDueEmails({ orgId: t.org.organizationId })).toMatchObject({ sent: 1 });
      expect(received).toHaveLength(1);
      const headers = received[0]!.replace(/\r\n[ \t]+/g, " "); // unfold RFC 5322 header folding
      expect(headers).toMatch(/Subject: \[.*\] Purchase order PO-\d+ was confirmed/);
      expect(received[0]).toContain("From: Operis <noreply@example.com>");
    } finally {
      delete process.env.SMTP_URL;
      delete process.env.EMAIL_FROM;
      await new Promise((r) => server.close(r));
    }
  });

  it("composes plain text with absolute links, and protects the dispatch endpoint", () => {
    process.env.APP_BASE_URL = "https://erp.example.com/";
    const c = composeEmail({ title: "Line one\r\nBcc: x@evil.com", body: "Body", link: "/approvals" }, "Acme");
    delete process.env.APP_BASE_URL;
    expect(c.subject).toBe("[Acme] Line one Bcc: x@evil.com");
    expect(c.text).toContain("Open: https://erp.example.com/approvals");
    const secret = "s3cret-".repeat(5); // 35 chars
    expect(isInternalJobAuthorized(`Bearer ${secret}`, secret)).toBe(true);
    expect(isInternalJobAuthorized(`Bearer ${secret}x`, secret)).toBe(false);
    expect(isInternalJobAuthorized(null, secret)).toBe(false);
    expect(isInternalJobAuthorized(`Bearer short-secret`, "short-secret")).toBe(false); // too short: endpoints stay disabled
    expect(isInternalJobAuthorized(`Bearer ${secret}`, undefined)).toBe(false);
  });
});
