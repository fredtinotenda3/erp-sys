// Production calendar and routings (migration 20261214100000). See docs/SCHEDULING.md.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { isValidTimeZone } from "./calendar";

const D = (v: number | string | Prisma.Decimal) => new Prisma.Decimal(v);
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$|^24:00$/, "Use HH:MM");
const toMinute = (s: string) => Number(s.slice(0, 2)) * 60 + Number(s.slice(3, 5));
const fromMinute = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

async function checkBranch(session: AuthenticatedSession, branchId: string) {
  if (!z.string().uuid().safeParse(branchId).success) throw new NotFoundError("Branch");
  assertBranchAccess(session, branchId);
  const b = await prisma.branch.findFirst({ where: { orgId: session.orgId, id: branchId } });
  if (!b) throw new NotFoundError("Branch");
  return b;
}

// ---------------------------------------------------------------------------
// Calendar
// ---------------------------------------------------------------------------

export async function getCalendar(session: AuthenticatedSession, branchId: string, filter: { from?: string; to?: string } = {}) {
  assertCapability(session.role, "schedule:read");
  await checkBranch(session, branchId);
  const from = filter.from ? new Date(filter.from) : new Date(Date.now() - 7 * 86_400_000);
  const to = filter.to ? new Date(filter.to) : new Date(Date.now() + 120 * 86_400_000);
  if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) throw new ValidationError("from / to must be dates");
  const [cal, shifts, exceptions] = await Promise.all([
    prisma.branchCalendar.findUnique({ where: { branchId } }),
    prisma.shift.findMany({ where: { orgId: session.orgId, branchId }, orderBy: [{ isActive: "desc" }, { startMinute: "asc" }] }),
    prisma.calendarException.findMany({ where: { orgId: session.orgId, branchId, endsAt: { gt: from }, startsAt: { lt: to } }, orderBy: { startsAt: "asc" } }),
  ]);
  return {
    branchId, timeZone: cal?.timeZone ?? "UTC",
    shifts: shifts.map((s) => ({ id: s.id, name: s.name, start: fromMinute(s.startMinute), end: fromMinute(s.endMinute), weekdays: s.weekdays, isActive: s.isActive, overnight: s.endMinute <= s.startMinute })),
    exceptions: exceptions.map((e) => ({ id: e.id, kind: e.kind, workCentreId: e.workCentreId, machineId: e.machineId, startsAt: e.startsAt, endsAt: e.endsAt, reason: e.reason })),
  };
}
export type CalendarView = Awaited<ReturnType<typeof getCalendar>>;

export async function setTimeZone(session: AuthenticatedSession, branchId: string, input: unknown) {
  assertCapability(session.role, "schedule:manage");
  const parsed = z.object({ timeZone: z.string().trim().min(1).max(64) }).strict().safeParse(input);
  if (!parsed.success || !isValidTimeZone(parsed.data.timeZone)) throw new ValidationError("Give an IANA time zone such as Africa/Harare");
  await checkBranch(session, branchId);
  await prisma.$transaction(async (tx) => {
    await tx.branchCalendar.upsert({ where: { branchId }, create: { branchId, orgId: session.orgId, timeZone: parsed.data.timeZone }, update: { timeZone: parsed.data.timeZone } });
    await recordAudit(tx, { orgId: session.orgId, branchId, actorUserId: session.userId, entityType: "branch_calendar", entityId: branchId, action: "update", afterValue: parsed.data });
  });
  return getCalendar(session, branchId);
}

const shiftSchema = z.object({
  name: z.string().trim().min(1).max(60),
  start: hhmm,
  end: hhmm,
  weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7).refine((w) => new Set(w).size === w.length, "Each weekday once"),
}).strict().refine((s) => s.start !== s.end, "A shift's start and end must differ").refine((s) => s.start !== "24:00", "A shift starts before 24:00");

