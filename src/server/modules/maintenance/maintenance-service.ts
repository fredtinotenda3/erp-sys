// Preventive maintenance, work orders and spare parts (migration 20261214110000). See docs/MAINTENANCE.md.
//
// Connected, not stand-alone:
//  - machines and their downtime records (production) -- starting a work order takes the machine down with a
//    downtime record (planned_maintenance for preventive, breakdown for corrective unless it already fixes a
//    logged breakdown); completing it closes that record and frees the machine;
//  - the production calendar and finite scheduler -- a scheduled work order's planned window blocks the machine;
//  - inventory -- spare parts are issued through stock-core (movement type maintenance_issue), at average cost;
//  - running hours from machine time records drive usage-based plans;
//  - KPIs (MTBF, MTTR, availability, PM compliance, cost) are computed from those records, never typed in.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";
import { postMovement } from "../inventory/stock-core";
import { loadBranchCalendar, machineWindows, subtract, totalMinutes } from "../scheduling/calendar";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const DAY = 86_400_000;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");
const money = z.number().finite().nonnegative().max(1e10).refine((n) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6, "At most 4 decimal places");

async function machineInScope(session: AuthenticatedSession, machineId: string) {
  if (!z.string().uuid().safeParse(machineId).success) return null;
  const m = await prisma.machine.findFirst({ where: { orgId: session.orgId, id: machineId }, include: { workCentre: { select: { branchId: true } } } });
  if (!m) return null;
  if (session.role !== "OWNER_ADMIN" && !session.branchIds.includes(m.workCentre.branchId)) return null;
  return m;
}

/** Running hours to date from machine time records (run minutes). */
async function runHours(machineId: string) {
  const r = await prisma.machineTimeRecord.aggregate({ where: { machineId }, _sum: { runMinutes: true } });
  return D(r._sum.runMinutes ?? 0).div(60).toDecimalPlaces(2);
}

// ---------------------------------------------------------------------------
// Plans
// ---------------------------------------------------------------------------

const planSchema = z.object({
  machineId: z.string().uuid(),
  name: z.string().trim().min(1).max(120),
  tasks: z.string().trim().min(3).max(4000),
  intervalDays: z.number().int().min(1).max(3660).optional(),
  intervalRunHours: z.number().finite().positive().max(1e6).optional(),
  estimatedMinutes: z.number().int().min(1).max(10080),
  startDate: dateSchema.optional(),
}).strict().refine((p) => p.intervalDays !== undefined || p.intervalRunHours !== undefined, "Give an interval in days and/or running hours");

async function planStatus(p: Prisma.MaintenancePlanGetPayload<object>, hours: Prisma.Decimal) {
  const base = p.lastDoneOn ?? p.startDate;
  const dueByDate = p.intervalDays ? new Date(base.getTime() + p.intervalDays * DAY) : null;
  const hoursSince = hours.sub(p.lastDoneRunHours ?? 0);
  const dueByHours = p.intervalRunHours ? hoursSince.greaterThanOrEqualTo(p.intervalRunHours) : false;
  const today = todayUtc();
  const nextDue = dueByHours ? today : dueByDate;
  return {
    nextDueDate: nextDue ? isoDate(nextDue < today && dueByHours ? today : nextDue) : null,
    hoursSinceLast: hoursSince.toString(),
    hoursRemaining: p.intervalRunHours ? Prisma.Decimal.max(D(p.intervalRunHours).sub(hoursSince), ZERO).toString() : null,
    state: !p.isActive ? "inactive" : dueByHours || (dueByDate && dueByDate < today) ? "overdue" : dueByDate && dueByDate.getTime() - today.getTime() <= 7 * DAY ? "due_soon" : "ok",
  };
}

