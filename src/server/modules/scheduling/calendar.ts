// Working-time arithmetic for the production calendar (migration 20261214100000). Pure functions plus one
// loader. Times are milliseconds since the epoch (UTC); shift times are local to the branch's time zone.
//
// Available time of a machine = its branch's active shifts on their weekdays
//   minus calendar exceptions (branch-wide, its work centre, or the machine itself)
//   minus maintenance work orders planned on it (scheduled / in progress, planned window).
// Used by the finite scheduler, OEE (planned production time) and maintenance KPIs (operating time).
import { prisma } from "../../shared/db";

export type Interval = [number, number];
const MIN = 60_000;
const DAY = 86_400_000;

/** Offset of `tz` from UTC at instant `t`, in ms (positive east of Greenwich). */
export function tzOffsetMs(tz: string, t: number): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t));
  const get = (k: string) => Number(parts.find((p) => p.type === k)!.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour") % 24, get("minute"), get("second"));
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of local date (y, m0, d) + minutes after local midnight, in `tz`. */
export function localToUtc(tz: string, y: number, m0: number, d: number, minute: number): number {
  const naive = Date.UTC(y, m0, d) + minute * MIN;
  let t = naive - tzOffsetMs(tz, naive);
  t = naive - tzOffsetMs(tz, t); // second pass settles DST edges
  return t;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Sorted, non-overlapping union. */
export function merge(xs: Interval[]): Interval[] {
  const s = xs.filter(([a, b]) => b > a).sort((p, q) => p[0] - q[0]);
  const out: Interval[] = [];
  for (const [a, b] of s) {
    const last = out[out.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/** `xs` minus every interval in `cut`. */
export function subtract(xs: Interval[], cut: Interval[]): Interval[] {
  let out = merge(xs);
  for (const [c0, c1] of merge(cut)) {
    const next: Interval[] = [];
    for (const [a, b] of out) {
      if (c1 <= a || c0 >= b) next.push([a, b]);
      else {
        if (c0 > a) next.push([a, c0]);
        if (c1 < b) next.push([c1, b]);
      }
    }
    out = next;
  }
  return out;
}

export const totalMinutes = (xs: Interval[]) => xs.reduce((t, [a, b]) => t + (b - a), 0) / MIN;

export interface ShiftDef { startMinute: number; endMinute: number; weekdays: number[] }

/** Shift windows between `from` and `to` (UTC ms). A shift whose end <= start runs past local midnight. */
export function shiftWindows(tz: string, shifts: ShiftDef[], from: number, to: number): Interval[] {
  const out: Interval[] = [];
  // Walk local calendar days from the day before `from` (overnight shifts) to the day after `to`.
  const startLocal = new Date(from + tzOffsetMs(tz, from) - DAY);
  for (let day = Date.UTC(startLocal.getUTCFullYear(), startLocal.getUTCMonth(), startLocal.getUTCDate()); day <= to + 2 * DAY; day += DAY) {
    const d = new Date(day);
    const isoWeekday = ((d.getUTCDay() + 6) % 7) + 1; // 1 = Monday
    for (const s of shifts) {
      if (!s.weekdays.includes(isoWeekday)) continue;
      const a = localToUtc(tz, d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), s.startMinute);
      const endMinute = s.endMinute <= s.startMinute ? s.endMinute + 1440 : s.endMinute;
      const b = localToUtc(tz, d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), endMinute);
      const x: Interval = [Math.max(a, from), Math.min(b, to)];
      if (x[1] > x[0]) out.push(x);
    }
  }
  return merge(out);
}

export interface BranchCalendarData {
  timeZone: string;
  shifts: ShiftDef[];
  exceptions: { workCentreId: string | null; machineId: string | null; startsAt: Date; endsAt: Date }[];
  maintenance: { machineId: string; plannedStart: Date; plannedEnd: Date }[];
}

export async function loadBranchCalendar(orgId: string, branchId: string, from: Date, to: Date): Promise<BranchCalendarData> {
  const [cal, shifts, exceptions, maintenance] = await Promise.all([
    prisma.branchCalendar.findUnique({ where: { branchId } }),
    prisma.shift.findMany({ where: { orgId, branchId, isActive: true } }),
    prisma.calendarException.findMany({ where: { orgId, branchId, startsAt: { lt: to }, endsAt: { gt: from } } }),
    prisma.maintenanceWorkOrder.findMany({
      where: { orgId, branchId, status: { in: ["scheduled", "in_progress"] }, plannedStart: { lt: to }, plannedEnd: { gt: from } },
      select: { machineId: true, plannedStart: true, plannedEnd: true },
    }),
  ]);
  return {
    timeZone: cal?.timeZone ?? "UTC",
    shifts: shifts.map((s) => ({ startMinute: s.startMinute, endMinute: s.endMinute, weekdays: s.weekdays })),
    exceptions: exceptions.map((e) => ({ workCentreId: e.workCentreId, machineId: e.machineId, startsAt: e.startsAt, endsAt: e.endsAt })),
    maintenance: maintenance.filter((m) => m.plannedStart && m.plannedEnd).map((m) => ({ machineId: m.machineId, plannedStart: m.plannedStart!, plannedEnd: m.plannedEnd! })),
  };
}

/**
 * Working windows of one machine. `includeMaintenance: false` gives planned production time BEFORE planned
 * maintenance is taken out (OEE treats planned maintenance as planned stop time either way: see oee-service).
 */
export function machineWindows(cal: BranchCalendarData, machine: { id: string; workCentreId: string }, from: number, to: number, opts: { includeMaintenance?: boolean } = {}): Interval[] {
  const base = shiftWindows(cal.timeZone, cal.shifts, from, to);
  const cut: Interval[] = cal.exceptions
    .filter((e) => (!e.workCentreId && !e.machineId) || e.workCentreId === machine.workCentreId || e.machineId === machine.id)
    .map((e) => [e.startsAt.getTime(), e.endsAt.getTime()]);
  if (opts.includeMaintenance !== false) {
    for (const m of cal.maintenance) if (m.machineId === machine.id) cut.push([m.plannedStart.getTime(), m.plannedEnd.getTime()]);
  }
  return subtract(base, cut);
}

/**
 * Places `minutes` of work into `windows`, starting no earlier than `earliest`. Work may pause at a window's
 * end and resume in the next one. Returns the start and end instants, or null if it doesn't fit.
 */
export function place(windows: Interval[], earliest: number, minutes: number): { start: number; end: number } | null {
  let left = minutes * MIN;
  let start: number | null = null;
  for (const [a, b] of windows) {
    if (b <= earliest) continue;
    const s = Math.max(a, earliest);
    if (start === null) start = s;
    const take = Math.min(left, b - s);
    left -= take;
    if (left <= 0) return { start, end: s + take };
  }
  if (minutes === 0 && start !== null) return { start, end: start };
  return null;
}