export async function createShift(session: AuthenticatedSession, branchId: string, input: unknown) {
  assertCapability(session.role, "schedule:manage");
  const parsed = shiftSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid shift", parsed.error.issues);
  await checkBranch(session, branchId);
  const d = parsed.data;
  await prisma.$transaction(async (tx) => {
    const s = await tx.shift.create({ data: { orgId: session.orgId, branchId, name: d.name, startMinute: toMinute(d.start), endMinute: d.end === "00:00" ? 1440 : toMinute(d.end), weekdays: [...d.weekdays].sort() } });
    await recordAudit(tx, { orgId: session.orgId, branchId, actorUserId: session.userId, entityType: "shift", entityId: s.id, action: "create", afterValue: d });
  });
  return getCalendar(session, branchId);
}

export async function updateShift(session: AuthenticatedSession, shiftId: string, input: unknown) {
  assertCapability(session.role, "schedule:manage");
  const parsed = z.object({ isActive: z.boolean().optional(), name: z.string().trim().min(1).max(60).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid shift update", parsed.error.issues);
  if (!z.string().uuid().safeParse(shiftId).success) throw new NotFoundError("Shift");
  const s = await prisma.shift.findFirst({ where: { orgId: session.orgId, id: shiftId } });
  if (!s) throw new NotFoundError("Shift");
  assertBranchAccess(session, s.branchId);
  await prisma.$transaction(async (tx) => {
    await tx.shift.update({ where: { id: s.id }, data: parsed.data });
    await recordAudit(tx, { orgId: session.orgId, branchId: s.branchId, actorUserId: session.userId, entityType: "shift", entityId: s.id, action: "update", afterValue: parsed.data });
  });
  return getCalendar(session, s.branchId);
}

const exceptionSchema = z.object({
  kind: z.enum(["holiday", "shutdown", "other"]),
  startsAt: z.string().datetime({ offset: true }),
  endsAt: z.string().datetime({ offset: true }),
  workCentreId: z.string().uuid().optional(),
  machineId: z.string().uuid().optional(),
  reason: z.string().trim().min(3).max(300),
}).strict().refine((e) => !(e.workCentreId && e.machineId), "Either a work centre or a machine, not both");

export async function addCalendarException(session: AuthenticatedSession, branchId: string, input: unknown) {
  assertCapability(session.role, "schedule:manage");
  const parsed = exceptionSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid exception", parsed.error.issues);
  await checkBranch(session, branchId);
  const d = parsed.data;
  const startsAt = new Date(d.startsAt);
  const endsAt = new Date(d.endsAt);
  if (endsAt <= startsAt) throw new ValidationError("The end must be after the start");
  if (d.workCentreId && !(await prisma.workCentre.findFirst({ where: { orgId: session.orgId, id: d.workCentreId, branchId } }))) throw new ValidationError("workCentreId is not a work centre of this branch");
  if (d.machineId && !(await prisma.machine.findFirst({ where: { orgId: session.orgId, id: d.machineId, workCentre: { branchId } } }))) throw new ValidationError("machineId is not a machine of this branch");
  await prisma.$transaction(async (tx) => {
    const e = await tx.calendarException.create({ data: { orgId: session.orgId, branchId, kind: d.kind, startsAt, endsAt, workCentreId: d.workCentreId ?? null, machineId: d.machineId ?? null, reason: d.reason, createdById: session.userId } });
    await recordAudit(tx, { orgId: session.orgId, branchId, actorUserId: session.userId, entityType: "calendar_exception", entityId: e.id, action: "create", afterValue: d });
  });
  return getCalendar(session, branchId);
}

export async function deleteCalendarException(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "schedule:manage");
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Calendar exception");
  const e = await prisma.calendarException.findFirst({ where: { orgId: session.orgId, id } });
  if (!e) throw new NotFoundError("Calendar exception");
  assertBranchAccess(session, e.branchId);
  await prisma.$transaction(async (tx) => {
    await tx.calendarException.delete({ where: { id: e.id } });
    await recordAudit(tx, { orgId: session.orgId, branchId: e.branchId, actorUserId: session.userId, entityType: "calendar_exception", entityId: e.id, action: "delete", beforeValue: { kind: e.kind, startsAt: e.startsAt, endsAt: e.endsAt, reason: e.reason } });
  });
  return { deleted: true };
}

// ---------------------------------------------------------------------------
// Routings
// ---------------------------------------------------------------------------

const opSchema = z.object({
  seq: z.number().int().min(1).max(999),
  name: z.string().trim().min(1).max(100),
  workCentreId: z.string().uuid(),
  setupMinutes: z.number().int().min(0).max(10080),
  runMinutesPerUnit: z.number().finite().positive().max(1e6).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places"),
  notes: z.string().trim().min(1).max(500).optional(),
}).strict();
const opsSchema = z.array(opSchema).min(1, "A routing needs at least one operation").max(50).refine((o) => new Set(o.map((x) => x.seq)).size === o.length, "Sequence numbers must be unique");

type RoutingRow = Prisma.RoutingGetPayload<{ include: { operations: true } }>;
async function routingView(r: RoutingRow) {
  const wcs = await prisma.workCentre.findMany({ where: { id: { in: r.operations.map((o) => o.workCentreId) } }, select: { id: true, code: true, name: true } });
  const wc = new Map(wcs.map((w) => [w.id, w]));
  const ops = [...r.operations].sort((a, b) => a.seq - b.seq);
  return {
    id: r.id, productItemId: r.productItemId, version: r.version, status: r.status, notes: r.notes, activatedAt: r.activatedAt, createdAt: r.createdAt,
    operations: ops.map((o) => ({ id: o.id, seq: o.seq, name: o.name, workCentre: wc.get(o.workCentreId) ?? { id: o.workCentreId, code: "?", name: "?" }, setupMinutes: o.setupMinutes, runMinutesPerUnit: o.runMinutesPerUnit.toString(), notes: o.notes })),
  };
}
export type RoutingView = Awaited<ReturnType<typeof routingView>>;

async function checkOps(session: AuthenticatedSession, ops: z.infer<typeof opsSchema>) {
  const ids = [...new Set(ops.map((o) => o.workCentreId))];
  const found = await prisma.workCentre.findMany({ where: { orgId: session.orgId, id: { in: ids }, isActive: true } });
  if (found.length !== ids.length) throw new ValidationError("A work centre is unknown or inactive");
}

export async function listRoutings(session: AuthenticatedSession, productItemId: string) {
  assertCapability(session.role, "schedule:read");
  if (!z.string().uuid().safeParse(productItemId).success) throw new NotFoundError("Item");
  const rows = await prisma.routing.findMany({ where: { orgId: session.orgId, productItemId }, include: { operations: true }, orderBy: { version: "desc" } });
  return Promise.all(rows.map(routingView));
}

export async function getRouting(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "schedule:read");
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Routing");
  const r = await prisma.routing.findFirst({ where: { orgId: session.orgId, id }, include: { operations: true } });
  if (!r) throw new NotFoundError("Routing");
  return routingView(r);
}