export async function listPlans(session: AuthenticatedSession, filter: { machineId?: string } = {}) {
  assertCapability(session.role, "maintenance:read");
  const branchIds = session.role === "OWNER_ADMIN" ? null : [...session.branchIds];
  const plans = await prisma.maintenancePlan.findMany({ where: { orgId: session.orgId, ...(filter.machineId ? { machineId: filter.machineId } : {}) }, orderBy: [{ isActive: "desc" }, { name: "asc" }] });
  const machines = await prisma.machine.findMany({ where: { id: { in: [...new Set(plans.map((p) => p.machineId))] } }, include: { workCentre: { select: { branchId: true } } } });
  const mach = new Map(machines.filter((m) => !branchIds || branchIds.includes(m.workCentre.branchId)).map((m) => [m.id, m]));
  const hours = new Map<string, Prisma.Decimal>();
  for (const id of mach.keys()) hours.set(id, await runHours(id));
  const out = [];
  for (const p of plans.filter((x) => mach.has(x.machineId))) {
    out.push({
      id: p.id, machine: { id: p.machineId, code: mach.get(p.machineId)!.code, name: mach.get(p.machineId)!.name }, name: p.name, tasks: p.tasks,
      intervalDays: p.intervalDays, intervalRunHours: p.intervalRunHours?.toString() ?? null, estimatedMinutes: p.estimatedMinutes, startDate: isoDate(p.startDate),
      lastDoneOn: p.lastDoneOn ? isoDate(p.lastDoneOn) : null, isActive: p.isActive, ...(await planStatus(p, hours.get(p.machineId)!)),
    });
  }
  return out;
}
export type PlanView = Awaited<ReturnType<typeof listPlans>>[number];

export async function createPlan(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = planSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid plan", parsed.error.issues);
  const d = parsed.data;
  const m = await machineInScope(session, d.machineId);
  if (!m) throw new NotFoundError("Machine");
  const hours = await runHours(m.id);
  const p = await prisma.$transaction(async (tx) => {
    const row = await tx.maintenancePlan.create({
      data: { orgId: session.orgId, machineId: m.id, name: d.name, tasks: d.tasks, intervalDays: d.intervalDays ?? null, intervalRunHours: d.intervalRunHours !== undefined ? D(d.intervalRunHours) : null, estimatedMinutes: d.estimatedMinutes, startDate: d.startDate ? parseIsoDate(d.startDate)! : todayUtc(), lastDoneRunHours: hours, createdById: session.userId },
    });
    await recordAudit(tx, { orgId: session.orgId, branchId: m.workCentre.branchId, actorUserId: session.userId, entityType: "maintenance_plan", entityId: row.id, action: "create", afterValue: { machine: m.code, name: d.name, intervalDays: d.intervalDays, intervalRunHours: d.intervalRunHours } });
    return row;
  });
  return (await listPlans(session, { machineId: m.id })).find((x) => x.id === p.id)!;
}

