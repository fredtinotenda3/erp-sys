// OEE and production monitoring. See docs/OEE_MONITORING.md.
//
// OEE per machine over a period, built only from recorded facts:
//   Planned production time = the machine's working windows from the production calendar (shifts minus
//                             holidays / shutdowns), minus PLANNED-MAINTENANCE downtime actually recorded.
//   Unplanned stop time     = every other downtime category (breakdown, changeover, no material, no operator,
//                             other), counted only where it falls inside planned production time.
//   Operating time          = planned production time - unplanned stop time.
//   Availability            = operating / planned.
//   Performance             = ideal minutes for the units counted / operating time. Ideal minutes per unit
//                             come from the job stage's expected run minutes / planned quantity, else the
//                             product's active routing for the machine's work centre.
//   Quality                 = first-pass good / (good + scrap + rework) of the units counted.
//   OEE                     = availability x performance x quality.
// Units count against a machine when the output was recorded on a job stage assigned to it. Output on a stage
// with no machine is attributed to a machine only when that job's machine-time records in the period are all on
// that one machine -- and the result is flagged "allocated".
// Nothing is guessed: no shifts -> no planned time -> availability null (performance then falls back to the run
// minutes operators recorded, and says so); any counted unit without an ideal rate -> performance null.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { NotFoundError, ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { loadBranchCalendar, localToUtc, machineWindows, merge, subtract, totalMinutes, tzOffsetMs, type Interval } from "./calendar";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const MIN = 60_000;
const DAY = 86_400_000;
const r1 = (x: number) => Math.round(x * 10) / 10;
const pct = (x: number | null) => (x === null || !Number.isFinite(x) ? null : r1(x * 100));
const overlap = (xs: Interval[], cut: Interval[]) => totalMinutes(xs) - totalMinutes(subtract(xs, cut));