/** A new draft version: from the given operations, or a copy of `copyFromId`. */
export async function createRouting(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "routing:manage");
  const parsed = z.object({ productItemId: z.string().uuid(), operations: opsSchema.optional(), copyFromId: z.string().uuid().optional(), notes: z.string().trim().min(1).max(1000).optional() }).strict()
    .refine((d) => !!d.operations !== !!d.copyFromId, "Give operations or copyFromId").safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid routing", parsed.error.issues);
  const d = parsed.data;
  const item = await prisma.item.findFirst({ where: { orgId: session.orgId, id: d.productItemId } });
  if (!item) throw new NotFoundError("Item");
  if (!["finished_good", "wip"].includes(item.itemType)) throw new ValidationError(`${item.sku} is bought, not made: it has no routing`);
  let ops = d.operations;
  if (d.copyFromId) {
    const src = await prisma.routing.findFirst({ where: { orgId: session.orgId, id: d.copyFromId, productItemId: d.productItemId }, include: { operations: true } });
    if (!src) throw new NotFoundError("Routing to copy");
    ops = src.operations.map((o) => ({ seq: o.seq, name: o.name, workCentreId: o.workCentreId, setupMinutes: o.setupMinutes, runMinutesPerUnit: o.runMinutesPerUnit.toNumber(), ...(o.notes ? { notes: o.notes } : {}) }));
  }
  await checkOps(session, ops!);
  const id = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"routing:" + d.productItemId}))`;
    const last = await tx.routing.aggregate({ where: { productItemId: d.productItemId }, _max: { version: true } });
    const r = await tx.routing.create({ data: { orgId: session.orgId, productItemId: d.productItemId, version: (last._max.version ?? 0) + 1, notes: d.notes ?? null, createdById: session.userId } });
    await tx.routingOperation.createMany({ data: ops!.map((o) => ({ orgId: session.orgId, routingId: r.id, seq: o.seq, name: o.name, workCentreId: o.workCentreId, setupMinutes: o.setupMinutes, runMinutesPerUnit: D(o.runMinutesPerUnit), notes: o.notes ?? null })) });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "routing", entityId: r.id, action: "create", afterValue: { item: item.sku, version: r.version, operations: ops!.length } });
    return r.id;
  });
  return getRouting(session, id);
}

export async function updateRouting(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "routing:manage");
  const parsed = z.object({ operations: opsSchema.optional(), notes: z.string().trim().min(1).max(1000).nullable().optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid routing", parsed.error.issues);
  const r = await prisma.routing.findFirst({ where: { orgId: session.orgId, id } });
  if (!r) throw new NotFoundError("Routing");
  if (r.status !== "draft") throw new ConflictError("Only a draft routing can be changed -- copy it to a new version");
  if (parsed.data.operations) await checkOps(session, parsed.data.operations);
  await prisma.$transaction(async (tx) => {
    if (parsed.data.operations) {
      await tx.routingOperation.deleteMany({ where: { routingId: r.id } });
      await tx.routingOperation.createMany({ data: parsed.data.operations.map((o) => ({ orgId: session.orgId, routingId: r.id, seq: o.seq, name: o.name, workCentreId: o.workCentreId, setupMinutes: o.setupMinutes, runMinutesPerUnit: D(o.runMinutesPerUnit), notes: o.notes ?? null })) });
    }
    if (parsed.data.notes !== undefined) await tx.routing.update({ where: { id: r.id }, data: { notes: parsed.data.notes } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "routing", entityId: r.id, action: "update", afterValue: { operations: parsed.data.operations?.length } });
  });
  return getRouting(session, r.id);
}

/** Activates a draft; the previously active version of the product is archived. */
export async function activateRouting(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "routing:manage");
  const r = await prisma.routing.findFirst({ where: { orgId: session.orgId, id }, include: { operations: true } });
  if (!r) throw new NotFoundError("Routing");
  if (r.status === "active") return routingView(r);
  if (r.status !== "draft") throw new ConflictError("An archived routing can't be activated -- copy it to a new version");
  if (!r.operations.length) throw new ConflictError("A routing needs at least one operation");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"routing:" + r.productItemId}))`;
    await tx.routing.updateMany({ where: { productItemId: r.productItemId, status: "active" }, data: { status: "archived" } });
    await tx.routing.update({ where: { id: r.id }, data: { status: "active", activatedAt: new Date() } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "routing", entityId: r.id, action: "transition", beforeValue: { status: "draft" }, afterValue: { status: "active" } });
  });
  return getRouting(session, r.id);
}

export async function deleteDraftRouting(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "routing:manage");
  const r = await prisma.routing.findFirst({ where: { orgId: session.orgId, id } });
  if (!r) throw new NotFoundError("Routing");
  if (r.status !== "draft") throw new ConflictError("Only a draft routing can be deleted");
  await prisma.$transaction(async (tx) => {
    await tx.routing.delete({ where: { id: r.id } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "routing", entityId: r.id, action: "delete", beforeValue: { version: r.version } });
  });
  return { deleted: true };
}
