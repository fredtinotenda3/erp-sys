// In-app notifications: short messages to one user, with an app-relative link.
// Written by other services inside their own transactions (createNotifications is
// internal, like recordAudit -- the caller has already authorized the action).
// A user only ever reads and marks their OWN notifications.
import { z } from "zod";
import { prisma, type Db } from "../../shared/db";
import { ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";

export interface NotificationInput {
  type: string;
  title: string;
  body?: string | null;
  /** App-relative path only (DB CHECK), e.g. /approvals. */
  link?: string | null;
}

export async function createNotifications(db: Db, orgId: string, userIds: string[], n: NotificationInput) {
  const unique = [...new Set(userIds)];
  if (unique.length === 0) return 0;
  const res = await db.notification.createMany({
    data: unique.map((userId) => ({ orgId, userId, type: n.type, title: n.title.slice(0, 200), body: n.body?.slice(0, 1000) ?? null, link: n.link ?? null })),
  });
  return res.count;
}

export async function listMyNotifications(session: AuthenticatedSession, filter: { unreadOnly?: boolean; limit?: number } = {}) {
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 30), 1), 100);
  const where = { orgId: session.orgId, userId: session.userId, ...(filter.unreadOnly ? { readAt: null } : {}) };
  const [rows, unread] = await Promise.all([
    prisma.notification.findMany({ where, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit }),
    prisma.notification.count({ where: { orgId: session.orgId, userId: session.userId, readAt: null } }),
  ]);
  return {
    unread,
    rows: rows.map((r) => ({ id: r.id, type: r.type, title: r.title, body: r.body, link: r.link, createdAt: r.createdAt, readAt: r.readAt })),
  };
}

const markSchema = z.union([z.object({ all: z.literal(true) }).strict(), z.object({ ids: z.array(z.string().uuid()).min(1).max(200) }).strict()]);

/** Marks the caller's own notifications read; ids belonging to anyone else are simply not matched. */
export async function markNotificationsRead(session: AuthenticatedSession, input: unknown) {
  const parsed = markSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Send { all: true } or { ids: [...] }", parsed.error.issues);
  const res = await prisma.notification.updateMany({
    where: { orgId: session.orgId, userId: session.userId, readAt: null, ...("ids" in parsed.data ? { id: { in: parsed.data.ids } } : {}) },
    data: { readAt: new Date() },
  });
  return { marked: res.count };
}
