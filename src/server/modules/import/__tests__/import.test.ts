// Data import: strict CSV validation (all-or-nothing), idempotent commits, and opening balances that
// behave exactly like documents created by hand (numbering, ageing, payments, ledger). Real PostgreSQL.
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestOrg, ownerSession } from "../../iam/__tests__/test-helpers";
import { sessionWithRole } from "../../production/__tests__/production-helpers";
import { createWarehouse } from "../../inventory/warehouse-service";
import { listStockBalances } from "../../inventory/stock-service";
import { createSupplier } from "../../suppliers/supplier-service";
import { getInvoice, listInvoices, updateInvoiceDraft } from "../../receivables/invoice-service";
import { recordPayment } from "../../receivables/payment-service";
import { getArAging } from "../../receivables/ar-service";
import { createCreditNoteDraft } from "../../receivables/credit-note-service";
import { getApAging } from "../../payables/ap-service";
import { listBills } from "../../payables/supplier-invoice-service";
import { getTrialBalance } from "../../ledger/ledger-reports";
import { prisma } from "../../../shared/db";
import { ForbiddenError, ValidationError } from "../../../shared/errors";
import { isoDate, todayUtc } from "../../receivables/ar-math";
import { commitImport, importTemplate, listImports, previewImport } from "../import-service";
import { parseCsv } from "../csv-parse";

const daysAgo = (n: number) => isoDate(new Date(todayUtc().getTime() - n * 86_400_000));
const daysAhead = (n: number) => isoDate(new Date(todayUtc().getTime() + n * 86_400_000));

async function org(label: string) {
  const o = await createTestOrg(label);
  return { o, owner: await ownerSession(o) };
}

describe("CSV reading", () => {
  it("handles quotes, embedded separators and newlines, CRLF, a BOM and semicolons", () => {
    const r = parseCsv('﻿SKU,Name ,"Lead time"\r\nA1,"Resin, ""clear""",3\r\n\r\nA2,"two\nlines",\n');
    expect(r.headers).toEqual(["sku", "name", "lead_time"]);
    expect(r.rows).toEqual([{ line: 2, values: ["A1", 'Resin, "clear"', "3"] }, { line: 4, values: ["A2", "two\nlines", ""] }]);
    expect(parseCsv("a;b\n1,5;2\n").rows[0]!.values).toEqual(["1,5", "2"]);
    expect(() => parseCsv('a\n"open')).toThrow(/never closed/);
    expect(() => parseCsv("a\n1\n2\n3", { maxRows: 2 })).toThrow(/more than 2 rows/);
    expect(importTemplate("customers").csv).toBe("name,contact,address,notes\r\n");
  });
});

describe("master data", () => {
  it("validates every row strictly and imports all rows or none, once", async () => {
    const { owner } = await org("imp-items");
    const bad = [
      "sku,name,type,uom,sellable,selling_price,selling_currency,standard_cost,cost_currency,colour",
      "R-1,Resin,raw_material,kg,,,,\"1,234.50\",USD,blue",
    ].join("\n");
    const pv = await previewImport(owner, "items", { csv: bad });
    expect(pv.valid).toBe(false);
    expect(pv.errors).toEqual([expect.objectContaining({ line: 1, column: "colour", message: expect.stringMatching(/Unknown column/) })]);

    const csv = [
      "sku,name,type,uom,sellable,selling_price,selling_currency,standard_cost,cost_currency,lead_time_days",
      "R-1,Resin,raw_material,kg,no,,,1234.5,USD,14",
      "R-2,Pigment,raw_material,kg,,,,\"2,5\",USD,",
      "R-1,Duplicate,raw_material,kg,,,,,,",
      "C-9,Cap,finished_good,ea,yes,,,,,",
    ].join("\n");
    const p2 = await previewImport(owner, "items", { csv });
    // A duplicate SKU within the file, and a sellable item with no selling price.
    expect(p2.errors.map((e) => [e.line, e.column])).toEqual([[4, "sku"], [5, "selling_price"]]);
    await expect(commitImport(owner, "items", { clientRequestId: randomUUID(), csv })).rejects.toThrow(/2 problems; nothing was imported/);
    expect(await prisma.item.count({ where: { orgId: owner.orgId } })).toBe(0);

    const good = csv.split("\n").slice(0, 3).join("\n");
    const preview = await previewImport(owner, "items", { csv: good, fileName: "items.csv" });
    expect(preview).toMatchObject({ valid: true, rowCount: 2, preview: [expect.objectContaining({ sku: "R-1" }), expect.objectContaining({ sku: "R-2" })] });
    const key = randomUUID();
    const first = await commitImport(owner, "items", { clientRequestId: key, csv: good, fileName: "items.csv" });
    expect(first).toMatchObject({ replayed: false, import: { kind: "items", rowCount: 2, fileName: "items.csv" } });
    expect((await commitImport(owner, "items", { clientRequestId: key, csv: good })).replayed).toBe(true);
    const items = await prisma.item.findMany({ where: { orgId: owner.orgId }, orderBy: { sku: "asc" } });
    expect(items.map((i) => [i.sku, i.standardCost?.toString(), i.leadTimeDays])).toEqual([["R-1", "1234.5", 14], ["R-2", "2.5", null]]);
    // The same file again (new request) is refused: nothing is silently duplicated or overwritten.
    await expect(commitImport(owner, "items", { clientRequestId: randomUUID(), csv: good })).rejects.toThrow(/nothing was imported/);
    expect((await previewImport(owner, "items", { csv: good })).errors[0]!.message).toMatch(/already exists/);
    expect((await listImports(owner))[0]).toMatchObject({ kind: "items", rowCount: 2 });
  });

  it("imports customers and suppliers, refusing names that already exist", async () => {
    const { owner } = await org("imp-parties");
    await createSupplier(owner, { name: "Acme Polymers" });
    const r = await commitImport(owner, "customers", { clientRequestId: randomUUID(), csv: "name,contact\nKopje Bottlers,071 000\nMutare Dairy," });
    expect(r.import.rowCount).toBe(2);
    expect((await previewImport(owner, "suppliers", { csv: "name\n acme polymers \nNew Co" })).errors).toEqual([expect.objectContaining({ line: 2, column: "name", message: expect.stringMatching(/already exists/) })]);
  });
});