export async function updatePlan(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = z.object({ name: z.string().trim().min(1).max(120).optional(), tasks: z.string().trim().min(3).max(4000).optional(), intervalDays: z.number().int().min(1).max(3660).nullable().optional(), intervalRunHours: z.number().positive().nullable().optional(), estimatedMinutes: z.number().int().min(1).max(10080).optional(), isActive: z.boolean().optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  const p = await prisma.maintenancePlan.findFirst({ where: { orgId: session.orgId, id } });
  if (!p || !(await machineInScope(session, p.machineId))) throw new NotFoundError("Maintenance plan");
  const d = parsed.data;
  await prisma.$transaction(async (tx) => {
    await tx.maintenancePlan.update({ where: { id: p.id }, data: { ...d, ...(d.intervalRunHours !== undefined ? { intervalRunHours: d.intervalRunHours === null ? null : D(d.intervalRunHours) } : {}) } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "maintenance_plan", entityId: p.id, action: "update", afterValue: d });
  });
  return (await listPlans(session, { machineId: p.machineId })).find((x) => x.id === p.id)!;
}

/** Creates a preventive work order for every active plan due within `withinDays` that has none open. Idempotent. */
export async function generateDueWorkOrders(session: AuthenticatedSession, input: unknown = {}) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = z.object({ withinDays: z.number().int().min(0).max(90).default(14) }).strict().safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid request", parsed.error.issues);
  const horizon = new Date(todayUtc().getTime() + parsed.data.withinDays * DAY);
  const plans = (await listPlans(session)).filter((p) => p.isActive && p.nextDueDate && parseIsoDate(p.nextDueDate)! <= horizon);
  const created: string[] = [];
  for (const p of plans) {
    const open = await prisma.maintenanceWorkOrder.count({ where: { orgId: session.orgId, planId: p.id, status: { in: ["open", "scheduled", "in_progress"] } } });
    if (open) continue;
    const m = (await machineInScope(session, p.machine.id))!;
    try {
      const wo = await createWO(session, { machineId: m.id, branchId: m.workCentre.branchId, planId: p.id, kind: "preventive", title: `${p.name} — ${m.code}`, description: p.tasks, dueDate: parseIsoDate(p.nextDueDate!)!, priority: p.state === "overdue" ? "high" : "normal", clientRequestId: randomUUID() });
      created.push(wo.woNumber);
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") continue; // generated concurrently
      throw err;
    }
  }
  return { created };
}

// ---------------------------------------------------------------------------
// Work orders
// ---------------------------------------------------------------------------

async function createWO(session: AuthenticatedSession, d: { machineId: string; branchId: string; planId: string | null; kind: "preventive" | "corrective"; title: string; description: string | null; dueDate: Date | null; priority: string; clientRequestId: string; downtimeRecordId?: string | null; assignedToId?: string | null }) {
  return prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"mwo_number:" + session.orgId}))`;
    const last = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring(wo_number from '^MWO-([0-9]+)$')::int) AS n FROM maintenance_work_order WHERE org_id = ${session.orgId}::uuid`;
    const woNumber = `MWO-${String((last[0]?.n ?? 0) + 1).padStart(5, "0")}`;
    const wo = await tx.maintenanceWorkOrder.create({
      data: { orgId: session.orgId, branchId: d.branchId, woNumber, machineId: d.machineId, planId: d.planId, kind: d.kind, priority: d.priority, title: d.title, description: d.description, dueDate: d.dueDate, downtimeRecordId: d.downtimeRecordId ?? null, assignedToId: d.assignedToId ?? null, clientRequestId: d.clientRequestId, createdById: session.userId },
    });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "maintenance_work_order", entityId: wo.id, action: "create", afterValue: { woNumber, kind: d.kind, machineId: d.machineId } });
    return wo;
  });
}

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  machineId: z.string().uuid(),
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(1).max(4000).optional(),
  priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
  dueDate: dateSchema.optional(),
  // A corrective order can name the breakdown it fixes (an open or closed downtime record of the machine).
  downtimeRecordId: z.string().uuid().optional(),
  assignedToId: z.string().uuid().optional(),
}).strict();

/** A corrective work order (preventive ones come from plans). 201 new / 200 replayed. */
export async function createCorrectiveWorkOrder(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid work order", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.maintenanceWorkOrder.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.machineId !== d.machineId) throw new ConflictError("clientRequestId was already used for a different work order");
    return { workOrder: await getWorkOrder(session, prior.id), replayed: true };
  }
  const m = await machineInScope(session, d.machineId);
  if (!m) throw new NotFoundError("Machine");
  if (d.downtimeRecordId && !(await prisma.machineDowntimeRecord.findFirst({ where: { orgId: session.orgId, id: d.downtimeRecordId, machineId: m.id } }))) throw new ValidationError("downtimeRecordId is not a downtime record of this machine");
  if (d.assignedToId && !(await prisma.user.findFirst({ where: { orgId: session.orgId, id: d.assignedToId } }))) throw new ValidationError("assignedToId is not a user of this organization");
  const wo = await createWO(session, { machineId: m.id, branchId: m.workCentre.branchId, planId: null, kind: "corrective", title: d.title, description: d.description ?? null, dueDate: d.dueDate ? parseIsoDate(d.dueDate) : null, priority: d.priority, clientRequestId: d.clientRequestId, downtimeRecordId: d.downtimeRecordId ?? null, assignedToId: d.assignedToId ?? null });
  return { workOrder: await getWorkOrder(session, wo.id), replayed: false };
}

async function findWO(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.maintenanceWorkOrder.findFirst({ where: { orgId: session.orgId, id, ...(session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } }) }, include: { parts: { orderBy: { createdAt: "asc" } } } });
}

