// Production calendar, routings and the finite scheduler: shifts in a branch time zone, holidays, machine
// choice, changeovers, sequencing rules, unscheduled reasons, publishing. Real PostgreSQL as the runtime role.
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { productWithActiveBom, sessionWithRole } from "../../production/__tests__/production-helpers";
import { createMachine, createWorkCentre } from "../../production/machine-service";
import { createJob } from "../../production/job-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { localToUtc, merge, place, shiftWindows, subtract } from "../calendar";
import { activateRouting, addCalendarException, createRouting, createShift, getCalendar, setTimeZone, updateRouting } from "../calendar-service";
import { getMachineDispatchList, getSchedule, publishSchedule, runScheduler } from "../scheduler-service";

const H = 3_600_000;
// A fixed Monday 06:00 in Harare (UTC+2) = 04:00Z.
const MONDAY_0600 = "2027-03-01T04:00:00.000Z";

describe("calendar arithmetic", () => {
  it("builds shift windows in a time zone, including overnight shifts, and cuts exceptions out", () => {
    const from = Date.parse("2027-03-01T00:00:00Z");
    const to = Date.parse("2027-03-03T00:00:00Z");
    const day = shiftWindows("Africa/Harare", [{ startMinute: 360, endMinute: 840, weekdays: [1, 2, 3, 4, 5] }], from, to);
    expect(day.map(([a, b]) => [new Date(a).toISOString(), new Date(b).toISOString()])).toEqual([
      ["2027-03-01T04:00:00.000Z", "2027-03-01T12:00:00.000Z"], ["2027-03-02T04:00:00.000Z", "2027-03-02T12:00:00.000Z"],
    ]);
    const night = shiftWindows("UTC", [{ startMinute: 1320, endMinute: 360, weekdays: [1] }], from, to);
    expect(night).toEqual([[Date.parse("2027-03-01T22:00:00Z"), Date.parse("2027-03-02T06:00:00Z")]]);
    expect(subtract([[0, 10]], [[2, 4], [8, 12]])).toEqual([[0, 2], [4, 8]]);
    expect(merge([[5, 7], [0, 6]])).toEqual([[0, 7]]);
    // 10 hours of work over two 8-hour days pauses at the end of the first.
    expect(place(day, from, 600)).toEqual({ start: Date.parse("2027-03-01T04:00:00Z"), end: Date.parse("2027-03-02T06:00:00Z") });
    expect(place(day, from, 2000)).toBeNull();
    expect(localToUtc("America/New_York", 2027, 2, 14, 180)).toBe(Date.parse("2027-03-14T07:00:00Z")); // after the DST jump
  });
});

