// Preventive maintenance: plans by days and running hours, idempotent generation, scheduling that blocks the
// machine, start/complete driving downtime records, spare parts through stock-core, costs and KPIs.
// Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { productWithActiveBom, sessionWithRole } from "../../production/__tests__/production-helpers";
import { createMachine, createWorkCentre, openDowntime } from "../../production/machine-service";
import { createJob, transitionJob } from "../../production/job-service";
import { recordMachineTime } from "../../production/machine-time-service";
import { createItem } from "../../catalog/item-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { receiveStock } from "../../inventory/stock-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { loadBranchCalendar, machineWindows, totalMinutes } from "../../scheduling/calendar";
import { createShift } from "../../scheduling/calendar-service";
import {
  cancelWorkOrder, completeWorkOrder, createCorrectiveWorkOrder, createPlan, generateDueWorkOrders, getMaintenanceKpis, issuePart, listPlans, scheduleWorkOrder, startWorkOrder,
} from "../maintenance-service";

const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));

describe("maintenance", () => {
  it("runs preventive and corrective work orders end to end", async () => {
    const org = await createTestOrg("mnt");
    const owner = await ownerSession(org);
    const b = org.branchId;
    await createShift(owner, b, { name: "All day", start: "00:00", end: "24:00", weekdays: [1, 2, 3, 4, 5, 6, 7] });
    const wc = (await createWorkCentre(owner, { branchId: b, code: "MOULD", name: "Moulding" })) as { id: string };
    const m = (await createMachine(owner, { workCentreId: wc.id, code: "IM1", name: "Injection 1" })) as { id: string };
    const wh = await createWarehouse(owner, { branchId: b, name: "Stores" });
    const part = (await createItem(owner, { sku: `HEATER-${Date.now()}`, itemType: "spare_part", name: "Heater band", uom: "ea" })) as { id: string };
    await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: wh.id, itemId: part.id, quantity: 10, unitCost: 5, currency: "USD" });

    // A 30-day plan started 40 days ago is overdue; an hours plan becomes due once the machine runs.
    const days = await createPlan(owner, { machineId: m.id, name: "Monthly service", tasks: "Grease, check heaters", intervalDays: 30, estimatedMinutes: 120, startDate: daysAgo(40) });
    expect(days.state).toBe("overdue");
    const hours = await createPlan(owner, { machineId: m.id, name: "Oil change", tasks: "Replace hydraulic oil", intervalRunHours: 1, estimatedMinutes: 60 });
    expect(hours).toMatchObject({ state: "ok", hoursRemaining: "1" });
    const { product } = await productWithActiveBom(owner, [{ uom: "kg", bomQty: 1 }]);
    const job = (await createJob(owner, { branchId: b, productItemId: product.id, plannedQty: 10 })) as { id: string };
    await transitionJob(owner, job.id, { status: "released" });
    await recordMachineTime(owner, job.id, { clientRequestId: randomUUID(), machineId: m.id, runMinutes: 90 });
    expect((await listPlans(owner, { machineId: m.id })).find((p) => p.id === hours.id)!.state).toBe("overdue");

    const gen = await generateDueWorkOrders(owner, {});
    expect(gen.created).toHaveLength(2);
    expect((await generateDueWorkOrders(owner, {})).created).toEqual([]); // idempotent
    const wos = await prisma.maintenanceWorkOrder.findMany({ where: { orgId: org.organizationId }, orderBy: { woNumber: "asc" } });
    const wo = wos.find((w) => w.planId === days.id)!;
    expect(wo).toMatchObject({ kind: "preventive", status: "open", priority: "high" });

    // Scheduling the work order blocks the machine in the production calendar.
    const start = new Date(Date.now() + 2 * 3_600_000);
    const end = new Date(start.getTime() + 2 * 3_600_000);
    await scheduleWorkOrder(owner, wo.id, { plannedStart: start.toISOString(), plannedEnd: end.toISOString() });
    const cal = await loadBranchCalendar(org.organizationId, b, new Date(), new Date(Date.now() + 86_400_000));
    const machine = await prisma.machine.findUniqueOrThrow({ where: { id: m.id } });
    expect(totalMinutes(machineWindows(cal, machine, Date.now(), Date.now() + 86_400_000))).toBeCloseTo(24 * 60 - 120, 0);

    // Start: machine down with a planned-maintenance record; parts at average cost; complete: machine back.
    await startWorkOrder(owner, wo.id);
    let dt = await prisma.machineDowntimeRecord.findFirst({ where: { machineId: m.id, endedAt: null } });
    expect(dt).toMatchObject({ category: "planned_maintenance" });
    expect((await prisma.machine.findUniqueOrThrow({ where: { id: m.id } })).status).toBe("down");
    const key = randomUUID();
    const issued = await issuePart(owner, wo.id, { clientRequestId: key, itemId: part.id, warehouseId: wh.id, quantity: 2 });
    expect(issued.workOrder.parts[0]).toMatchObject({ quantity: "2", unitCost: "5", currency: "USD" });
    expect((await issuePart(owner, wo.id, { clientRequestId: key, itemId: part.id, warehouseId: wh.id, quantity: 2 })).replayed).toBe(true);
    await expect(issuePart(owner, wo.id, { clientRequestId: randomUUID(), itemId: part.id, warehouseId: wh.id, quantity: 100 })).rejects.toThrow(/insufficient stock/i);
    const bal = await prisma.stockBalance.findFirst({ where: { itemId: part.id, warehouseId: wh.id } });
    expect(bal!.quantity.toString()).toBe("8");
    const done = await completeWorkOrder(owner, wo.id, { resolution: "Serviced, heater band replaced", failureCode: "HEAT", labourMinutes: 90, currency: "USD", labourRatePerHour: 20, contractorCost: 15 });
    expect(done).toMatchObject({ status: "completed", labourCost: "30", totalCost: [{ currency: "USD", amount: "55" }] });
    expect((await prisma.machine.findUniqueOrThrow({ where: { id: m.id } })).status).toBe("available");
    expect((await listPlans(owner, { machineId: m.id })).find((p) => p.id === days.id)).toMatchObject({ state: "ok", lastDoneOn: isoDate(todayUtc()) });
    await expect(completeWorkOrder(owner, wo.id, { resolution: "again" })).rejects.toBeInstanceOf(ConflictError);

    // Corrective: fixes a logged breakdown; completion closes that breakdown.
    const breakdown = (await openDowntime(owner, m.id, { category: "breakdown", reason: "Hydraulic leak" })) as { id: string };
    const { workOrder: cwo } = await createCorrectiveWorkOrder(owner, { clientRequestId: randomUUID(), machineId: m.id, title: "Fix hydraulic leak", priority: "urgent", downtimeRecordId: breakdown.id });
    await startWorkOrder(owner, cwo.id);
    await completeWorkOrder(owner, cwo.id, { resolution: "Seal replaced", rootCause: "Worn seal" });
    dt = await prisma.machineDowntimeRecord.findUniqueOrThrow({ where: { id: breakdown.id } });
    expect(dt.endedAt).not.toBeNull();

    const other = wos.find((w) => w.planId === hours.id)!;
    await cancelWorkOrder(owner, other.id, { reason: "Oil changed by supplier" });
    await expect(prisma.maintenanceWorkOrder.delete({ where: { id: other.id } })).rejects.toThrow();

    const kpi = (await getMaintenanceKpis(owner, { branchId: b })).machines.find((x) => x.machine.id === m.id)!;
    expect(kpi.breakdowns).toBe(1);
    expect(kpi.mttrHours).not.toBeNull();
    expect(kpi.availabilityPercent).not.toBeNull();
    expect(kpi.cost).toEqual([{ currency: "USD", amount: "55" }]);

    const operator = await sessionWithRole(owner, org.organizationId, "PRODUCTION_OPERATOR", "mnt-op", [b]);
    await expect(createPlan(operator, { machineId: m.id, name: "x", tasks: "xyz", intervalDays: 1, estimatedMinutes: 1 })).rejects.toBeInstanceOf(ForbiddenError);
  });
});
