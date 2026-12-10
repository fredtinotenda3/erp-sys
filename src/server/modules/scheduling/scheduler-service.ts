// Finite-capacity scheduling and sequencing (migration 20261214100000). See docs/SCHEDULING.md.
//
// One run schedules a branch's open jobs (planned, released, in progress) forward from a start instant over a
// horizon, against REAL capacity: each machine's working windows from the production calendar (shifts minus
// holidays / shutdowns minus planned maintenance), one operation at a time per machine.
//
//  1. Sequence the jobs by a rule: due date (planned end; earliest first, then priority), priority (urgent ..
//     low, then due date) or shortest total work first. "Group by product" then pulls later jobs for the same
//     product up behind the first one, so they run as a campaign and share setups.
//  2. For each job, its product's ACTIVE routing gives the operations in order. Quantity = planned quantity
//     less good output already recorded. Each operation takes setup + run minutes per unit x quantity.
//  3. Each operation goes on the machine of its work centre that finishes it earliest, starting no earlier than
//     the previous operation's end and the machine's previous booking. Work pauses at a shift's end and resumes
//     in the next window. If the machine's previous booking was the same product's same operation, the setup
//     is skipped (changeover saved).
//  4. A job that can't fit inside the horizon, has no active routing, or needs a work centre with no usable
//     machine is listed as unscheduled with the reason -- never half-scheduled.
// Machines that are down / under maintenance / retired now, or have open downtime, are left out of the run:
// when a machine becomes unavailable, run the scheduler again and compare with the published schedule.
// Results are immutable. Publishing makes a run the branch's dispatch list (the previous one is superseded).
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, ZERO } from "../receivables/ar-math";
import { loadBranchCalendar, machineWindows, place, type Interval } from "./calendar";
import { loadShopfloor } from "../production/shopfloor-data";
import { jobTotals } from "../production/shopfloor-math";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const MIN = 60_000;
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, normal: 2, low: 3 };

const runSchema = z.object({
  branchId: z.string().uuid(),
  rule: z.enum(["due_date", "priority", "shortest"]).default("due_date"),
  groupByProduct: z.boolean().default(false),
  start: z.string().datetime({ offset: true }).optional(),
  horizonDays: z.number().int().min(1).max(120).default(28),
}).strict();

interface PlannedOp { jobId: string; routingOperationId: string; seq: number; name: string; workCentreId: string; machineId: string; quantity: Prisma.Decimal; start: number; end: number; setupMinutes: number; runMinutes: number; changeoverSaved: boolean; jobSequence: number }

