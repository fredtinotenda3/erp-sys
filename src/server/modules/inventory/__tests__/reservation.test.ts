// Stock reservations -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { confirmedOrder, ship, stock, world } from "../../receivables/__tests__/ar-fixtures";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createJob, transitionJob } from "../../production/job-service";
import { issueMaterialToJob } from "../material-issue-service";
import { cancelSalesOrder } from "../../sales/sales-order-service";
import { createReservation, getAvailability, listReservations, releaseReservation } from "../reservation-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../../shared/errors";

const avail = async (s: any, itemId: string, warehouseId: string) => (await getAvailability(s, { itemId, warehouseId }))[0];

describe("stock reservations", () => {
  it("holds stock for an order line until dispatched, never promises the same units twice, and releases", async () => {
    const w = await world("rsv-so");
    await stock(w, 10);
    const a = await confirmedOrder(w, [{ qty: 6, price: 10 }]);
    const b = await confirmedOrder(w, [{ qty: 8, price: 10 }]);
    const reserve = (order: any, quantity: number, key = randomUUID()) =>
      createReservation(w.owner, { clientRequestId: key, warehouseId: w.warehouse.id, salesOrderLineId: order.lines[0].id, quantity });

    const key = randomUUID();
    const r = await reserve(a, 6, key);
    expect(r.reservation).toMatchObject({ quantity: "6", held: "6", source: { type: "sales_order_line" } });
    expect((await reserve(a, 6, key)).replayed).toBe(true);
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ onHand: "10", held: "6", available: "4" });

    await expect(reserve(a, 1)).rejects.toThrow(/Only 0 more can be reserved for this order line/);
    await expect(reserve(b, 5)).rejects.toThrow(/Only 4 is available/);
    await reserve(b, 4);
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ held: "10", available: "0" });

    // Dispatching against the order consumes its own reservation.
    await ship(w, a, [4]);
    const after = (await listReservations(w.owner, { salesOrderId: a.id })).rows[0]!;
    expect(after).toMatchObject({ consumed: "4", held: "2" });
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ onHand: "6", held: "6", available: "0" });

    // Release frees the rest; releasing twice is harmless; the record stays.
    await expect(releaseReservation(w.owner, r.reservation.id, { reason: "x" })).rejects.toBeInstanceOf(ValidationError);
    expect((await releaseReservation(w.owner, r.reservation.id, { reason: "customer will collect later" })).status).toBe("released");
    expect((await releaseReservation(w.owner, r.reservation.id, { reason: "again, harmless" })).held).toBe("0");
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ held: "4", available: "2" });

    // A cancelled order holds nothing.
    await cancelSalesOrder(w.owner, b.id, { reason: "customer cancelled the order" });
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ held: "0", available: "6" });
    // ...and a cancelled order can't take a new reservation.
    await expect(reserve(b, 1)).rejects.toBeInstanceOf(ConflictError);

    // Append-only at the database.
    await expect(prisma.stockReservation.delete({ where: { id: r.reservation.id } })).rejects.toThrow();
    await expect(prisma.stockReservation.update({ where: { id: r.reservation.id }, data: { releaseReason: "rewritten" } })).rejects.toThrow(/only be released, once/);
  });

  it("holds materials for a job until issued to it; enforces scope, capability and source rules", async () => {
    const w = await world("rsv-job");
    const job: any = await createJob(w.owner, { branchId: w.org.branchId, productItemId: w.productId, plannedQty: 50 });
    const res = await createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: job.id, itemId: w.materialId, quantity: 50 });
    expect(res.reservation.source).toMatchObject({ type: "job", jobNumber: job.jobNumber });
    expect(await avail(w.owner, w.materialId, w.warehouse.id)).toMatchObject({ onHand: "10000", held: "50", available: "9950" });

    await transitionJob(w.owner, job.id, { status: "released" });
    await issueMaterialToJob(w.owner, job.id, { clientRequestId: randomUUID(), materialItemId: w.materialId, warehouseId: w.warehouse.id, quantity: 30 });
    expect(await avail(w.owner, w.materialId, w.warehouse.id)).toMatchObject({ onHand: "9970", held: "20", available: "9950" });

    await expect(createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: job.id, itemId: w.productId, quantity: 1 })).rejects.toThrow(/its materials/);
    await expect(createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: job.id, quantity: 1 })).rejects.toBeInstanceOf(ValidationError);
    await expect(createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: job.id, itemId: w.materialId, quantity: 1, salesOrderLineId: randomUUID() })).rejects.toBeInstanceOf(ValidationError);

    const viewer = await sessionWithRole(w.owner, w.org.organizationId, "VIEWER", "rsv-v", [w.org.branchId]);
    await expect(createReservation(viewer, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: job.id, itemId: w.materialId, quantity: 1 })).rejects.toBeInstanceOf(ForbiddenError);
    const other = await world("rsv-job2");
    await expect(createReservation(other.owner, { clientRequestId: randomUUID(), warehouseId: other.warehouse.id, jobId: job.id, itemId: other.materialId, quantity: 1 })).rejects.toBeInstanceOf(NotFoundError);
    expect((await listReservations(other.owner)).total).toBe(0);
  });

  it("is hard: dispatch and material issue can't take stock reserved for something else", async () => {
    const w = await world("rsv-hard");
    await stock(w, 10);
    const a = await confirmedOrder(w, [{ qty: 6, price: 10 }]);
    const b = await confirmedOrder(w, [{ qty: 6, price: 10 }]);
    await createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, salesOrderLineId: a.lines[0].id, quantity: 6 });

    await expect(ship(w, b, [5])).rejects.toThrow(/reserved for other orders or jobs; this would leave only 5/);
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ onHand: "10", held: "6" }); // nothing moved
    await ship(w, b, [4]); // the 4 free units are fine
    await ship(w, a, [6]); // A uses its own reservation
    expect(await avail(w.owner, w.productId, w.warehouse.id)).toMatchObject({ onHand: "0", held: "0" });

    // Materials: job 1 holds 9,990 of the 10,000 kg; job 2 may take only the free 10.
    const j1: any = await createJob(w.owner, { branchId: w.org.branchId, productItemId: w.productId, plannedQty: 1 });
    const j2: any = await createJob(w.owner, { branchId: w.org.branchId, productItemId: w.productId, plannedQty: 1 });
    for (const j of [j1, j2]) await transitionJob(w.owner, j.id, { status: "released" });
    const onHandKg = (await avail(w.owner, w.materialId, w.warehouse.id))!.onHand;
    const hold = Number(onHandKg) - 10;
    const r1 = await createReservation(w.owner, { clientRequestId: randomUUID(), warehouseId: w.warehouse.id, jobId: j1.id, itemId: w.materialId, quantity: hold });
    const issue = (job: any, q: number) => issueMaterialToJob(w.owner, job.id, { clientRequestId: randomUUID(), materialItemId: w.materialId, warehouseId: w.warehouse.id, quantity: q });
    await expect(issue(j2, 11)).rejects.toThrow(/reserved for other orders or jobs/);
    await issue(j2, 10);
    await issue(j1, 5); // its own reservation
    await releaseReservation(w.owner, r1.reservation.id, { reason: "job 1 postponed" });
    await issue(j2, 1); // freed
  });
});