const periodSchema = z.object({
  branchId: z.string().uuid(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  machineId: z.string().uuid().optional(),
}).strict();

async function branchTz(branchId: string) {
  return (await prisma.branchCalendar.findUnique({ where: { branchId } }))?.timeZone ?? "UTC";
}
const localDay = (tz: string, iso: string, plusDays = 0) => {
  const [y, m, d] = iso.split("-").map(Number) as [number, number, number];
  return localToUtc(tz, y, m - 1, d + plusDays, 0);
};

interface Counted { good: Prisma.Decimal; scrap: Prisma.Decimal; rework: Prisma.Decimal; idealMinutes: number; unitsWithoutIdeal: Prisma.Decimal; allocated: boolean }

/** OEE for each active machine of a branch (or one machine) over local dates [from, to] inclusive. */
export async function getOee(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "schedule:read");
  const parsed = periodSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Choose a branch and a period", parsed.error.issues);
  const { branchId, machineId } = parsed.data;
  assertBranchAccess(session, branchId);
  const tz = await branchTz(branchId);
  const from = localDay(tz, parsed.data.from);
  const toEnd = localDay(tz, parsed.data.to, 1);
  if (!(toEnd > from)) throw new ValidationError("The period ends before it starts");
  if (toEnd - from > 93 * DAY) throw new ValidationError("Choose a period of at most 93 days");
  const now = Date.now();
  if (from >= now) throw new ValidationError("The period hasn't started yet");
  const to = Math.min(toEnd, now);

  const machines = await prisma.machine.findMany({
    where: { orgId: session.orgId, isActive: true, workCentre: { branchId }, ...(machineId ? { id: machineId } : {}) },
    include: { workCentre: { select: { id: true, code: true, name: true } } }, orderBy: [{ workCentre: { code: "asc" } }, { code: "asc" }],
  });
  if (machineId && machines.length === 0) throw new NotFoundError("Machine");
  const ids = machines.map((m) => m.id);
  const [cal, downtime, timeRecords] = await Promise.all([
    loadBranchCalendar(session.orgId, branchId, new Date(from), new Date(to)),
    prisma.machineDowntimeRecord.findMany({ where: { orgId: session.orgId, machineId: { in: ids }, startedAt: { lt: new Date(to) }, OR: [{ endedAt: null }, { endedAt: { gt: new Date(from) } }] } }),
    prisma.machineTimeRecord.findMany({ where: { orgId: session.orgId, recordedAt: { gte: new Date(from), lt: new Date(to) }, job: { branchId } }, select: { jobId: true, machineId: true, runMinutes: true, setupMinutes: true } }),
  ]);

  // Output in the period, with the stage and job that ideal rates and attribution need.
  const outputs = await prisma.productionOutput.findMany({
    where: { orgId: session.orgId, void: null, recordedAt: { gte: new Date(from), lt: new Date(to) }, job: { branchId } },
    include: { jobStage: { select: { machineId: true, workCentreId: true, expectedRunMinutes: true } }, job: { select: { id: true, plannedQty: true, productItemId: true } } },
  });
  const machinesOfJob = new Map<string, Set<string>>();
  for (const t of timeRecords) (machinesOfJob.get(t.jobId) ?? machinesOfJob.set(t.jobId, new Set()).get(t.jobId)!).add(t.machineId);
  const byId = new Map(machines.map((m) => [m.id, m]));
  const routingOps = await prisma.routingOperation.findMany({
    where: { orgId: session.orgId, routing: { status: "active", productItemId: { in: [...new Set(outputs.map((o) => o.job.productItemId))] } } },
    select: { workCentreId: true, runMinutesPerUnit: true, routing: { select: { productItemId: true } } },
  });
  const routingRate = (product: string, wc: string) => routingOps.find((r) => r.routing.productItemId === product && r.workCentreId === wc)?.runMinutesPerUnit ?? null;

  const counted = new Map<string, Counted>();
  let unattributed = D(0);
  for (const o of outputs) {
    let mid = o.jobStage?.machineId ?? null;
    let allocated = false;
    if (!mid) {
      const set = machinesOfJob.get(o.jobId);
      if (set && set.size === 1) { mid = [...set][0]!; allocated = true; }
    }
    const units = o.goodQty.add(o.scrapQty).add(o.reworkQty);
    if (!mid || !byId.has(mid)) { if (!mid) unattributed = unattributed.add(units); continue; }
    const m = byId.get(mid)!;
    const c = counted.get(mid) ?? { good: D(0), scrap: D(0), rework: D(0), idealMinutes: 0, unitsWithoutIdeal: D(0), allocated: false };
    c.good = c.good.add(o.goodQty); c.scrap = c.scrap.add(o.scrapQty); c.rework = c.rework.add(o.reworkQty); c.allocated ||= allocated;
    const stageRate = o.jobStage?.expectedRunMinutes && o.job.plannedQty.gt(0) ? D(o.jobStage.expectedRunMinutes).div(o.job.plannedQty) : null;
    const rate = stageRate ?? routingRate(o.job.productItemId, m.workCentreId);
    if (rate === null) c.unitsWithoutIdeal = c.unitsWithoutIdeal.add(units);
    else c.idealMinutes += D(rate).mul(units).toNumber();
    counted.set(mid, c);
  }

  const rows = machines.map((m) => {
    const windows = machineWindows(cal, m, from, to, { includeMaintenance: false });
    const dts = downtime.filter((d) => d.machineId === m.id).map((d) => ({ cat: d.category, iv: [Math.max(d.startedAt.getTime(), from), Math.min(d.endedAt?.getTime() ?? now, to)] as Interval })).filter((d) => d.iv[1] > d.iv[0]);
    const plannedMaint = merge(dts.filter((d) => d.cat === "planned_maintenance").map((d) => d.iv));
    const unplannedIv = merge(dts.filter((d) => d.cat !== "planned_maintenance").map((d) => d.iv));
    const calendarMinutes = totalMinutes(windows);
    const hasCalendar = cal.shifts.length > 0;
    const plannedWindows = subtract(windows, plannedMaint);
    const planned = hasCalendar ? totalMinutes(plannedWindows) : null;
    const unplanned = hasCalendar ? overlap(plannedWindows, unplannedIv) : null;
    const operating = planned !== null && unplanned !== null ? planned - unplanned : null;
    const lossByCategory: Record<string, number> = {};
    if (hasCalendar) for (const cat of new Set(dts.filter((d) => d.cat !== "planned_maintenance").map((d) => d.cat))) lossByCategory[cat] = Math.round(overlap(plannedWindows, merge(dts.filter((d) => d.cat === cat).map((d) => d.iv))));
    const recordedRun = timeRecords.filter((t) => t.machineId === m.id).reduce((s, t) => s + t.runMinutes, 0);

    const c = counted.get(m.id);
    const total = c ? c.good.add(c.scrap).add(c.rework) : D(0);
    const availability = planned && operating !== null ? operating / planned : null;
    const runBasis = operating !== null ? "operating time" : recordedRun > 0 ? "recorded run minutes" : null;
    const runMinutes = operating !== null ? operating : recordedRun > 0 ? recordedRun : null;
    let performance: number | null = null;
    let performanceNote: string | null = null;
    if (!c || total.isZero()) performanceNote = "no output recorded";
    else if (c.unitsWithoutIdeal.gt(0)) performanceNote = `${c.unitsWithoutIdeal.toString()} units have no ideal rate (set stage run minutes or an active routing)`;
    else if (!runMinutes) performanceNote = "no run time to measure against";
    else {
      performance = c.idealMinutes / runMinutes;
      if (performance > 1.05) performanceNote = "above 100% -- the ideal rate is slower than the machine really runs";
    }
    const quality = c && total.gt(0) ? c.good.div(total).toNumber() : null;
    const oee = availability !== null && performance !== null && quality !== null ? availability * performance * quality : null;
    return {
      machine: { id: m.id, code: m.code, name: m.name, status: m.status }, workCentre: m.workCentre,
      calendarMinutes: hasCalendar ? Math.round(calendarMinutes) : null,
      plannedMaintenanceMinutes: hasCalendar ? Math.round(calendarMinutes - (planned ?? 0)) : null,
      plannedMinutes: planned === null ? null : Math.round(planned), unplannedStopMinutes: unplanned === null ? null : Math.round(unplanned), operatingMinutes: operating === null ? null : Math.round(operating),
      recordedRunMinutes: recordedRun, lossByCategory,
      units: { good: c?.good.toString() ?? "0", scrap: c?.scrap.toString() ?? "0", rework: c?.rework.toString() ?? "0", total: total.toString() },
      idealMinutes: c && c.unitsWithoutIdeal.isZero() ? r1(c.idealMinutes) : null,
      availability: pct(availability), performance: pct(performance), quality: pct(quality), oee: pct(oee),
      runBasis, performanceNote, allocated: c?.allocated ?? false,
    };
  });

  // Branch roll-up: time-weighted (sum of components), never an average of percentages.
  const withAll = rows.filter((r) => r.oee !== null);
  const sumPlanned = withAll.reduce((s, r) => s + (r.plannedMinutes ?? 0), 0);
  const sumOperating = withAll.reduce((s, r) => s + (r.operatingMinutes ?? 0), 0);
  const sumIdeal = withAll.reduce((s, r) => s + (r.idealMinutes ?? 0), 0);
  const sumGood = withAll.reduce((s, r) => s.add(r.units.good), D(0));
  const sumTotal = withAll.reduce((s, r) => s.add(r.units.total), D(0));
  const summary = withAll.length && sumPlanned > 0 && sumOperating > 0 && sumTotal.gt(0) ? (() => {
    const a = sumOperating / sumPlanned, p = sumIdeal / sumOperating, q = sumGood.div(sumTotal).toNumber();
    return { machines: withAll.length, availability: pct(a), performance: pct(p), quality: pct(q), oee: pct(a * p * q) };
  })() : null;
  return {
    branchId, timeZone: tz, from: parsed.data.from, to: parsed.data.to, measuredUntil: new Date(to), calendarDefined: cal.shifts.length > 0,
    machines: rows, summary, unattributedUnits: unattributed.toString(),
  };
}
export type OeeReport = Awaited<ReturnType<typeof getOee>>;

