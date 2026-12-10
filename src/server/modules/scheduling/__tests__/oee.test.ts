// OEE and monitoring: planned time from the calendar, planned-maintenance vs unplanned stops, ideal rate from the
// stage plan, first-pass quality, nulls where there's no basis, the live board and schedule adherence.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { productWithActiveBom } from "../../production/__tests__/production-helpers";
import { createMachine, createWorkCentre } from "../../production/machine-service";
import { createJob, transitionJob } from "../../production/job-service";
import { defineStages, transitionStage } from "../../production/stage-service";
import { recordOutput } from "../../production/output-service";
import { prisma } from "../../../shared/db";
import { createShift, setTimeZone } from "../calendar-service";
import { getOee, getProductionBoard, getScheduleAdherence } from "../oee-service";

const MIN = 60_000;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

describe("OEE and production monitoring", () => {
  it("measures availability, performance and quality from recorded facts only", async () => {
    const org = await createTestOrg("oee");
    const owner = await ownerSession(org);
    const b = org.branchId;
    const wc = (await createWorkCentre(owner, { branchId: b, code: "LINE", name: "Line" })) as { id: string };
    const m = (await createMachine(owner, { workCentreId: wc.id, code: "L1", name: "Line 1" })) as { id: string };
    const idle = (await createMachine(owner, { workCentreId: wc.id, code: "L2", name: "Line 2" })) as { id: string };

    // No shifts yet: no planned time, so availability (and OEE) are unavailable, never 0.
    const before = await getOee(owner, { branchId: b, from: day(-1), to: day(0) });
    expect(before.calendarDefined).toBe(false);
    expect(before.machines.find((r) => r.machine.id === m.id)).toMatchObject({ plannedMinutes: null, availability: null, oee: null, performanceNote: "no output recorded" });

    await setTimeZone(owner, b, { timeZone: "UTC" });
    await createShift(owner, b, { name: "Around the clock", start: "00:00", end: "24:00", weekdays: [1, 2, 3, 4, 5, 6, 7] });

    // A 20-minute planned-maintenance stop and a 30-minute breakdown, both in the last two hours.
    const now = Date.now();
    await prisma.machineDowntimeRecord.create({ data: { orgId: org.organizationId, machineId: m.id, category: "planned_maintenance", reason: "PM", startedAt: new Date(now - 100 * MIN), endedAt: new Date(now - 80 * MIN) } });
    await prisma.machineDowntimeRecord.create({ data: { orgId: org.organizationId, machineId: m.id, category: "breakdown", reason: "Heater fault", startedAt: new Date(now - 60 * MIN), endedAt: new Date(now - 30 * MIN) } });

    // A job planned at 1 minute per unit (100 run minutes for 100 units) on L1: 90 good, 6 scrap, 4 rework.
    const { product } = await productWithActiveBom(owner, [{ uom: "kg", bomQty: 1 }]);
    const job = (await createJob(owner, { branchId: b, productItemId: product.id, plannedQty: 100 })) as { id: string };
    const { stages } = await defineStages(owner, job.id, { stages: [{ name: "Run", workCentreId: wc.id, machineId: m.id, expectedRunMinutes: 100 }] });
    await transitionJob(owner, job.id, { status: "released" });
    await transitionStage(owner, job.id, stages[0]!.id, { action: "start" });
    await recordOutput(owner, job.id, { clientRequestId: randomUUID(), jobStageId: stages[0]!.id, goodQty: 90, scrapQty: 6, reworkQty: 4, reason: "damaged" });

    const r = await getOee(owner, { branchId: b, from: day(-1), to: day(0) });
    const l1 = r.machines.find((x) => x.machine.id === m.id)!;
    expect(l1.plannedMaintenanceMinutes).toBe(20);
    expect(l1.unplannedStopMinutes).toBe(30);
    expect(l1.lossByCategory).toEqual({ breakdown: 30 });
    expect(l1.plannedMinutes).toBe(l1.calendarMinutes! - 20);
    expect(l1.operatingMinutes).toBe(l1.plannedMinutes! - 30);
    expect(l1.units).toMatchObject({ good: "90", scrap: "6", rework: "4", total: "100" });
    expect(l1.idealMinutes).toBe(100);
    expect(l1.quality).toBe(90);
    const op = l1.operatingMinutes!;
    expect(l1.availability).toBeCloseTo(Math.round((op / l1.plannedMinutes!) * 1000) / 10, 1);
    expect(l1.performance).toBeCloseTo(Math.round((100 / op) * 1000) / 10, 1);
    expect(l1.oee).not.toBeNull();
    expect(l1.runBasis).toBe("operating time");
    // The idle machine has planned time but no output: availability 100%, performance and OEE unavailable.
    expect(r.machines.find((x) => x.machine.id === idle.id)).toMatchObject({ availability: 100, performance: null, oee: null, performanceNote: "no output recorded" });
    expect(r.summary).toMatchObject({ machines: 1, quality: 90 });

    // The live board shows the job running and today's output; no schedule -> no plan figure.
    const board = await getProductionBoard(owner, b);
    const row = board.machines.find((x) => x.machine.id === m.id)!;
    expect(row.current).toMatchObject({ jobId: job.id, stage: "Run" });
    expect(row.openDowntime).toBeNull();
    expect(row.today.plannedToFinishByNow).toBeNull();
    expect((await getScheduleAdherence(owner, b)).adherence).toBeNull();

    // An open breakdown shows on the board.
    await prisma.machineDowntimeRecord.create({ data: { orgId: org.organizationId, machineId: idle.id, category: "no_material", reason: "Waiting for resin", startedAt: new Date(now - 15 * MIN) } });
    expect((await getProductionBoard(owner, b)).machines.find((x) => x.machine.id === idle.id)!.openDowntime).toMatchObject({ category: "no_material", minutes: 15 });

    await expect(getOee(owner, { branchId: b, from: day(0), to: day(-2) })).rejects.toThrow(/ends before/);
    await expect(getOee(owner, { branchId: b, from: day(2), to: day(3) })).rejects.toThrow(/hasn't started/);
  });
});