/** Runs the scheduler and stores the result as a draft schedule. */
export async function runScheduler(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "schedule:manage");
  const parsed = runSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid scheduling request", parsed.error.issues);
  const d = parsed.data;
  assertBranchAccess(session, d.branchId);
  const startMs = Math.ceil((d.start ? new Date(d.start).getTime() : Date.now()) / MIN) * MIN;
  const endMs = startMs + d.horizonDays * 86_400_000;

  const jobs = await prisma.productionJob.findMany({
    where: { orgId: session.orgId, branchId: d.branchId, status: { in: ["planned", "released", "in_progress"] } },
    select: { id: true, jobNumber: true, productItemId: true, plannedQty: true, plannedEnd: true, priority: true },
  });
  // Good output so far, as the shop floor counts it (what left the last stage; reclassified units excluded).
  const goodOf = new Map<string, Prisma.Decimal>();
  for (const j of jobs) {
    const sf = await loadShopfloor(prisma, session.orgId, j.id);
    goodOf.set(j.id, D(jobTotals(sf.stages, sf.outputs).effectiveGood));
  }
  const routings = await prisma.routing.findMany({ where: { orgId: session.orgId, status: "active", productItemId: { in: [...new Set(jobs.map((j) => j.productItemId))] } }, include: { operations: true } });
  const routingOf = new Map(routings.map((r) => [r.productItemId, [...r.operations].sort((a, b) => a.seq - b.seq)]));
  const machines = await prisma.machine.findMany({
    where: { orgId: session.orgId, isActive: true, status: { notIn: ["down", "maintenance", "retired"] }, workCentre: { branchId: d.branchId } },
    select: { id: true, code: true, workCentreId: true },
  });
  const openDowntime = new Set((await prisma.machineDowntimeRecord.findMany({ where: { orgId: session.orgId, endedAt: null, machineId: { in: machines.map((m) => m.id) } }, select: { machineId: true } })).map((x) => x.machineId));
  const usable = machines.filter((m) => !openDowntime.has(m.id));
  const cal = await loadBranchCalendar(session.orgId, d.branchId, new Date(startMs), new Date(endMs));
  const windows = new Map<string, Interval[]>(usable.map((m) => [m.id, machineWindows(cal, m, startMs, endMs)]));

  const unscheduled: { jobId: string; jobNumber: string; reason: string }[] = [];
  type Cand = { job: (typeof jobs)[number]; qty: Prisma.Decimal; ops: NonNullable<ReturnType<typeof routingOf.get>>; work: number; due: number };
  const cands: Cand[] = [];
  for (const j of jobs) {
    const qty = Prisma.Decimal.max(j.plannedQty.sub(goodOf.get(j.id) ?? ZERO), ZERO);
    if (qty.isZero()) continue; // nothing left to make
    const ops = routingOf.get(j.productItemId);
    if (!ops?.length) { unscheduled.push({ jobId: j.id, jobNumber: j.jobNumber, reason: "The product has no active routing" }); continue; }
    const work = ops.reduce((t, o) => t + o.setupMinutes + Math.ceil(o.runMinutesPerUnit.mul(qty).toNumber()), 0);
    cands.push({ job: j, qty, ops, work, due: j.plannedEnd ? j.plannedEnd.getTime() + 86_400_000 - 1 : Number.POSITIVE_INFINITY });
  }
  const byRule = (a: Cand, b: Cand) =>
    d.rule === "priority" ? (PRIORITY_RANK[a.job.priority]! - PRIORITY_RANK[b.job.priority]!) || (a.due - b.due) || a.job.jobNumber.localeCompare(b.job.jobNumber)
    : d.rule === "shortest" ? (a.work - b.work) || (a.due - b.due) || a.job.jobNumber.localeCompare(b.job.jobNumber)
    : (a.due - b.due) || (PRIORITY_RANK[a.job.priority]! - PRIORITY_RANK[b.job.priority]!) || a.job.jobNumber.localeCompare(b.job.jobNumber);
  let order = [...cands].sort(byRule);
  if (d.groupByProduct) {
    const out: Cand[] = [];
    const seen = new Set<string>();
    for (const c of order) {
      if (seen.has(c.job.productItemId)) continue;
      seen.add(c.job.productItemId);
      out.push(...order.filter((x) => x.job.productItemId === c.job.productItemId));
    }
    order = out;
  }

  // Machine state: when it is next free, and what it last ran (for changeovers).
  const freeAt = new Map<string, number>(usable.map((m) => [m.id, startMs]));
  const lastOp = new Map<string, string>();
  const planned: PlannedOp[] = [];
  let seqNo = 0;
  for (const c of order) {
    const tryFree = new Map(freeAt);
    const tryLast = new Map(lastOp);
    const ops: PlannedOp[] = [];
    let ready = startMs;
    let failed: string | null = null;
    for (const o of c.ops) {
      const candidates = usable.filter((m) => m.workCentreId === o.workCentreId);
      if (!candidates.length) { failed = `No available machine in the work centre for "${o.name}"`; break; }
      const run = Math.ceil(o.runMinutesPerUnit.mul(c.qty).toNumber());
      let best: { m: (typeof usable)[number]; start: number; end: number; setup: number; saved: boolean } | null = null;
      for (const m of candidates) {
        const saved = tryLast.get(m.id) === o.id && o.setupMinutes > 0;
        const setup = saved ? 0 : o.setupMinutes;
        const slot = place(windows.get(m.id)!, Math.max(ready, tryFree.get(m.id)!), setup + run);
        if (slot && (!best || slot.end < best.end)) best = { m, start: slot.start, end: slot.end, setup, saved };
      }
      if (!best) { failed = `"${o.name}" doesn't fit in the ${d.horizonDays}-day horizon`; break; }
      ops.push({ jobId: c.job.id, routingOperationId: o.id, seq: o.seq, name: o.name, workCentreId: o.workCentreId, machineId: best.m.id, quantity: c.qty, start: best.start, end: best.end, setupMinutes: best.setup, runMinutes: run, changeoverSaved: best.saved, jobSequence: 0 });
      tryFree.set(best.m.id, best.end);
      tryLast.set(best.m.id, o.id);
      ready = best.end;
    }
    if (failed) { unscheduled.push({ jobId: c.job.id, jobNumber: c.job.jobNumber, reason: failed }); continue; }
    seqNo += 1;
    for (const p of ops) planned.push({ ...p, jobSequence: seqNo });
    for (const [k, v] of tryFree) freeAt.set(k, v);
    for (const [k, v] of tryLast) lastOp.set(k, v);
  }

  const id = await prisma.$transaction(async (tx) => {
    const s = await tx.productionSchedule.create({ data: { orgId: session.orgId, branchId: d.branchId, rule: d.rule, groupByProduct: d.groupByProduct, horizonStart: new Date(startMs), horizonEnd: new Date(endMs), unscheduled, createdById: session.userId } });
    if (planned.length) {
      await tx.scheduleOperation.createMany({
        data: planned.map((p) => ({ orgId: session.orgId, scheduleId: s.id, jobId: p.jobId, routingOperationId: p.routingOperationId, seq: p.seq, operationName: p.name, workCentreId: p.workCentreId, machineId: p.machineId, quantity: p.quantity, plannedStart: new Date(p.start), plannedEnd: new Date(p.end), setupMinutes: p.setupMinutes, runMinutes: p.runMinutes, changeoverSaved: p.changeoverSaved, jobSequence: p.jobSequence })),
      });
    }
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "production_schedule", entityId: s.id, action: "create", afterValue: { rule: d.rule, groupByProduct: d.groupByProduct, scheduledJobs: seqNo, unscheduled: unscheduled.length, operations: planned.length } });
    return s.id;
  });
  return getSchedule(session, id);
}