async function woView(w: NonNullable<Awaited<ReturnType<typeof findWO>>>) {
  const [machine, items, plan] = await Promise.all([
    prisma.machine.findUnique({ where: { id: w.machineId }, select: { id: true, code: true, name: true } }),
    prisma.item.findMany({ where: { id: { in: w.parts.map((p) => p.itemId) } }, select: { id: true, sku: true, name: true, uom: true } }),
    w.planId ? prisma.maintenancePlan.findUnique({ where: { id: w.planId }, select: { id: true, name: true } }) : null,
  ]);
  const item = new Map(items.map((i) => [i.id, i]));
  const partsCost = new Map<string, Prisma.Decimal>();
  for (const p of w.parts) if (p.unitCost && p.currency) partsCost.set(p.currency.trim(), (partsCost.get(p.currency.trim()) ?? ZERO).add(p.unitCost.mul(p.quantity)));
  const labour = w.labourRatePerHour && w.labourMinutes !== null ? w.labourRatePerHour.mul(w.labourMinutes).div(60).toDecimalPlaces(4) : null;
  const costs = new Map(partsCost);
  if (w.currency) {
    const c = w.currency.trim();
    costs.set(c, (costs.get(c) ?? ZERO).add(labour ?? 0).add(w.contractorCost ?? 0));
  }
  return {
    id: w.id, woNumber: w.woNumber, branchId: w.branchId, machine, plan, kind: w.kind, priority: w.priority, title: w.title, description: w.description, status: w.status,
    dueDate: w.dueDate ? isoDate(w.dueDate) : null, plannedStart: w.plannedStart, plannedEnd: w.plannedEnd, startedAt: w.startedAt, completedAt: w.completedAt,
    overdue: !!w.dueDate && !["completed", "cancelled"].includes(w.status) && w.dueDate < todayUtc(),
    downtimeRecordId: w.downtimeRecordId, failureCode: w.failureCode, rootCause: w.rootCause, resolution: w.resolution,
    labourMinutes: w.labourMinutes, currency: w.currency?.trim() ?? null, labourRatePerHour: w.labourRatePerHour?.toString() ?? null, labourCost: labour?.toString() ?? null, contractorCost: w.contractorCost?.toString() ?? null,
    parts: w.parts.map((p) => ({ id: p.id, item: item.get(p.itemId) ?? null, warehouseId: p.warehouseId, quantity: p.quantity.toString(), unitCost: p.unitCost?.toString() ?? null, currency: p.currency?.trim() ?? null, createdAt: p.createdAt })),
    totalCost: [...costs].map(([currency, amount]) => ({ currency, amount: amount.toString() })),
    cancelledReason: w.cancelledReason, createdAt: w.createdAt,
  };
}
export type WorkOrderView = Awaited<ReturnType<typeof woView>>;

export async function getWorkOrder(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "maintenance:read");
  const w = await findWO(session, id);
  if (!w) throw new NotFoundError("Work order");
  return woView(w);
}

export async function listWorkOrders(session: AuthenticatedSession, filter: { status?: string; machineId?: string; open?: boolean } = {}) {
  assertCapability(session.role, "maintenance:read");
  const rows = await prisma.maintenanceWorkOrder.findMany({
    where: { orgId: session.orgId, ...(session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } }), ...(filter.status ? { status: filter.status } : {}), ...(filter.open ? { status: { in: ["open", "scheduled", "in_progress"] } } : {}), ...(filter.machineId ? { machineId: filter.machineId } : {}) },
    include: { parts: true }, orderBy: [{ createdAt: "desc" }], take: 200,
  });
  return Promise.all(rows.map(woView));
}

