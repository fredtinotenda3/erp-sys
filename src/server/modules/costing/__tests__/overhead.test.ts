// Overhead allocation, frozen at completion -- real PostgreSQL as the least-privilege runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { createBranch } from "../../iam/branch-service";
import { productWithActiveBom, sessionWithRole } from "../../production/__tests__/production-helpers";
import { createJob, completeJob, transitionJob } from "../../production/job-service";
import { recordLabour } from "../../production/labour-service";
import { createWarehouse } from "../../inventory/warehouse-service";
import { receiveStock } from "../../inventory/stock-service";
import { issueMaterialToJob } from "../../inventory/material-issue-service";
import { getJobCost, getProfitabilityReport } from "../cost-service";
import { allocateOverhead, createOverheadRate, listOverheadRates } from "../overhead-service";
import { prisma } from "../../../shared/db";
import { ForbiddenError, ValidationError } from "../../../shared/errors";
import { Prisma } from "../../../../generated/prisma/client";

const today = new Date().toISOString().slice(0, 10);
const D = (n: number) => new Prisma.Decimal(n);

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  const wh = (await createWarehouse(owner, { branchId: org.branchId, name: "Main" })).id;
  const p = await productWithActiveBom(owner, [{ uom: "kg", standardCost: 2, standardCostCurrency: "USD", bomQty: 2 }]);
  await receiveStock(owner, { clientRequestId: randomUUID(), warehouseId: wh, itemId: p.materialItems[0]!.id, quantity: 1000, unitCost: 2, currency: "USD" });
  const finance = await sessionWithRole(owner, org.organizationId, "FINANCE_MANAGER", `${label}-fm`, [org.branchId]);
  /** Job: 20 kg @ 2 = 40 material, 3 h @ 4 = 12 labour, quoted 500 USD. */
  const finishedJob = async (withLabour = true) => {
    const id = ((await createJob(owner, { branchId: org.branchId, productItemId: p.product.id, plannedQty: 10, quotedAmount: 500, quotedCurrency: "USD" })) as any).id as string;
    await transitionJob(owner, id, { status: "released" });
    await issueMaterialToJob(owner, id, { clientRequestId: randomUUID(), materialItemId: p.materialItems[0]!.id, warehouseId: wh, quantity: 20 });
    if (withLabour) await recordLabour(owner, id, { clientRequestId: randomUUID(), hours: 3, rate: 4, rateCurrency: "USD" });
    await completeJob(owner, id);
    return id;
  };
  return { org, owner, finance, finishedJob };
}

