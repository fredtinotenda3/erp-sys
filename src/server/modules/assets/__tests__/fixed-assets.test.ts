// Fixed assets: acquisition from a bill / opening balance / another account, straight-line depreciation
// with catch-up and an exact final charge, disposal with gain or loss -- all through the ledger.
// Real PostgreSQL as the runtime role.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createSupplier } from "../../suppliers/supplier-service";
import { createBillDraft, postBill } from "../../payables/supplier-invoice-service";
import { listAccounts } from "../../ledger/ledger-service";
import { getTrialBalance } from "../../ledger/ledger-reports";
import { prisma } from "../../../shared/db";
import { ConflictError, ForbiddenError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { createFixedAsset, disposeFixedAsset, getFixedAsset, listFixedAssets, runDepreciation, updateFixedAsset } from "../fixed-asset-service";

const ym = (monthsAgo: number) => { const t = todayUtc(); return isoDate(new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() - monthsAgo, 1))).slice(0, 7); };
const firstOf = (monthsAgo: number) => `${ym(monthsAgo)}-01`;

async function setup(label: string) {
  const org = await createTestOrg(label);
  const owner = await ownerSession(org);
  return { org, owner };
}
const tb = async (owner: any) => {
  const usd = (await getTrialBalance(owner)).currencies.find((c) => c.currency === "USD")!;
  return { usd, by: (code: string) => usd.lines.find((l) => l.code === code) };
};