describe("opening balances", () => {
  it("puts opening stock on the ledger at the stated cost", async () => {
    const { o, owner } = await org("imp-stock");
    await createWarehouse(owner, { branchId: o.branchId, name: "Main store" });
    await commitImport(owner, "items", { clientRequestId: randomUUID(), csv: "sku,name,type,uom\nPP-1,Polypropylene,raw_material,kg" });
    const pv = await previewImport(owner, "opening_stock", { csv: "warehouse,sku,quantity,unit_cost,currency\nNowhere,PP-1,5,1,USD\nMain store,XX,5,1,USD\nmain store,pp-1,0,1,USD" });
    expect(pv.errors.map((e) => e.column)).toEqual(["warehouse", "sku", "quantity"]);
    await commitImport(owner, "opening_stock", { clientRequestId: randomUUID(), csv: "warehouse,sku,quantity,unit_cost,currency\nMain store,PP-1,250.5,1.2,USD" });
    const [bal] = (await listStockBalances(owner, {})) as any[];
    expect(bal).toMatchObject({ quantity: expect.anything() });
    expect(String(bal.quantity)).toBe("250.5");
    expect(String(bal.averageUnitCost)).toBe("1.2");
    const mv = await prisma.stockMovement.findFirst({ where: { orgId: owner.orgId } });
    expect(mv).toMatchObject({ movementType: "adjustment", reason: expect.stringMatching(/Opening balance/) });
  });

  it("issues opening receivables that age, take payments and post against opening equity", async () => {
    const { o, owner } = await org("imp-ar");
    await commitImport(owner, "customers", { clientRequestId: randomUUID(), csv: "name\nKopje Bottlers" });
    const csv = `customer,reference,invoice_date,due_date,amount,currency\nKopje Bottlers,OLD-77,${daysAgo(60)},${daysAgo(30)},1200.50,USD\nKopje Bottlers,OLD-78,${daysAgo(5)},${daysAhead(25)},300,USD`;
    const bad = await previewImport(owner, "opening_receivables", { csv: `customer,reference,invoice_date,due_date,amount,currency\nNobody,X,${daysAhead(1)},${daysAgo(1)},-5,ZZZ` });
    expect(bad.errors.map((e) => e.column)).toEqual(expect.arrayContaining(["customer", "invoice_date", "due_date", "amount", "currency"]));
    await commitImport(owner, "opening_receivables", { clientRequestId: randomUUID(), csv });

    const invs = (await listInvoices(owner, {})).rows.sort((a, b) => a.invoiceNumber!.localeCompare(b.invoiceNumber!));
    expect(invs.map((i) => [i.invoiceNumber, i.status, i.isOpeningBalance, i.salesOrder, i.customerReference, i.total])).toEqual([
      ["INV-000001", "issued", true, null, "OLD-77", "1200.5"],
      ["INV-000002", "issued", true, null, "OLD-78", "300"],
    ]);
    expect(invs[0]).toMatchObject({ overdue: true, daysOverdue: 30, taxTotal: "0" });
    const aging = (await getArAging(owner)).totalsByCurrency[0]!;
    expect(aging).toMatchObject({ outstanding: "1500.5", buckets: { current: "300", d1_30: "1200.5" } });

    // Paid like any invoice; can't be edited; nothing can be "returned to stock" against it.
    await recordPayment(owner, { clientRequestId: randomUUID(), branchId: o.branchId, customerId: invs[0]!.customer.id, currency: "USD", amount: 200.5, receivedOn: isoDate(todayUtc()), method: "cash", allocations: [{ invoiceId: invs[0]!.id, amount: 200.5 }] });
    expect(await getInvoice(owner, invs[0]!.id)).toMatchObject({ outstanding: "1000", paymentState: "partially_paid" });
    await expect(updateInvoiceDraft(owner, invs[0]!.id, { notes: "x" })).rejects.toThrow();
    const { creditNote } = await createCreditNoteDraft(owner, { clientRequestId: randomUUID(), invoiceId: invs[1]!.id, reason: "settlement discount", lines: [{ invoiceLineId: invs[1]!.lines[0]!.id, quantity: 1, unitPrice: 50, returnToStock: false }] });
    expect(creditNote.total).toBe("50");
    await expect(createCreditNoteDraft(owner, { clientRequestId: randomUUID(), invoiceId: invs[1]!.id, reason: "goods back", lines: [{ invoiceLineId: invs[1]!.lines[0]!.id, quantity: 1, returnToStock: true }] })).rejects.toThrow();

    // Ledger: Dr AR 1500.50 / Cr Opening balance equity 1500.50, then the receipt.
    const t = (await getTrialBalance(owner)).currencies[0]!;
    expect(t.lines.find((l) => l.code === "3000")).toMatchObject({ credit: "1500.5" });
    expect(t.lines.find((l) => l.code === "1100")).toMatchObject({ debit: "1300" });
    expect(t.balanced).toBe(true);
    // The same references can't be imported twice.
    expect((await previewImport(owner, "opening_receivables", { csv })).errors[0]!.message).toMatch(/already exists \(INV-000001\)/);
  });

  it("posts opening payables as bills against opening equity, refusing supplier invoice numbers already billed", async () => {
    const { owner } = await org("imp-ap");
    await commitImport(owner, "suppliers", { clientRequestId: randomUUID(), csv: "name\nAcme Polymers" });
    const csv = `supplier,reference,invoice_date,due_date,amount,currency\nAcme Polymers,AP-1001,${daysAgo(10)},${daysAhead(20)},800,USD`;
    await commitImport(owner, "opening_payables", { clientRequestId: randomUUID(), csv });
    const bills = (await listBills(owner, {})).rows;
    expect(bills).toEqual([expect.objectContaining({ billNumber: "BILL-000001", status: "posted", isOpeningBalance: true, supplierReference: "AP-1001", outstanding: "800" })]);
    expect((await getApAging(owner)).totalsByCurrency[0]).toMatchObject({ outstanding: "800" });
    const t = (await getTrialBalance(owner)).currencies[0]!;
    expect(t.lines.find((l) => l.code === "3000")).toMatchObject({ debit: "800" });
    expect(t.lines.find((l) => l.code === "2000")).toMatchObject({ credit: "800" });
    expect((await previewImport(owner, "opening_payables", { csv })).errors[0]!.message).toMatch(/already exists \(BILL-000001\)/);
  });

  it("needs data:import plus the records' own capability", async () => {
    const { o, owner } = await org("imp-caps");
    const ops = await sessionWithRole(owner, o.organizationId, "OPERATIONS_MANAGER", "imp-ops", [o.branchId]);
    const inv = await sessionWithRole(owner, o.organizationId, "INVENTORY_MANAGER", "imp-inv", [o.branchId]);
    expect((await previewImport(ops, "customers", { csv: "name\nX" })).valid).toBe(true);
    await expect(previewImport(ops, "opening_receivables", { csv: "a" })).rejects.toBeInstanceOf(ForbiddenError); // no invoice:issue
    await expect(previewImport(inv, "items", { csv: "a" })).rejects.toBeInstanceOf(ForbiddenError); // no data:import
    await expect(previewImport(owner, "widgets", { csv: "a" })).rejects.toBeInstanceOf(ValidationError);
    await expect(previewImport(owner, "items", { csv: "x".repeat(1_000_001) })).rejects.toThrow(/larger than 1 MB/);
  });
});
