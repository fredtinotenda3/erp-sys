// Email notifications: transactional outbox + dispatcher (core).
//
// queueEmailsForNotifications() runs inside the caller's transaction (createNotifications calls it),
// so an email exists exactly when its notification does. dispatchDueEmails() is the only sender:
// it claims due rows with FOR UPDATE SKIP LOCKED (two dispatchers never send the same email),
// sends each over the configured transport OUTSIDE any transaction, then records sent / retry /
// failed. A row stuck in 'sending' (dispatcher crashed mid-send) is reclaimed after 10 minutes, so
// delivery is at-least-once -- the receiving side may, rarely, see a duplicate; it never loses one.
//
// Content is plain text only (no HTML to inject into), the subject is one line (CR/LF stripped and
// DB-checked), and only the user's own address is used. Links are absolute when APP_BASE_URL is set.
// Configuration (all server-side env): SMTP_URL (e.g. smtps://user:pass@smtp.example.com:465),
// EMAIL_FROM, APP_BASE_URL; the dispatch endpoint is protected by INTERNAL_JOB_SECRET (shared/internal-jobs.ts).
import { prisma, type Db } from "../../shared/db";

export const MAX_EMAIL_ATTEMPTS = 6;
const STALE_CLAIM_MINUTES = 10;

export interface OutgoingEmail {
  to: string;
  subject: string;
  text: string;
}
export interface EmailTransport {
  send(email: OutgoingEmail): Promise<void>;
}

let transport: EmailTransport | null | undefined;

/** SMTP via nodemailer from SMTP_URL + EMAIL_FROM; null when not configured (emails stay queued). */
export async function smtpTransportFromEnv(): Promise<EmailTransport | null> {
  const url = process.env.SMTP_URL;
  const from = process.env.EMAIL_FROM;
  if (!url || !from) return null;
  const nodemailer = await import("nodemailer");
  const t = nodemailer.createTransport(url);
  return {
    async send(e) {
      await t.sendMail({ from, to: e.to, subject: e.subject, text: e.text });
    },
  };
}

/** For tests and for deployments that send another way. */
export function setEmailTransport(t: EmailTransport | null) {
  transport = t;
}
/** The configured transport (SMTP from env unless one was set); null when email is not configured. */
export async function currentEmailTransport(): Promise<EmailTransport | null> {
  if (transport === undefined) transport = await smtpTransportFromEnv();
  return transport;
}
const currentTransport = currentEmailTransport;

const oneLine = (s: string) => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();

function absoluteLink(link: string | null) {
  if (!link) return null;
  const base = process.env.APP_BASE_URL?.replace(/\/+$/, "");
  return base ? `${base}${link}` : link;
}

/** Builds the plain-text email for one notification. Pure. */
export function composeEmail(n: { title: string; body: string | null; link: string | null }, orgName: string): { subject: string; text: string } {
  const subject = oneLine(`[${orgName}] ${n.title}`).slice(0, 200);
  const link = absoluteLink(n.link);
  const text = [
    n.title,
    "",
    ...(n.body ? [n.body, ""] : []),
    ...(link ? [`Open: ${link}`, ""] : []),
    "--",
    "You receive this because email notifications are on for your account. Turn them off under Account.",
  ].join("\n");
  return { subject, text };
}

/** Queues one email per notification whose user wants email and is active. Call inside the event's transaction. */
export async function queueEmailsForNotifications(db: Db, orgId: string, notifications: { id: string; userId: string; title: string; body: string | null; link: string | null }[]) {
  if (notifications.length === 0) return 0;
  const [users, org] = await Promise.all([
    db.user.findMany({ where: { orgId, id: { in: notifications.map((n) => n.userId) }, isActive: true, emailNotifications: true }, select: { id: true, email: true } }),
    db.organization.findUnique({ where: { id: orgId }, select: { name: true } }),
  ]);
  const email = new Map(users.map((u) => [u.id, u.email]));
  const rows = notifications
    .filter((n) => email.has(n.userId))
    .map((n) => {
      const c = composeEmail(n, org?.name ?? "Operis");
      return { orgId, userId: n.userId, notificationId: n.id, toAddress: email.get(n.userId)!, subject: c.subject, body: c.text };
    });
  if (rows.length) await db.emailOutbox.createMany({ data: rows });
  return rows.length;
}

/** Exponential backoff after the n-th failure: 1, 2, 4, 8, 16 minutes. */
export const backoffMinutes = (attempts: number) => 2 ** Math.max(attempts - 1, 0);

/**
 * Sends due emails. Returns counts; with no transport configured it sends nothing and says so
 * (rows stay pending, nothing is marked failed).
 */
export async function dispatchDueEmails(opts: { limit?: number; /** Narrow to one organization (tests, targeted re-runs). */ orgId?: string } = {}) {
  const t = await currentTransport();
  if (!t) return { configured: false as const, claimed: 0, sent: 0, retrying: 0, failed: 0 };
  const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 50), 1), 500);
  const claimed = await prisma.$queryRaw<{ id: string; to_address: string; subject: string; body: string; attempts: number }[]>`
    UPDATE email_outbox SET status = 'sending', claimed_at = now()
     WHERE id IN (
       SELECT id FROM email_outbox
        WHERE ((status = 'pending' AND next_attempt_at <= now())
           OR (status = 'sending' AND claimed_at < now() - make_interval(mins => ${STALE_CLAIM_MINUTES})))
          AND (${opts.orgId ?? null}::uuid IS NULL OR org_id = ${opts.orgId ?? null}::uuid)
        ORDER BY created_at
        LIMIT ${limit}
        FOR UPDATE SKIP LOCKED)
    RETURNING id, to_address, subject, body, attempts`;
  let sent = 0;
  let retrying = 0;
  let failed = 0;
  for (const e of claimed) {
    try {
      await t.send({ to: e.to_address, subject: e.subject, text: e.body });
      await prisma.emailOutbox.update({ where: { id: e.id }, data: { status: "sent", sentAt: new Date(), attempts: e.attempts + 1, lastError: null } });
      sent += 1;
    } catch (err) {
      const attempts = e.attempts + 1;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
      if (attempts >= MAX_EMAIL_ATTEMPTS) {
        await prisma.emailOutbox.update({ where: { id: e.id }, data: { status: "failed", attempts, lastError: message } });
        failed += 1;
      } else {
        await prisma.emailOutbox.update({
          where: { id: e.id },
          data: { status: "pending", attempts, lastError: message, nextAttemptAt: new Date(Date.now() + backoffMinutes(attempts) * 60_000) },
        });
        retrying += 1;
      }
    }
  }
  return { configured: true as const, claimed: claimed.length, sent, retrying, failed };
}