async function change(session: AuthenticatedSession, id: string, from: string[], data: Prisma.MaintenanceWorkOrderUpdateManyMutationInput, audit: Record<string, unknown>, extra?: (tx: Prisma.TransactionClient, w: NonNullable<Awaited<ReturnType<typeof findWO>>>) => Promise<void>) {
  const w = await findWO(session, id);
  if (!w) throw new NotFoundError("Work order");
  if (!from.includes(w.status)) throw new ConflictError(`A ${w.status.replace("_", " ")} work order can't do that`);
  await prisma.$transaction(async (tx) => {
    const res = await tx.maintenanceWorkOrder.updateMany({ where: { id: w.id, status: w.status }, data: { ...data, updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This work order changed meanwhile -- reload");
    if (extra) await extra(tx, w);
    await recordAudit(tx, { orgId: session.orgId, branchId: w.branchId, actorUserId: session.userId, entityType: "maintenance_work_order", entityId: w.id, action: "transition", beforeValue: { status: w.status }, afterValue: audit });
  });
  return getWorkOrder(session, w.id);
}

/** Books a planned window (the scheduler keeps the machine free then), or clears it (back to open). */
export async function scheduleWorkOrder(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = z.object({ plannedStart: z.string().datetime({ offset: true }).nullable(), plannedEnd: z.string().datetime({ offset: true }).nullable() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Give plannedStart and plannedEnd (or both null)", parsed.error.issues);
  const { plannedStart, plannedEnd } = parsed.data;
  if ((plannedStart === null) !== (plannedEnd === null)) throw new ValidationError("Give both plannedStart and plannedEnd, or neither");
  if (plannedStart && new Date(plannedEnd!) <= new Date(plannedStart)) throw new ValidationError("The end must be after the start");
  return change(session, id, ["open", "scheduled"], plannedStart ? { status: "scheduled", plannedStart: new Date(plannedStart), plannedEnd: new Date(plannedEnd!) } : { status: "open", plannedStart: null, plannedEnd: null }, { status: plannedStart ? "scheduled" : "open", plannedStart, plannedEnd });
}

/** Work begins: the machine goes down with a downtime record unless it already has an open one. */
export async function startWorkOrder(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "maintenance:execute");
  const w = await findWO(session, id);
  if (!w) throw new NotFoundError("Work order");
  return change(session, id, ["open", "scheduled"], { status: "in_progress", startedAt: new Date() }, { status: "in_progress" }, async (tx) => {
    const open = await tx.machineDowntimeRecord.findFirst({ where: { machineId: w.machineId, endedAt: null } });
    if (open) {
      if (!w.downtimeRecordId) await tx.maintenanceWorkOrder.update({ where: { id: w.id }, data: { downtimeRecordId: open.id } });
      return;
    }
    const rec = await tx.machineDowntimeRecord.create({ data: { orgId: session.orgId, machineId: w.machineId, category: w.kind === "preventive" ? "planned_maintenance" : "breakdown", reason: `${w.woNumber}: ${w.title}`.slice(0, 500), loggedById: session.userId } });
    await tx.machine.update({ where: { id: w.machineId }, data: { status: "down" } });
    await tx.maintenanceWorkOrder.update({ where: { id: w.id }, data: { downtimeRecordId: rec.id } });
  });
}

const completeSchema = z.object({
  resolution: z.string().trim().min(3).max(4000),
  failureCode: z.string().trim().min(1).max(40).optional(),
  rootCause: z.string().trim().min(3).max(2000).optional(),
  labourMinutes: z.number().int().min(0).max(100000).optional(),
  currency: z.string().trim().toUpperCase().length(3).optional(),
  labourRatePerHour: money.optional(),
  contractorCost: money.optional(),
}).strict().refine((d) => (d.labourRatePerHour === undefined && d.contractorCost === undefined) || d.currency, "Give the currency of the labour rate / contractor cost");

/** Done: closes the downtime it opened (or the breakdown it fixed), frees the machine, moves the plan on. */
export async function completeWorkOrder(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "maintenance:execute");
  const parsed = completeSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid completion", parsed.error.issues);
  const d = parsed.data;
  if (d.currency) {
    const cur = await prisma.currency.findUnique({ where: { code: d.currency } });
    if (!cur) throw new ValidationError(`Unknown currency "${d.currency}"`);
    for (const v of [d.labourRatePerHour, d.contractorCost]) if (v !== undefined && !fitsCurrency(v, Math.max(cur.decimals, 4))) throw new ValidationError("Too many decimal places");
  }
  const w = await findWO(session, id);
  if (!w) throw new NotFoundError("Work order");
  const hours = await runHours(w.machineId);
  const now = new Date();
  return change(session, id, ["in_progress"], {
    status: "completed", completedAt: now, completedById: session.userId, resolution: d.resolution, failureCode: d.failureCode ?? null, rootCause: d.rootCause ?? null,
    labourMinutes: d.labourMinutes ?? null, currency: d.currency ?? null, labourRatePerHour: d.labourRatePerHour !== undefined ? D(d.labourRatePerHour) : null, contractorCost: d.contractorCost !== undefined ? D(d.contractorCost) : null,
  }, { status: "completed" }, async (tx) => {
    const dt = w.downtimeRecordId ? await tx.machineDowntimeRecord.findUnique({ where: { id: w.downtimeRecordId } }) : null;
    if (dt && !dt.endedAt) {
      await tx.machineDowntimeRecord.update({ where: { id: dt.id }, data: { endedAt: now } });
      await tx.machine.update({ where: { id: w.machineId }, data: { status: "available" } });
    }
    if (w.planId) await tx.maintenancePlan.update({ where: { id: w.planId }, data: { lastDoneOn: todayUtc(), lastDoneRunHours: hours } });
  });
}

export async function cancelWorkOrder(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "maintenance:manage");
  const parsed = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Give a reason of at least 5 characters", parsed.error.issues);
  return change(session, id, ["open", "scheduled"], { status: "cancelled", cancelledReason: parsed.data.reason, plannedStart: null, plannedEnd: null }, { status: "cancelled", reason: parsed.data.reason });
}

/** Issues a spare part from a warehouse to the work order, through stock-core. 201 new / 200 replayed. */
export async function issuePart(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "maintenance:execute");
  const parsed = z.object({ clientRequestId: z.string().uuid(), itemId: z.string().uuid(), warehouseId: z.string().uuid(), quantity: z.number().finite().positive().max(1e9) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid part issue", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.maintenancePartIssue.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) return { workOrder: await getWorkOrder(session, prior.workOrderId), replayed: true };
  const w = await findWO(session, id);
  if (!w) throw new NotFoundError("Work order");
  if (!["open", "scheduled", "in_progress"].includes(w.status)) throw new ConflictError(`Parts can't be issued to a ${w.status} work order`);
  const wh = await prisma.warehouse.findFirst({ where: { orgId: session.orgId, id: d.warehouseId } });
  if (!wh) throw new NotFoundError("Warehouse");
  assertBranchAccess(session, wh.branchId);
  const item = await prisma.item.findFirst({ where: { orgId: session.orgId, id: d.itemId } });
  if (!item) throw new NotFoundError("Item");
  if (!["spare_part", "consumable", "raw_material"].includes(item.itemType)) throw new ValidationError(`${item.sku} can't be issued to maintenance`);
  await postMovement(session, {
    warehouse: { id: wh.id, branchId: wh.branchId }, itemId: item.id, movementType: "maintenance_issue", quantity: D(d.quantity).neg(), unitCost: null, currency: null,
    referenceType: "maintenance_work_order", referenceId: w.id, reason: `${w.woNumber}: ${w.title}`.slice(0, 500), clientRequestId: d.clientRequestId,
    afterInsert: async (tx, mv) => {
      const cost = mv.unitCost === null || mv.unitCost === undefined ? null : D(mv.unitCost as string);
      await tx.maintenancePartIssue.create({ data: { orgId: session.orgId, workOrderId: w.id, itemId: item.id, warehouseId: wh.id, quantity: D(d.quantity), stockMovementId: mv.id, unitCost: cost, currency: mv.currency, clientRequestId: d.clientRequestId, createdById: session.userId } });
      await recordAudit(tx, { orgId: session.orgId, branchId: w.branchId, actorUserId: session.userId, entityType: "maintenance_work_order", entityId: w.id, action: "update", afterValue: { partIssued: item.sku, quantity: String(d.quantity) } });
    },
  });
  return { workOrder: await getWorkOrder(session, w.id), replayed: false };
}

// ---------------------------------------------------------------------------
// KPIs
// ---------------------------------------------------------------------------

/**
 * Per machine over [from, to): breakdowns, MTTR, MTBF, availability against the calendar, preventive
 * compliance, cost per currency. Operating time = calendar working time minus all downtime in it. Any measure
 * without a basis (no working time, no failures) is null, not 0.
 */
export async function getMaintenanceKpis(session: AuthenticatedSession, filter: { branchId?: string; from?: string; to?: string } = {}) {
  assertCapability(session.role, "maintenance:read");
  const branchId = filter.branchId ?? (session.branchIds[0] as string | undefined);
  if (!branchId) throw new ValidationError("branchId is required");
  assertBranchAccess(session, branchId);
  const to = filter.to ? parseIsoDate(filter.to) : new Date(todayUtc().getTime() + DAY);
  const from = filter.from ? parseIsoDate(filter.from) : new Date(to!.getTime() - 90 * DAY);
  if (!from || !to || from >= to) throw new ValidationError("from must be before to (YYYY-MM-DD)");
  const end = Math.min(to.getTime(), Date.now());
  const machines = await prisma.machine.findMany({ where: { orgId: session.orgId, workCentre: { branchId } }, select: { id: true, code: true, name: true, workCentreId: true } });
  const cal = await loadBranchCalendar(session.orgId, branchId, from, new Date(end));
  const downtime = await prisma.machineDowntimeRecord.findMany({ where: { orgId: session.orgId, machineId: { in: machines.map((m) => m.id) }, startedAt: { lt: new Date(end) }, OR: [{ endedAt: null }, { endedAt: { gt: from } }] } });
  const wos = await prisma.maintenanceWorkOrder.findMany({ where: { orgId: session.orgId, branchId, OR: [{ dueDate: { gte: from, lt: to } }, { completedAt: { gte: from, lt: to } }] }, include: { parts: true } });
  return {
    branchId, from: isoDate(from), to: isoDate(to),
    machines: machines.map((m) => {
      const planned = machineWindows(cal, m, from.getTime(), end, { includeMaintenance: false });
      const dts = downtime.filter((x) => x.machineId === m.id);
      const clip = (x: (typeof dts)[number]) => [Math.max(x.startedAt.getTime(), from.getTime()), Math.min((x.endedAt ?? new Date(end)).getTime(), end)] as [number, number];
      const plannedMin = totalMinutes(planned);
      const operating = plannedMin ? totalMinutes(subtract(planned, dts.map(clip))) : 0;
      const breakdowns = dts.filter((x) => x.category === "breakdown");
      const repairMin = breakdowns.reduce((t, x) => t + (clip(x)[1] - clip(x)[0]) / 60_000, 0);
      const pm = wos.filter((w) => w.machineId === m.id && w.kind === "preventive" && w.dueDate && w.dueDate >= from && w.dueDate < to);
      const onTime = pm.filter((w) => w.completedAt && w.dueDate && w.completedAt.getTime() < w.dueDate.getTime() + DAY).length;
      const cost = new Map<string, Prisma.Decimal>();
      for (const w of wos.filter((x) => x.machineId === m.id && x.completedAt && x.completedAt >= from && x.completedAt < to)) {
        for (const p of w.parts) if (p.unitCost && p.currency) cost.set(p.currency.trim(), (cost.get(p.currency.trim()) ?? ZERO).add(p.unitCost.mul(p.quantity)));
        if (w.currency) cost.set(w.currency.trim(), (cost.get(w.currency.trim()) ?? ZERO).add(w.labourRatePerHour && w.labourMinutes ? w.labourRatePerHour.mul(w.labourMinutes).div(60) : 0).add(w.contractorCost ?? 0));
      }
      const round1 = (n: number) => Math.round(n * 10) / 10;
      return {
        machine: { id: m.id, code: m.code, name: m.name },
        plannedHours: round1(plannedMin / 60), operatingHours: round1(operating / 60),
        availabilityPercent: plannedMin ? round1((operating / plannedMin) * 100) : null,
        breakdowns: breakdowns.length,
        mttrHours: breakdowns.length ? round1(repairMin / breakdowns.length / 60) : null,
        mtbfHours: breakdowns.length && plannedMin ? round1(operating / breakdowns.length / 60) : null,
        preventiveDue: pm.length, preventiveOnTime: onTime, compliancePercent: pm.length ? round1((onTime / pm.length) * 100) : null,
        cost: [...cost].map(([currency, amount]) => ({ currency, amount: amount.toDecimalPlaces(2).toString() })),
      };
    }),
  };
}
export type MaintenanceKpis = Awaited<ReturnType<typeof getMaintenanceKpis>>;