describe("overhead allocation", () => {
  it("stays unavailable without a method, then is frozen at completion and gives a net margin", async () => {
    const t = await setup("oh-flow");
    const before = await t.finishedJob();
    const c0: any = await getJobCost(t.finance, before);
    expect(c0).toMatchObject({ overhead: "unavailable", overheadMethod: null });
    expect(c0.lines[0].actual.overhead).toBeNull();
    expect(c0.profit).toMatchObject({ available: true, grossProfit: "448", afterOverhead: { available: false, reason: "overhead_unavailable" } });
    expect(c0.completeness.missing.map((m: any) => m.code)).toContain("no_overhead_method");

    await createOverheadRate(t.owner, { basis: "percent_of_material", rate: 25, effectiveFrom: today, notes: "Factory overhead FY26" });
    const after = await t.finishedJob();
    const c1: any = await getJobCost(t.finance, after);
    expect(c1).toMatchObject({ overhead: "applied", overheadReason: null, overheadMethod: { basis: "percent_of_material", rate: "25" } });
    expect(c1.lines[0].actual.overhead).toBe("10"); // 40 x 25%
    expect(c1.completeness.overhead).toBe("applied");
    expect(c1.completeness.missing.map((m: any) => m.code)).not.toContain("no_overhead_method");
    expect(c1.profit).toMatchObject({ grossProfit: "448", excludesOverhead: true, afterOverhead: { available: true, overheadCost: "10", fullCost: "62", netProfit: "438", netMarginPercent: "87.6" } });

    // A later rate never rewrites a finished job; the earlier one stays unavailable.
    await createOverheadRate(t.owner, { basis: "percent_of_material", rate: 50, effectiveFrom: today });
    expect(((await getJobCost(t.finance, after)) as any).lines[0].actual.overhead).toBe("10");
    expect(((await getJobCost(t.finance, before)) as any).overhead).toBe("unavailable");

    const report: any = await getProfitabilityReport(t.finance, {});
    const row = report.rows.find((r: any) => r.jobId === after);
    expect(row.actualCost[0]).toMatchObject({ overhead: "10" });
    expect(row.profit.afterOverhead).toMatchObject({ available: true, netProfit: "438" });

    // Rates are append-only.
    const rate = (await listOverheadRates(t.finance))[0]!;
    await expect(prisma.overheadRate.update({ where: { id: rate.id }, data: { notes: "changed" } })).rejects.toThrow();
  });

  it("per labour hour uses recorded hours; unknown labour means unknown overhead; branch rates win; 'none' is explicit", async () => {
    const t = await setup("oh-hours");
    await createOverheadRate(t.owner, { basis: "per_labour_hour", rate: 7.5, currency: "USD", effectiveFrom: today });
    const j = await t.finishedJob();
    expect(((await getJobCost(t.finance, j)) as any).lines[0].actual.overhead).toBe("22.5"); // 3 h x 7.5
    const noLabour = await t.finishedJob(false);
    const c: any = await getJobCost(t.finance, noLabour);
    expect(c).toMatchObject({ overhead: "unavailable", overheadReason: "the overhead base (labour) was not recorded" });
    expect(c.lines[0].actual.overhead).toBeNull();

    // The branch's own rate beats the organization-wide one; "none" records a deliberate no-overhead.
    await createOverheadRate(t.owner, { branchId: t.org.branchId, basis: "none", effectiveFrom: today });
    const none: any = await getJobCost(t.finance, await t.finishedJob());
    expect(none).toMatchObject({ overhead: "unavailable", overheadReason: "the organization chose no overhead for this period" });
  });

  it("validates rate shapes and who may set them", async () => {
    const t = await setup("oh-val");
    const other = (await createBranch(t.owner, { name: "Other" })).id;
    await expect(createOverheadRate(t.finance, { basis: "percent_of_labour", rate: 10, effectiveFrom: today })).rejects.toThrow(/organization-wide/);
    expect((await createOverheadRate(t.finance, { branchId: t.org.branchId, basis: "percent_of_labour", rate: 10, effectiveFrom: today })).branchId).toBe(t.org.branchId);
    await expect(createOverheadRate(t.finance, { branchId: other, basis: "percent_of_labour", rate: 10, effectiveFrom: today })).rejects.toBeInstanceOf(ForbiddenError);
    const prod = await sessionWithRole(t.owner, t.org.organizationId, "PRODUCTION_MANAGER", "oh-pm", [t.org.branchId]);
    await expect(createOverheadRate(prod, { branchId: t.org.branchId, basis: "percent_of_material", rate: 1, effectiveFrom: today })).rejects.toBeInstanceOf(ForbiddenError);
    for (const bad of [
      { basis: "percent_of_material", effectiveFrom: today },
      { basis: "percent_of_material", rate: 5, currency: "USD", effectiveFrom: today },
      { basis: "percent_of_material", rate: 1001, effectiveFrom: today },
      { basis: "per_labour_hour", rate: 5, effectiveFrom: today },
      { basis: "none", rate: 0, effectiveFrom: today },
      { basis: "percent_of_material", rate: 5, effectiveFrom: "2026-02-30" },
    ]) await expect(createOverheadRate(t.owner, bad)).rejects.toBeInstanceOf(ValidationError);
  });

  it("allocates per currency, never inventing a labour base", () => {
    const lines = [
      { currency: "USD", materialCost: D(40), labourCost: D(12) },
      { currency: "ZAR", materialCost: D(100), labourCost: null },
    ];
    const row = (basis: string, rate: number | null, currency: string | null = null) =>
      ({ id: "r", orgId: "o", branchId: null, basis, rate: rate === null ? null : D(rate), currency, effectiveFrom: new Date(), notes: null, createdById: null, createdAt: new Date() }) as any;
    expect(allocateOverhead(null, lines, { records: 1, hours: 3 })).toMatchObject({ status: "unavailable", reason: "no_overhead_method" });
    expect(allocateOverhead(row("percent_of_material", 10), lines, { records: 1, hours: 3 })).toMatchObject({ perCurrency: { USD: "4", ZAR: "10" } });
    expect(allocateOverhead(row("percent_of_labour", 50), lines, { records: 1, hours: 3 })).toMatchObject({ perCurrency: { USD: "6", ZAR: null } });
    expect(allocateOverhead(row("per_labour_hour", 2, "ZAR"), lines, { records: 1, hours: 3 })).toMatchObject({ perCurrency: { USD: "0", ZAR: "6" } });
  });
});