async function findSchedule(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  const s = await prisma.productionSchedule.findFirst({ where: { orgId: session.orgId, id }, include: { operations: { orderBy: [{ plannedStart: "asc" }] } } });
  if (s && session.role !== "OWNER_ADMIN" && !session.branchIds.includes(s.branchId)) return null;
  return s;
}

export async function getSchedule(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "schedule:read");
  const s = await findSchedule(session, id);
  if (!s) throw new NotFoundError("Schedule");
  const jobIds = [...new Set(s.operations.map((o) => o.jobId))];
  const [jobs, machines, published] = await Promise.all([
    prisma.productionJob.findMany({ where: { id: { in: jobIds } }, select: { id: true, jobNumber: true, plannedEnd: true, priority: true, productItem: { select: { sku: true, name: true } } } }),
    prisma.machine.findMany({ where: { id: { in: [...new Set(s.operations.map((o) => o.machineId))] } }, select: { id: true, code: true, name: true } }),
    s.status === "draft" ? prisma.productionSchedule.findFirst({ where: { orgId: session.orgId, branchId: s.branchId, status: "published" }, include: { operations: { select: { jobId: true, plannedEnd: true } } } }) : null,
  ]);
  const job = new Map(jobs.map((j) => [j.id, j]));
  const mach = new Map(machines.map((m) => [m.id, m]));
  const prevEnd = new Map<string, number>();
  for (const o of published?.operations ?? []) prevEnd.set(o.jobId, Math.max(prevEnd.get(o.jobId) ?? 0, o.plannedEnd.getTime()));
  const jobRows = jobIds.map((jid) => {
    const ops = s.operations.filter((o) => o.jobId === jid);
    const end = Math.max(...ops.map((o) => o.plannedEnd.getTime()));
    const j = job.get(jid)!;
    const due = j.plannedEnd ? j.plannedEnd.getTime() + 86_400_000 - 1 : null;
    return {
      jobId: jid, jobNumber: j.jobNumber, product: j.productItem, priority: j.priority, sequence: ops[0]!.jobSequence, dueDate: j.plannedEnd ? isoDate(j.plannedEnd) : null,
      start: new Date(Math.min(...ops.map((o) => o.plannedStart.getTime()))), end: new Date(end), late: due !== null && end > due,
      lateByHours: due !== null && end > due ? Math.round((end - due) / 3_600_000) : 0,
      previousPublishedEnd: prevEnd.has(jid) ? new Date(prevEnd.get(jid)!) : null,
    };
  }).sort((a, b) => a.sequence - b.sequence);
  return {
    id: s.id, branchId: s.branchId, status: s.status, rule: s.rule, groupByProduct: s.groupByProduct, horizonStart: s.horizonStart, horizonEnd: s.horizonEnd,
    createdAt: s.createdAt, publishedAt: s.publishedAt, unscheduled: s.unscheduled as { jobId: string; jobNumber: string; reason: string }[],
    summary: {
      jobs: jobRows.length, late: jobRows.filter((j) => j.late).length, operations: s.operations.length,
      changeoversSaved: s.operations.filter((o) => o.changeoverSaved).length, setupMinutes: s.operations.reduce((t, o) => t + o.setupMinutes, 0), runMinutes: s.operations.reduce((t, o) => t + o.runMinutes, 0),
    },
    jobs: jobRows,
    operations: s.operations.map((o) => ({
      id: o.id, jobId: o.jobId, jobNumber: job.get(o.jobId)?.jobNumber ?? "?", seq: o.seq, operationName: o.operationName, machine: mach.get(o.machineId) ?? { id: o.machineId, code: "?", name: "?" },
      quantity: o.quantity.toString(), plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, setupMinutes: o.setupMinutes, runMinutes: o.runMinutes, changeoverSaved: o.changeoverSaved,
    })),
  };
}
export type ScheduleView = Awaited<ReturnType<typeof getSchedule>>;