describe("finite scheduling", () => {
  it("schedules jobs on real capacity, saves changeovers, reports what doesn't fit, and publishes", async () => {
    const org = await createTestOrg("sched");
    const owner = await ownerSession(org);
    const b = org.branchId;
    await setTimeZone(owner, b, { timeZone: "Africa/Harare" });
    await createShift(owner, b, { name: "Day", start: "06:00", end: "14:00", weekdays: [1, 2, 3, 4, 5] });
    // Tuesday is a public holiday.
    await addCalendarException(owner, b, { kind: "holiday", startsAt: "2027-03-02T00:00:00+02:00", endsAt: "2027-03-03T00:00:00+02:00", reason: "Public holiday" });
    const cal = await getCalendar(owner, b, { from: "2027-02-28T00:00:00Z", to: "2027-03-10T00:00:00Z" });
    expect(cal).toMatchObject({ timeZone: "Africa/Harare", shifts: [{ name: "Day", start: "06:00", end: "14:00" }] });

    const press = await createWorkCentre(owner, { branchId: b, code: "PRESS", name: "Presses" }) as { id: string };
    const pack = await createWorkCentre(owner, { branchId: b, code: "PACK", name: "Packing" }) as { id: string };
    const p1 = await createMachine(owner, { workCentreId: press.id, code: "P1", name: "Press 1" }) as { id: string };
    const p2 = await createMachine(owner, { workCentreId: press.id, code: "P2", name: "Press 2" }) as { id: string };
    const k1 = await createMachine(owner, { workCentreId: pack.id, code: "K1", name: "Packer" }) as { id: string };
    const { product: widget } = await productWithActiveBom(owner, [{ uom: "kg", bomQty: 1 }]);
    const { product: gadget } = await productWithActiveBom(owner, [{ uom: "kg", bomQty: 1 }]);
    const { product: noRoute } = await productWithActiveBom(owner, [{ uom: "kg", bomQty: 1 }]);

    // Widget: press (60 min setup, 1 min/unit) then pack (0.5 min/unit). Gadget: press only.
    const rw = await createRouting(owner, { productItemId: widget.id, operations: [
      { seq: 10, name: "Press", workCentreId: press.id, setupMinutes: 60, runMinutesPerUnit: 1 },
      { seq: 20, name: "Pack", workCentreId: pack.id, setupMinutes: 0, runMinutesPerUnit: 0.5 },
    ] });
    await activateRouting(owner, rw.id);
    await expect(updateRouting(owner, rw.id, { notes: "x" })).rejects.toBeInstanceOf(ConflictError);
    const rg = await createRouting(owner, { productItemId: gadget.id, operations: [{ seq: 10, name: "Press", workCentreId: press.id, setupMinutes: 30, runMinutesPerUnit: 2 }] });
    await activateRouting(owner, rg.id);

    const job = (product: string, qty: number, plannedEnd: string, priority = "normal") => createJob(owner, { branchId: b, productItemId: product, plannedQty: qty, plannedEnd, priority }) as Promise<{ id: string; jobNumber: string }>;
    const j1 = await job(widget.id, 120, "2027-03-04");       // 60 + 120 = 180 press minutes, 60 pack minutes
    const j2 = await job(widget.id, 120, "2027-03-05");       // same product: setup saved on the same press
    const j3 = await job(gadget.id, 300, "2027-03-01", "urgent"); // 30 + 600 = 630 min: more than one day
    const j4 = await job(noRoute.id, 10, "2027-03-05");
    const j5 = await job(gadget.id, 5000, "2027-03-20");     // 10,030 min: never fits a 10-day horizon

    const s = await runScheduler(owner, { branchId: b, rule: "due_date", start: MONDAY_0600, horizonDays: 10 });
    expect(s.status).toBe("draft");
    expect(s.unscheduled.map((u) => [u.jobNumber, u.reason])).toEqual(expect.arrayContaining([
      [j4.jobNumber, "The product has no active routing"], [j5.jobNumber, expect.stringMatching(/doesn't fit/)],
    ]));
    const ops = (jobId: string) => s.operations.filter((o) => o.jobId === jobId);
    // Earliest due first: j3 (urgent, due Monday) takes a press from 06:00 and runs 630 minutes: Monday 8 h, Tuesday is a holiday,
    // so it finishes Wednesday 08:30 local (06:30Z).
    expect(ops(j3.id)[0]!.plannedStart).toEqual(new Date(MONDAY_0600));
    expect(ops(j3.id)[0]!.plannedEnd).toEqual(new Date("2027-03-03T06:30:00.000Z"));
    // j1 goes on the OTHER press at once; pack follows press.
    const [j1press, j1pack] = ops(j1.id);
    expect(j1press!.machine.id).not.toBe(ops(j3.id)[0]!.machine.id);
    expect(j1press!.plannedStart).toEqual(new Date(MONDAY_0600));
    expect(j1press!.plannedEnd).toEqual(new Date(Date.parse(MONDAY_0600) + 3 * H));
    expect(j1pack!.machine.id).toBe(k1.id);
    expect(j1pack!.plannedStart.getTime()).toBeGreaterThanOrEqual(j1press!.plannedEnd.getTime());
    // j2: same press right after j1, setup skipped.
    const j2press = ops(j2.id)[0]!;
    expect(j2press.machine.id).toBe(j1press!.machine.id);
    expect(j2press).toMatchObject({ changeoverSaved: true, setupMinutes: 0, runMinutes: 120 });
    expect(s.summary).toMatchObject({ changeoversSaved: 1 });
    expect(s.jobs.find((x) => x.jobId === j3.id)!.late).toBe(true); // due Monday, done Wednesday

    // Publish; the dispatch list of a press is its published operations.
    const pub = await publishSchedule(owner, s.id);
    expect(pub.status).toBe("published");
    const list = await getMachineDispatchList(owner, j1press!.machine.id);
    expect(list.scheduleId).toBe(s.id);

    // A press goes down: rescheduling puts everything on the remaining press and shows the previous ends.
    await prisma.machine.update({ where: { id: j1press!.machine.id }, data: { status: "down" } });
    const again = await runScheduler(owner, { branchId: b, rule: "priority", start: MONDAY_0600, horizonDays: 10 });
    expect(new Set(again.operations.filter((o) => o.operationName === "Press").map((o) => o.machine.id))).toEqual(new Set([j1press!.machine.id === p1.id ? p2.id : p1.id]));
    expect(again.jobs.find((x) => x.jobId === j1.id)!.previousPublishedEnd).not.toBeNull();
    await publishSchedule(owner, again.id);
    expect((await getSchedule(owner, s.id)).status).toBe("superseded");
    await expect(prisma.scheduleOperation.updateMany({ where: { scheduleId: again.id }, data: { setupMinutes: 1 } })).rejects.toThrow(/immutable|permission denied/);

    const viewer = await sessionWithRole(owner, org.organizationId, "VIEWER", "sched-v", [b]);
    expect((await getSchedule(viewer, again.id)).id).toBe(again.id);
    await expect(runScheduler(viewer, { branchId: b })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