/**
 * Schedule adherence against the branch's PUBLISHED schedule: per job, when it was planned to start and finish
 * vs when it actually did. Adherence = jobs finished on time / jobs due by now (finished or not).
 */
export async function getScheduleAdherence(session: AuthenticatedSession, branchId: string) {
  assertCapability(session.role, "schedule:read");
  if (!z.string().uuid().safeParse(branchId).success) throw new ValidationError("Choose a branch");
  assertBranchAccess(session, branchId);
  const s = await prisma.productionSchedule.findFirst({ where: { orgId: session.orgId, branchId, status: "published" }, include: { operations: true } });
  if (!s) return { scheduleId: null, publishedAt: null, jobs: [], adherence: null, counts: null };
  const byJob = new Map<string, { start: number; end: number }>();
  for (const o of s.operations) {
    const x = byJob.get(o.jobId);
    byJob.set(o.jobId, { start: Math.min(x?.start ?? Infinity, o.plannedStart.getTime()), end: Math.max(x?.end ?? 0, o.plannedEnd.getTime()) });
  }
  const jobs = await prisma.productionJob.findMany({ where: { id: { in: [...byJob.keys()] } }, select: { id: true, jobNumber: true, status: true, actualStart: true, actualEnd: true, plannedEnd: true } });
  const now = Date.now();
  const rows = jobs.map((j) => {
    const p = byJob.get(j.id)!;
    const done = ["completed", "closed"].includes(j.status) && j.actualEnd;
    const state = j.status === "cancelled" ? "cancelled"
      : done ? (j.actualEnd!.getTime() <= p.end ? "on_time" : "late")
      : p.end < now ? "overdue" : j.actualStart ? "in_progress" : p.start < now ? "not_started" : "upcoming";
    return {
      jobId: j.id, jobNumber: j.jobNumber, status: j.status, state, plannedStart: new Date(p.start), plannedEnd: new Date(p.end), actualStart: j.actualStart, actualEnd: j.actualEnd,
      startDelayMinutes: j.actualStart ? Math.round((j.actualStart.getTime() - p.start) / MIN) : null,
      finishDelayMinutes: done ? Math.round((j.actualEnd!.getTime() - p.end) / MIN) : null,
    };
  }).sort((a, b) => a.plannedEnd.getTime() - b.plannedEnd.getTime());
  const counts = rows.reduce<Record<string, number>>((t, r) => ({ ...t, [r.state]: (t[r.state] ?? 0) + 1 }), {});
  const due = (counts.on_time ?? 0) + (counts.late ?? 0) + (counts.overdue ?? 0);
  return { scheduleId: s.id, publishedAt: s.publishedAt, jobs: rows, counts, adherence: due ? r1(((counts.on_time ?? 0) / due) * 100) : null };
}
export type ScheduleAdherence = Awaited<ReturnType<typeof getScheduleAdherence>>;