export async function listSchedules(session: AuthenticatedSession, filter: { branchId?: string } = {}) {
  assertCapability(session.role, "schedule:read");
  if (filter.branchId) assertBranchAccess(session, filter.branchId);
  const rows = await prisma.productionSchedule.findMany({
    where: { orgId: session.orgId, ...(filter.branchId ? { branchId: filter.branchId } : session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } }) },
    include: { _count: { select: { operations: true } } }, orderBy: { createdAt: "desc" }, take: 50,
  });
  return rows.map((s) => ({ id: s.id, branchId: s.branchId, status: s.status, rule: s.rule, groupByProduct: s.groupByProduct, horizonStart: s.horizonStart, horizonEnd: s.horizonEnd, createdAt: s.createdAt, publishedAt: s.publishedAt, operations: s._count.operations, unscheduled: (s.unscheduled as unknown[]).length }));
}

export async function publishSchedule(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "schedule:manage");
  const s = await findSchedule(session, id);
  if (!s) throw new NotFoundError("Schedule");
  if (s.status === "published") return getSchedule(session, s.id);
  if (s.status !== "draft") throw new ConflictError("A superseded schedule can't be published -- run the scheduler again");
  await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"schedule:" + s.branchId}))`;
    await tx.productionSchedule.updateMany({ where: { branchId: s.branchId, status: "published" }, data: { status: "superseded" } });
    await tx.productionSchedule.update({ where: { id: s.id }, data: { status: "published", publishedById: session.userId, publishedAt: new Date() } });
    await recordAudit(tx, { orgId: session.orgId, branchId: s.branchId, actorUserId: session.userId, entityType: "production_schedule", entityId: s.id, action: "transition", beforeValue: { status: "draft" }, afterValue: { status: "published" } });
  });
  return getSchedule(session, s.id);
}

export async function deleteDraftSchedule(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "schedule:manage");
  const s = await findSchedule(session, id);
  if (!s) throw new NotFoundError("Schedule");
  if (s.status !== "draft") throw new ConflictError("Only a draft schedule can be deleted");
  await prisma.productionSchedule.delete({ where: { id: s.id } });
  return { deleted: true };
}

/** The published schedule's operations on one machine (the machine's dispatch list), from now on. */
export async function getMachineDispatchList(session: AuthenticatedSession, machineId: string) {
  assertCapability(session.role, "schedule:read");
  if (!z.string().uuid().safeParse(machineId).success) throw new NotFoundError("Machine");
  const m = await prisma.machine.findFirst({ where: { orgId: session.orgId, id: machineId }, include: { workCentre: { select: { branchId: true } } } });
  if (!m) throw new NotFoundError("Machine");
  assertBranchAccess(session, m.workCentre.branchId);
  const s = await prisma.productionSchedule.findFirst({ where: { orgId: session.orgId, branchId: m.workCentre.branchId, status: "published" } });
  if (!s) return { machine: { id: m.id, code: m.code, name: m.name }, scheduleId: null, operations: [] };
  const ops = await prisma.scheduleOperation.findMany({ where: { scheduleId: s.id, machineId, plannedEnd: { gte: new Date() } }, orderBy: { plannedStart: "asc" } });
  const jobs = new Map((await prisma.productionJob.findMany({ where: { id: { in: ops.map((o) => o.jobId) } }, select: { id: true, jobNumber: true, status: true } })).map((j) => [j.id, j]));
  return {
    machine: { id: m.id, code: m.code, name: m.name }, scheduleId: s.id,
    operations: ops.map((o) => ({ jobId: o.jobId, jobNumber: jobs.get(o.jobId)?.jobNumber ?? "?", jobStatus: jobs.get(o.jobId)?.status ?? null, operationName: o.operationName, quantity: o.quantity.toString(), plannedStart: o.plannedStart, plannedEnd: o.plannedEnd, setupMinutes: o.setupMinutes, runMinutes: o.runMinutes })),
  };
}