describe("fixed assets", () => {
  it("capitalises a bill, depreciates monthly with catch-up and an exact last month, and disposes with a gain", async () => {
    const c = await setup("fa-bill");
    const supplier: any = await createSupplier(c.owner, { name: "Machine dealer" });
    const { bill } = await createBillDraft(c.owner, { clientRequestId: randomUUID(), supplierId: supplier.id, branchId: c.org.branchId, currency: "USD", supplierReference: "M-1", invoiceDate: firstOf(5), dueDate: firstOf(4), lines: [{ description: "Printer", quantity: 1, unitPrice: 1000 }] });
    await postBill(c.owner, bill.id);

    const base = { name: "Flexo printer", category: "Machinery", acquisitionDate: firstOf(5), currency: "USD", usefulLifeMonths: 3, depreciationMethod: "straight_line" as const, source: "bill" as const, sourceBillId: bill.id };
    await expect(createFixedAsset(c.owner, { ...base, clientRequestId: randomUUID(), cost: 1000.01, salvageValue: 0 })).rejects.toThrow(/only 1000 USD/);
    const key = randomUUID();
    const { asset } = await createFixedAsset(c.owner, { ...base, clientRequestId: key, cost: 1000, salvageValue: 100 });
    expect(asset).toMatchObject({ assetNumber: "FA-00001", monthlyCharge: "300", netBookValue: "1000", depreciationStart: ym(4), accounts: { asset: { code: "1500" }, accumulated: { code: "1510" }, expense: { code: "6500" }, credit: { code: "5000" } } });
    expect((await createFixedAsset(c.owner, { ...base, clientRequestId: key, cost: 1000, salvageValue: 100 })).replayed).toBe(true);
    // The purchase moved from Purchases to the asset account.
    let t = await tb(c.owner);
    expect(t.by("1500")).toMatchObject({ debit: "1000" });
    expect(t.by("5000")).toBeUndefined();

    // Catch up all due months in one run; the base 900 over 3 months stops exactly at 900.
    await expect(runDepreciation(c.owner, { period: isoDate(new Date(Date.UTC(todayUtc().getUTCFullYear(), todayUtc().getUTCMonth() + 1, 1))).slice(0, 7) })).rejects.toThrow(/future/);
    const run = await runDepreciation(c.owner, { period: ym(0) });
    expect(run.charges.map((x) => [x.period, x.amount])).toEqual([[ym(4), "300"], [ym(3), "300"], [ym(2), "300"]]);
    expect((await runDepreciation(c.owner, { period: ym(0) })).charges).toEqual([]);
    const after = await getFixedAsset(c.owner, asset.id);
    expect(after).toMatchObject({ accumulatedDepreciation: "900", netBookValue: "100", fullyDepreciated: true, depreciatedThrough: ym(2) });
    await expect(prisma.fixedAssetDepreciation.create({ data: { orgId: c.org.organizationId, assetId: asset.id, period: new Date(`${ym(1)}-01T00:00:00Z`), amount: 1 } })).rejects.toThrow(/exceed cost less salvage/);
    await expect(prisma.fixedAsset.update({ where: { id: asset.id }, data: { cost: 5 } })).rejects.toThrow();

    // Sold for 250 into the bank: gain 150.
    const bank = (await listAccounts(c.owner)).find((a) => a.systemKey === "bank")!;
    await expect(disposeFixedAsset(c.owner, asset.id, { disposedOn: isoDate(todayUtc()), proceeds: 250, note: "sold it" })).rejects.toThrow(/proceeds went/);
    const sold = await disposeFixedAsset(c.owner, asset.id, { disposedOn: isoDate(todayUtc()), proceeds: 250, proceedsAccountId: bank.id, note: "Sold to a scrap dealer" });
    expect(sold).toMatchObject({ status: "disposed", disposalProceeds: "250" });
    t = await tb(c.owner);
    expect(t.usd.balanced).toBe(true);
    // Cost and accumulated depreciation are both cleared out (zero balances drop off the trial balance).
    expect(t.by("1500")).toBeUndefined();
    expect(t.by("1510")).toBeUndefined();
    expect(t.by("1010")).toMatchObject({ debit: "250" });
    expect(t.by("6510")).toMatchObject({ credit: "150" });
    await expect(disposeFixedAsset(c.owner, asset.id, { disposedOn: isoDate(todayUtc()), note: "again please" })).rejects.toBeInstanceOf(ConflictError);
    expect((await listFixedAssets(c.owner)).totals).toEqual([]); // nothing active
  });

  it("registers an asset owned before Operis with opening depreciation, refuses disposal before depreciation is current, and books a loss", async () => {
    const c = await setup("fa-open");
    const { asset } = await createFixedAsset(c.owner, {
      clientRequestId: randomUUID(), name: "Delivery van", category: "Vehicles", acquisitionDate: "2023-01-15", currency: "USD", cost: 12000, usefulLifeMonths: 60,
      depreciationMethod: "straight_line", depreciationStart: ym(2), source: "opening", openingAccumulated: 4000,
    });
    expect(asset).toMatchObject({ accumulatedDepreciation: "4000", netBookValue: "8000", monthlyCharge: "200" });
    let t = await tb(c.owner);
    expect(t.by("1500")).toMatchObject({ debit: "12000" });
    expect(t.by("1510")).toMatchObject({ credit: "4000" });
    expect(t.by("3000")).toMatchObject({ credit: "8000" });
    await expect(disposeFixedAsset(c.owner, asset.id, { disposedOn: isoDate(todayUtc()), note: "written off" })).rejects.toThrow(/through/);
    await runDepreciation(c.owner, { period: ym(1) });
    const gone = await disposeFixedAsset(c.owner, asset.id, { disposedOn: isoDate(todayUtc()), note: "Written off after an accident" });
    expect(gone.netBookValue).toBe("7600");
    t = await tb(c.owner);
    expect(t.by("6510")).toMatchObject({ debit: "7600" });
    expect(t.usd.balanced).toBe(true);
    // No depreciation after disposal.
    expect((await runDepreciation(c.owner, { period: ym(0) })).charges).toEqual([]);
  });

  it("buys land from another account without depreciation; register edits keep the money fixed; Finance/Owner only", async () => {
    const c = await setup("fa-other");
    const bank = (await listAccounts(c.owner)).find((a) => a.systemKey === "bank")!;
    const { asset } = await createFixedAsset(c.owner, { clientRequestId: randomUUID(), name: "Plot 7", category: "Land", acquisitionDate: isoDate(todayUtc()), currency: "USD", cost: 5000, usefulLifeMonths: 1200, depreciationMethod: "none", source: "other", creditAccountId: bank.id });
    expect(asset.monthlyCharge).toBeNull();
    expect((await runDepreciation(c.owner, { period: ym(0) })).charges).toEqual([]);
    expect((await updateFixedAsset(c.owner, asset.id, { category: "Land and buildings" })).category).toBe("Land and buildings");
    const ops = await sessionWithRole(c.owner, c.org.organizationId, "OPERATIONS_MANAGER", "fa-ops", [c.org.branchId]);
    expect((await getFixedAsset(ops, asset.id)).name).toBe("Plot 7");
    await expect(updateFixedAsset(ops, asset.id, { name: "x" })).rejects.toBeInstanceOf(ForbiddenError);
    const viewer = await sessionWithRole(c.owner, c.org.organizationId, "VIEWER", "fa-view", [c.org.branchId]);
    await expect(getFixedAsset(viewer, asset.id)).rejects.toBeInstanceOf(ForbiddenError);
  });
});