/**
 * Live production board for a branch: each machine's status, open downtime, the job running on it, the next
 * operation in the published schedule, and today's recorded output vs the quantity the schedule planned to
 * finish on it by now (today, local time).
 */
export async function getProductionBoard(session: AuthenticatedSession, branchId: string) {
  assertCapability(session.role, "schedule:read");
  if (!z.string().uuid().safeParse(branchId).success) throw new ValidationError("Choose a branch");
  assertBranchAccess(session, branchId);
  const tz = await branchTz(branchId);
  const now = Date.now();
  const localNow = new Date(now + tzOffsetMs(tz, now));
  const dayStart = localToUtc(tz, localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate(), 0);
  const machines = await prisma.machine.findMany({ where: { orgId: session.orgId, isActive: true, workCentre: { branchId } }, include: { workCentre: { select: { code: true, name: true } } }, orderBy: [{ workCentre: { code: "asc" } }, { code: "asc" }] });
  const ids = machines.map((m) => m.id);
  const [openDowntime, running, schedule, todayOutput] = await Promise.all([
    prisma.machineDowntimeRecord.findMany({ where: { orgId: session.orgId, machineId: { in: ids }, endedAt: null }, orderBy: { startedAt: "asc" } }),
    prisma.productionJobStage.findMany({ where: { orgId: session.orgId, machineId: { in: ids }, status: "in_progress" }, include: { job: { select: { id: true, jobNumber: true, plannedQty: true, productItem: { select: { sku: true, name: true } } } } }, orderBy: { startedAt: "desc" } }),
    prisma.productionSchedule.findFirst({ where: { orgId: session.orgId, branchId, status: "published" }, include: { operations: { where: { machineId: { in: ids }, OR: [{ plannedEnd: { gte: new Date(dayStart) } }] }, orderBy: { plannedStart: "asc" } } } }),
    prisma.productionOutput.findMany({ where: { orgId: session.orgId, void: null, recordedAt: { gte: new Date(dayStart) }, jobStage: { machineId: { in: ids } } }, select: { goodQty: true, scrapQty: true, reworkQty: true, jobStage: { select: { machineId: true } } } }),
  ]);
  const jobNumbers = new Map((await prisma.productionJob.findMany({ where: { id: { in: [...new Set((schedule?.operations ?? []).map((o) => o.jobId))] } }, select: { id: true, jobNumber: true } })).map((j) => [j.id, j.jobNumber]));
  return {
    branchId, timeZone: tz, asOf: new Date(now), scheduleId: schedule?.id ?? null,
    machines: machines.map((m) => {
      const dt = openDowntime.find((d) => d.machineId === m.id) ?? null;
      const run = running.find((r) => r.machineId === m.id) ?? null;
      const ops = (schedule?.operations ?? []).filter((o) => o.machineId === m.id);
      const next = ops.find((o) => o.plannedEnd.getTime() >= now) ?? null;
      const planToNow = schedule ? ops.filter((o) => o.plannedEnd.getTime() <= now).reduce((s, o) => s.add(o.quantity), D(0)).toString() : null;
      const out = todayOutput.filter((o) => o.jobStage?.machineId === m.id);
      const good = out.reduce((s, o) => s.add(o.goodQty), D(0));
      const total = out.reduce((s, o) => s.add(o.goodQty).add(o.scrapQty).add(o.reworkQty), D(0));
      return {
        machine: { id: m.id, code: m.code, name: m.name, status: m.status }, workCentre: m.workCentre,
        openDowntime: dt ? { category: dt.category, reason: dt.reason, since: dt.startedAt, minutes: Math.round((now - dt.startedAt.getTime()) / MIN) } : null,
        current: run ? { jobId: run.job.id, jobNumber: run.job.jobNumber, stage: run.stageName, product: run.job.productItem, since: run.startedAt } : null,
        next: next ? { jobId: next.jobId, jobNumber: jobNumbers.get(next.jobId) ?? null, operationName: next.operationName, plannedStart: next.plannedStart, plannedEnd: next.plannedEnd, quantity: next.quantity.toString() } : null,
        today: { good: good.toString(), total: total.toString(), plannedToFinishByNow: planToNow },
      };
    }),
  };
}
export type ProductionBoard = Awaited<ReturnType<typeof getProductionBoard>>;
