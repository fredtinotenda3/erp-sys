// QMS: incoming inspection raising NCRs, the NCR / CAPA life cycle with independent verification, SPC charts
// and capability, calibration blocking uncalibrated instruments. Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createItem } from "../../catalog/item-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { confirmPurchaseOrder, createPurchaseOrder } from "../../purchasing/purchase-order-service";
import { receiveGoodsForPurchaseOrder } from "../../purchasing/goods-receipt-service";
import { createInspectionPlan } from "../../production/quality-plan-service";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import {
  createCapa, createInstrument, createNonconformance, getNonconformance, getSpcChart, getSupplierQuality, listIqcQueue, progressCapa, recordCalibration, recordReceiptInspection, updateNonconformance,
} from "../qms-service";

describe("quality management", () => {
  it("runs IQC, NCR, CAPA, calibration and SPC together", async () => {
    const org = await createTestOrg("qms");
    const owner = await ownerSession(org);
    const ops = await sessionWithRole(owner, org.organizationId, "OPERATIONS_MANAGER", "qms-ops", [org.branchId]);
    const prod = await sessionWithRole(owner, org.organizationId, "PRODUCTION_MANAGER", "qms-prod", [org.branchId]);
    const supplier = (await createSupplier(owner, { name: "Resin Ltd" })) as { id: string };
    const resin = (await createItem(owner, { sku: `QRES-${Date.now()}`, itemType: "raw_material", name: "Resin", uom: "kg" })) as { id: string };
    const wh = await createWarehouse(owner, { branchId: org.branchId, name: "Stores" });
    const plan = (await createInspectionPlan(owner, resin.id, { name: "Resin IQC", stage: "incoming", characteristics: [{ name: "Melt flow index", uom: "g/10min", minValue: 8, maxValue: 12, targetValue: 10 }] }))!;
    const mfi = plan.characteristics[0]!;

    const receive = async (qty: number) => {
      const po = (await confirmPurchaseOrder(owner, ((await createPurchaseOrder(owner, { branchId: org.branchId, supplierId: supplier.id, currency: "USD", lines: [{ itemId: resin.id, quantity: qty, uom: "kg", unitPrice: 1 }] })) as { id: string }).id)) as { id: string; lines: { id: string }[] };
      await receiveGoodsForPurchaseOrder(owner, po.id, { clientRequestId: randomUUID(), lines: [{ poLineId: po.lines[0]!.id, warehouseId: wh.id, receivedQty: qty, acceptedQty: qty, rejectedQty: 0 }] });
      return (await prisma.goodsReceiptLine.findFirstOrThrow({ where: { poLineId: po.lines[0]!.id } })).id;
    };

    // Calibration: an instrument must be calibrated (and not failed) to be used.
    const gauge = await createInstrument(ops, { code: "MFI-1", name: "Melt flow tester", intervalDays: 180 });
    expect(gauge).toMatchObject({ calibrationState: "never_calibrated", usable: false });
    const line1 = await receive(100);
    expect((await listIqcQueue(owner)).find((q) => q.goodsReceiptLineId === line1)).toMatchObject({ inspected: false });
    await expect(recordReceiptInspection(owner, { clientRequestId: randomUUID(), goodsReceiptLineId: line1, planId: plan.id, sampleQty: 5, measurements: [{ characteristicId: mfi.id, value: 10, instrumentId: gauge.id }] })).rejects.toThrow(/not calibrated/);
    const cal = await recordCalibration(ops, gauge.id, { calibratedOn: isoDate(todayUtc()), result: "pass", performedBy: "SAZ Metrology Lab", certificateRef: "CERT-2201" });
    expect(cal).toMatchObject({ calibrationState: "ok", usable: true, history: [{ result: "pass" }] });

    // IQC pass, then IQC fail -> NCR against the supplier automatically.
    const pass = await recordReceiptInspection(owner, { clientRequestId: randomUUID(), goodsReceiptLineId: line1, planId: plan.id, sampleQty: 5, measurements: [{ characteristicId: mfi.id, value: 10.2, instrumentId: gauge.id }] });
    expect(pass.inspection).toMatchObject({ result: "pass", ncrId: null });
    const line2 = await receive(50);
    const fail = await recordReceiptInspection(owner, { clientRequestId: randomUUID(), goodsReceiptLineId: line2, planId: plan.id, sampleQty: 5, defectiveQty: 1, measurements: [{ characteristicId: mfi.id, value: 13.5, instrumentId: gauge.id }] });
    expect(fail.inspection.result).toBe("fail");
    const ncr = await getNonconformance(owner, fail.inspection.ncrId!);
    expect(ncr).toMatchObject({ ncrNumber: "NCR-00001", source: "incoming", status: "open", supplier: { id: supplier.id } });
    expect(ncr.description).toMatch(/Melt flow index 13.5/);
    expect(await getSupplierQuality(owner, supplier.id)).toMatchObject({ inspections: 2, failed: 1, passRate: 50, defectRate: 10 });

    // Failed calibration takes the instrument out of service.
    await recordCalibration(ops, gauge.id, { calibratedOn: isoDate(todayUtc()), result: "fail", performedBy: "In-house", notes: "Drift" });
    await expect(recordReceiptInspection(owner, { clientRequestId: randomUUID(), goodsReceiptLineId: line2, planId: plan.id, sampleQty: 1, measurements: [{ characteristicId: mfi.id, value: 10, instrumentId: gauge.id }] })).rejects.toThrow(/out of service/);

    // NCR -> CAPA. The implementer can't verify; closing waits for verification.
    await updateNonconformance(prod, ncr.id, { action: "investigate", containment: "Lot held in quarantine" });
    await updateNonconformance(prod, ncr.id, { action: "disposition", disposition: "return_to_supplier", dispositionNote: "Return 50 kg" });
    const { capa } = await createCapa(prod, { clientRequestId: randomUUID(), ncrId: ncr.id, kind: "corrective", title: "Supplier to certify MFI per lot", description: "Require a certificate of analysis with every delivery", ownerUserId: prod.userId, dueDate: isoDate(new Date(todayUtc().getTime() + 14 * 86_400_000)) });
    expect(capa.capaNumber).toBe("CAPA-00001");
    await expect(updateNonconformance(prod, ncr.id, { action: "close", rootCause: "Supplier process drift" })).rejects.toThrow(/CAPA/);
    await progressCapa(prod, capa.id, { action: "implement", note: "Purchase spec updated; supplier agreed" });
    await expect(progressCapa(owner, capa.id, { action: "verify", note: "Three lots checked, all certified" }).then(() => null)).resolves.toBeNull(); // owner is someone else
    const reopened = await createCapa(prod, { clientRequestId: randomUUID(), kind: "preventive", title: "Train receivers", description: "Train on IQC sampling", ownerUserId: ops.userId, dueDate: isoDate(todayUtc()) });
    await progressCapa(ops, reopened.capa.id, { action: "implement", note: "Training held" });
    await expect(progressCapa(ops, reopened.capa.id, { action: "verify", note: "self check" })).rejects.toBeInstanceOf(ForbiddenError);
    await expect(prisma.capa.update({ where: { id: reopened.capa.id }, data: { status: "verified", verifiedById: ops.userId, verifiedAt: new Date() } })).rejects.toThrow(/someone other/);
    expect((await progressCapa(owner, reopened.capa.id, { action: "reject", note: "No attendance record" })).status).toBe("open");
    const closed = await updateNonconformance(prod, ncr.id, { action: "close", rootCause: "Supplier process drift" });
    expect(closed).toMatchObject({ status: "closed", capas: [{ status: "verified" }] });
    await expect(updateNonconformance(prod, ncr.id, { action: "update", severity: "major" })).rejects.toBeInstanceOf(ConflictError);

    // A customer complaint must name the customer.
    await expect(createNonconformance(prod, { clientRequestId: randomUUID(), branchId: org.branchId, source: "customer", title: "Cracked caps", description: "Customer reports cracks" })).rejects.toThrow(/names the customer/);

    // SPC: in-control data, then a shift upward.
    await recordCalibration(ops, gauge.id, { calibratedOn: isoDate(todayUtc()), result: "adjusted", performedBy: "SAZ Metrology Lab" });
    const values = [10, 10.2, 9.9, 10.1, 9.8, 10.0, 10.3, 9.9, 10.1, 10.0, 11.2, 11.3, 11.1, 11.4, 11.2, 11.3, 11.1, 11.2];
    for (const v of values) {
      const ln = await receive(10);
      await recordReceiptInspection(owner, { clientRequestId: randomUUID(), goodsReceiptLineId: ln, planId: plan.id, sampleQty: 1, measurements: [{ characteristicId: mfi.id, value: v, instrumentId: gauge.id }] });
    }
    const spc = await getSpcChart(owner, mfi.id);
    expect(spc.enoughData).toBe(true);
    if (!spc.enoughData) return;
    expect(spc.count).toBe(20);
    expect(spc.inControl).toBe(false);
    expect(spc.points.some((p) => p.signals.includes("8 in a row on one side"))).toBe(true);
    expect(spc.capability!.cp).toBeGreaterThan(0);
    expect(spc.limits.ucl).toBeGreaterThan(spc.limits.mean);
  });
});
