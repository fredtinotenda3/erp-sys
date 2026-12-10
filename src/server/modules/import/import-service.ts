// Data import from CSV (core, industry-agnostic): items, customers, suppliers, and opening balances
// (stock on hand, what customers owe, what we owe suppliers) for an organization moving onto Operis.
//
//  - PREVIEW then COMMIT. Every row is validated first; any error -> nothing is imported and every error
//    is reported with its line and column. A commit is ALL-OR-NOTHING in one transaction.
//  - NEVER SILENT. Existing records are not updated or overwritten: an item SKU, or a customer/supplier
//    name (case-insensitive), that already exists is an error, as is a duplicate within the file. Values
//    are parsed strictly: numbers use "." or "," as the decimal mark and no thousands separators; dates
//    are YYYY-MM-DD only; nothing is guessed or defaulted that the file didn't say.
//  - IDEMPOTENT. A commit carries a clientRequestId; retrying it returns the first result (data_import
//    row) instead of importing twice.
//  - SAME RULES AS BY HAND. Opening stock is a costed stock-ledger adjustment (through stock-core).
//    Opening receivables/payables become real issued invoices / posted bills (gap-free INV-/BILL-
//    numbers, ageing, payable and allocatable) flagged as opening balances: one untaxed amount, no goods,
//    posted to Opening balance equity in the general ledger.
//  - CAPABILITIES. data:import plus what each record needs: item:create, customer:create,
//    supplier:create, stock:adjust, invoice:issue, bill:post.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability, type Capability } from "../../shared/authz";
import { ConflictError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { createItemSchema } from "../catalog/item-service";
import { createCustomerSchema } from "../customers/customer-service";
import { createSupplierSchema } from "../suppliers/supplier-service";
import { postMovementInTransaction } from "../inventory/stock-core";
import { nextInvoiceNumber } from "../receivables/invoice-service";
import { nextBillNumber } from "../payables/supplier-invoice-service";
import { postLedgerForDocument } from "../ledger/posting";
import { fitsCurrency, isoDate, parseIsoDate, todayUtc } from "../receivables/ar-math";
import { CsvError, parseCsv } from "./csv-parse";

export const IMPORT_KINDS = ["items", "customers", "suppliers", "opening_stock", "opening_receivables", "opening_payables"] as const;
export type ImportKind = (typeof IMPORT_KINDS)[number];
export const MAX_IMPORT_ROWS = 2000;
const MAX_IMPORT_BYTES = 1_000_000;

interface Column { name: string; required: boolean; help: string }
const COLUMNS: Record<ImportKind, Column[]> = {
  items: [
    { name: "sku", required: true, help: "Unique code (max 64)" },
    { name: "name", required: true, help: "Item name" },
    { name: "type", required: true, help: "raw_material, consumable, spare_part, finished_good or wip" },
    { name: "uom", required: true, help: "Unit of measure, e.g. kg, ea" },
    { name: "description", required: false, help: "" },
    { name: "sellable", required: false, help: "yes/no (default no); a sellable item needs a selling price" },
    { name: "selling_price", required: false, help: "With selling_currency" },
    { name: "selling_currency", required: false, help: "e.g. USD" },
    { name: "standard_cost", required: false, help: "With cost_currency" },
    { name: "cost_currency", required: false, help: "e.g. USD" },
    { name: "reorder_threshold", required: false, help: "" },
    { name: "lead_time_days", required: false, help: "Whole days (planning)" },
  ],
  customers: [
    { name: "name", required: true, help: "Must not already exist" },
    { name: "contact", required: false, help: "" },
    { name: "address", required: false, help: "" },
    { name: "notes", required: false, help: "" },
  ],
  suppliers: [
    { name: "name", required: true, help: "Must not already exist" },
    { name: "contact", required: false, help: "" },
    { name: "address", required: false, help: "" },
    { name: "notes", required: false, help: "" },
  ],
  opening_stock: [
    { name: "warehouse", required: true, help: "Warehouse name" },
    { name: "sku", required: true, help: "An existing item" },
    { name: "quantity", required: true, help: "Greater than zero" },
    { name: "unit_cost", required: true, help: "What one unit is worth (the stock is valued at it)" },
    { name: "currency", required: true, help: "e.g. USD" },
  ],
  opening_receivables: [
    { name: "customer", required: true, help: "Existing customer name" },
    { name: "reference", required: true, help: "Your original invoice number" },
    { name: "invoice_date", required: true, help: "YYYY-MM-DD, not in the future" },
    { name: "due_date", required: true, help: "YYYY-MM-DD, not before invoice_date" },
    { name: "amount", required: true, help: "Still owed, greater than zero" },
    { name: "currency", required: true, help: "e.g. USD" },
    { name: "branch", required: false, help: "Branch name (needed when you have more than one)" },
  ],
  opening_payables: [
    { name: "supplier", required: true, help: "Existing supplier name" },
    { name: "reference", required: true, help: "The supplier's invoice number" },
    { name: "invoice_date", required: true, help: "YYYY-MM-DD, not in the future" },
    { name: "due_date", required: true, help: "YYYY-MM-DD, not before invoice_date" },
    { name: "amount", required: true, help: "Still owed, greater than zero" },
    { name: "currency", required: true, help: "e.g. USD" },
    { name: "branch", required: false, help: "Branch name (needed when you have more than one)" },
  ],
};
const NEEDS: Record<ImportKind, Capability> = {
  items: "item:create", customers: "customer:create", suppliers: "supplier:create",
  opening_stock: "stock:adjust", opening_receivables: "invoice:issue", opening_payables: "bill:post",
};

export interface ImportError { line: number | null; column: string | null; message: string }

function assertKind(kind: string): ImportKind {
  if (!(IMPORT_KINDS as readonly string[]).includes(kind)) throw new ValidationError(`Unknown import type "${kind}"`);
  return kind as ImportKind;
}
function assertCan(session: AuthenticatedSession, kind: ImportKind) {
  assertCapability(session.role, "data:import");
  assertCapability(session.role, NEEDS[kind]);
}

/** Column list for the screen and the downloadable header-only template. */
export function importTemplate(kind: string) {
  const k = assertKind(kind);
  return { kind: k, columns: COLUMNS[k], csv: COLUMNS[k].map((c) => c.name).join(",") + "\r\n" };
}

// ---------------------------------------------------------------------------
// Strict value parsing
// ---------------------------------------------------------------------------

/** "1234.5" or "1234,5"; no thousands separators, no currency symbols. */
function parseNumber(v: string): number | null {
  const s = v.trim();
  if (!/^-?\d+([.,]\d+)?$/.test(s)) return null;
  return Number(s.replace(",", "."));
}
function parseBool(v: string): boolean | null {
  const s = v.trim().toLowerCase();
  if (["yes", "y", "true", "1"].includes(s)) return true;
  if (["no", "n", "false", "0"].includes(s)) return false;
  return null;
}
const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

type Row = Record<string, string> & { __line: string };

async function loadContext(session: AuthenticatedSession, kind: ImportKind) {
  const orgId = session.orgId;
  const currencies = new Map((await prisma.currency.findMany()).map((c) => [c.code.trim(), c.decimals]));
  const branches = (await prisma.branch.findMany({ where: { orgId, isActive: true } })).filter((b) => session.role === "OWNER_ADMIN" || session.branchIds.includes(b.id));
  const nameIndex = <T extends { id: string; name: string }>(xs: T[]) => {
    const m = new Map<string, T[]>();
    for (const x of xs) m.set(norm(x.name), [...(m.get(norm(x.name)) ?? []), x]);
    return m;
  };
  return {
    currencies,
    branches: nameIndex(branches),
    onlyBranch: branches.length === 1 ? branches[0]! : null,
    skus: kind === "items" || kind === "opening_stock" ? new Map((await prisma.item.findMany({ where: { orgId }, select: { id: true, sku: true, isActive: true } })).map((i) => [i.sku.toLowerCase(), i])) : new Map<string, { id: string; sku: string; isActive: boolean }>(),
    customers: kind === "customers" || kind === "opening_receivables" ? nameIndex(await prisma.customer.findMany({ where: { orgId }, select: { id: true, name: true } })) : new Map<string, { id: string; name: string }[]>(),
    suppliers: kind === "suppliers" || kind === "opening_payables" ? nameIndex(await prisma.supplier.findMany({ where: { orgId }, select: { id: true, name: true } })) : new Map<string, { id: string; name: string }[]>(),
    warehouses: kind === "opening_stock" ? nameIndex((await prisma.warehouse.findMany({ where: { orgId, isActive: true }, select: { id: true, name: true, branchId: true } })).filter((w) => session.role === "OWNER_ADMIN" || session.branchIds.includes(w.branchId))) : new Map<string, { id: string; name: string; branchId: string }[]>(),
  };
}
type Ctx = Awaited<ReturnType<typeof loadContext>>;

type Normalized =
  | { kind: "items"; data: z.infer<typeof createItemSchema> }
  | { kind: "customers" | "suppliers"; data: { name: string; contact?: string; address?: string; notes?: string } }
  | { kind: "opening_stock"; warehouse: { id: string; name: string; branchId: string }; item: { id: string; sku: string }; quantity: number; unitCost: number; currency: string }
  | { kind: "opening_receivables" | "opening_payables"; party: { id: string; name: string }; reference: string; invoiceDate: Date; dueDate: Date; amount: number; currency: string; branch: { id: string; name: string } };

function validateRows(kind: ImportKind, rows: Row[], ctx: Ctx) {
  const errors: ImportError[] = [];
  const out: { line: number; value: Normalized }[] = [];
  const seen = new Set<string>();
  const today = todayUtc();
  for (const r of rows) {
    const line = Number(r.__line);
    const err = (column: string | null, message: string) => errors.push({ line, column, message });
    const before = errors.length;
    for (const c of COLUMNS[kind]) if (c.required && !r[c.name]?.trim()) err(c.name, "Required");
    if (errors.length > before) continue;
    const v = (k: string) => (r[k] ?? "").trim();
    const opt = (k: string) => v(k) || undefined;
    const num = (k: string) => {
      const n = parseNumber(v(k));
      if (n === null) err(k, `"${v(k)}" is not a number (use 1234.56, no thousands separators)`);
      return n;
    };
    const currency = (k: string) => {
      const c = v(k).toUpperCase();
      if (!ctx.currencies.has(c)) err(k, `Unknown currency "${v(k)}"`);
      return c;
    };
    const date = (k: string) => {
      const d = parseIsoDate(v(k));
      if (!d) err(k, `"${v(k)}" is not a date in the format YYYY-MM-DD`);
      return d;
    };
    const one = <T>(index: Map<string, T[]>, key: string, column: string, what: string): T | null => {
      const hits = index.get(norm(key)) ?? [];
      if (hits.length === 0) err(column, `No ${what} named "${key}"`);
      if (hits.length > 1) err(column, `${hits.length} ${what}s are named "${key}"; rename one first`);
      return hits.length === 1 ? hits[0]! : null;
    };

    if (kind === "items") {
      const optNum = (k: string) => (v(k) ? num(k) ?? undefined : undefined);
      const sellable = v("sellable") ? parseBool(v("sellable")) : false;
      if (sellable === null) err("sellable", `"${v("sellable")}" is not yes or no`);
      const parsed = createItemSchema.safeParse({
        sku: v("sku"), name: v("name"), itemType: v("type"), uom: v("uom"), description: opt("description"), isSellable: sellable ?? false,
        sellingPrice: optNum("selling_price"), sellingPriceCurrency: opt("selling_currency")?.toUpperCase(),
        standardCost: optNum("standard_cost"), standardCostCurrency: opt("cost_currency")?.toUpperCase(),
        reorderThreshold: optNum("reorder_threshold"), leadTimeDays: optNum("lead_time_days"),
      });
      const FIELD: Record<string, string> = { itemType: "type", isSellable: "sellable", sellingPrice: "selling_price", sellingPriceCurrency: "selling_currency", standardCost: "standard_cost", standardCostCurrency: "cost_currency", reorderThreshold: "reorder_threshold", leadTimeDays: "lead_time_days" };
      if (!parsed.success) for (const i of parsed.error.issues) err(FIELD[String(i.path[0])] ?? String(i.path[0] ?? ""), i.message);
      for (const k of ["selling_currency", "cost_currency"]) if (v(k) && !ctx.currencies.has(v(k).toUpperCase())) err(k, `Unknown currency "${v(k)}"`);
      const key = v("sku").toLowerCase();
      if (ctx.skus.has(key)) err("sku", `An item with SKU "${v("sku")}" already exists`);
      if (seen.has(key)) err("sku", `SKU "${v("sku")}" appears more than once in the file`);
      seen.add(key);
      if (errors.length === before && parsed.success) out.push({ line, value: { kind, data: parsed.data } });
    } else if (kind === "customers" || kind === "suppliers") {
      const schema = kind === "customers" ? createCustomerSchema : createSupplierSchema;
      const parsed = schema.safeParse({ name: v("name"), contact: opt("contact"), address: opt("address"), notes: opt("notes") });
      if (!parsed.success) for (const i of parsed.error.issues) err(String(i.path[0] ?? ""), i.message);
      const key = norm(v("name"));
      if ((kind === "customers" ? ctx.customers : ctx.suppliers).has(key)) err("name", `A ${kind === "customers" ? "customer" : "supplier"} named "${v("name")}" already exists`);
      if (seen.has(key)) err("name", `"${v("name")}" appears more than once in the file`);
      seen.add(key);
      if (errors.length === before && parsed.success) out.push({ line, value: { kind, data: parsed.data } });
    } else if (kind === "opening_stock") {
      const warehouse = one(ctx.warehouses, v("warehouse"), "warehouse", "warehouse");
      const item = ctx.skus.get(v("sku").toLowerCase());
      if (!item) err("sku", `No item with SKU "${v("sku")}"`);
      else if (!item.isActive) err("sku", `Item ${item.sku} is inactive`);
      const quantity = num("quantity");
      const unitCost = num("unit_cost");
      const cur = currency("currency");
      if (quantity !== null && quantity <= 0) err("quantity", "Must be greater than zero");
      if (quantity !== null && Math.abs(quantity * 1e4 - Math.round(quantity * 1e4)) > 1e-6) err("quantity", "At most 4 decimal places");
      if (unitCost !== null && unitCost < 0) err("unit_cost", "Can't be negative");
      const key = `${warehouse?.id}|${item?.id}`;
      if (warehouse && item && seen.has(key)) err("sku", `${item.sku} in ${warehouse.name} appears more than once in the file`);
      seen.add(key);
      if (errors.length === before) out.push({ line, value: { kind, warehouse: warehouse!, item: item!, quantity: quantity!, unitCost: unitCost!, currency: cur } });
    } else {
      const isAr = kind === "opening_receivables";
      const party = one(isAr ? ctx.customers : ctx.suppliers, v(isAr ? "customer" : "supplier"), isAr ? "customer" : "supplier", isAr ? "customer" : "supplier");
      const invoiceDate = date("invoice_date");
      const dueDate = date("due_date");
      const amount = num("amount");
      const cur = currency("currency");
      if (invoiceDate && invoiceDate.getTime() > today.getTime()) err("invoice_date", "Can't be in the future");
      if (invoiceDate && dueDate && dueDate.getTime() < invoiceDate.getTime()) err("due_date", "Can't be before invoice_date");
      if (amount !== null && amount <= 0) err("amount", "Must be greater than zero (only balances still owed are imported)");
      if (amount !== null && ctx.currencies.has(cur) && !fitsCurrency(amount, ctx.currencies.get(cur)!)) err("amount", `Too many decimal places for ${cur}`);
      let branch: { id: string; name: string } | null = null;
      if (v("branch")) branch = one(ctx.branches, v("branch"), "branch", "branch");
      else if (ctx.onlyBranch) branch = ctx.onlyBranch;
      else err("branch", "Name the branch (you have access to more than one)");
      const key = `${party?.id}|${v("reference").toLowerCase()}`;
      if (party && seen.has(key)) err("reference", `Reference "${v("reference")}" for ${party.name} appears more than once in the file`);
      seen.add(key);
      if (v("reference").length > 100) err("reference", "At most 100 characters");
      if (errors.length === before) out.push({ line, value: { kind, party: party!, reference: v("reference"), invoiceDate: invoiceDate!, dueDate: dueDate!, amount: amount!, currency: cur, branch: branch! } });
    }
  }
  return { errors, rows: out };
}

/** Database-side duplicate checks for opening documents (references already imported or billed). */
async function checkExistingReferences(orgId: string, kind: ImportKind, rows: { line: number; value: Normalized }[], errors: ImportError[]) {
  if (kind !== "opening_receivables" && kind !== "opening_payables") return;
  for (const { line, value } of rows) {
    if (value.kind !== "opening_receivables" && value.kind !== "opening_payables") continue;
    const clash = kind === "opening_receivables"
      ? await prisma.invoice.findFirst({ where: { orgId, customerId: value.party.id, isOpeningBalance: true, status: { not: "void" }, customerReference: { equals: value.reference, mode: "insensitive" } }, select: { invoiceNumber: true } })
      : await prisma.supplierInvoice.findFirst({ where: { orgId, supplierId: value.party.id, status: { not: "void" }, supplierReference: { equals: value.reference, mode: "insensitive" } }, select: { billNumber: true } });
    if (clash) errors.push({ line, column: "reference", message: `"${value.reference}" for ${value.party.name} already exists (${"invoiceNumber" in clash ? clash.invoiceNumber : clash.billNumber})` });
  }
}

const inputSchema = z.object({
  csv: z.string().min(1, "The file is empty").max(MAX_IMPORT_BYTES, "The file is larger than 1 MB; split it"),
  fileName: z.string().trim().min(1).max(200).optional(),
}).strict();

async function analyse(session: AuthenticatedSession, kind: ImportKind, input: unknown) {
  const parsed = inputSchema.extend({ clientRequestId: z.string().uuid().optional() }).safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid import", parsed.error.issues);
  let csv;
  try {
    csv = parseCsv(parsed.data.csv, { maxRows: MAX_IMPORT_ROWS });
  } catch (e) {
    if (e instanceof CsvError) throw new ValidationError(e.message);
    throw e;
  }
  const known = new Set(COLUMNS[kind].map((c) => c.name));
  const errors: ImportError[] = [];
  for (const c of COLUMNS[kind]) if (c.required && !csv.headers.includes(c.name)) errors.push({ line: 1, column: c.name, message: "Missing column" });
  for (const h of csv.headers) if (h && !known.has(h)) errors.push({ line: 1, column: h, message: `Unknown column "${h}" (expected: ${[...known].join(", ")})` });
  if (new Set(csv.headers).size !== csv.headers.length) errors.push({ line: 1, column: null, message: "A column appears twice" });
  if (csv.rows.length === 0) errors.push({ line: null, column: null, message: "The file has a header but no rows" });
  if (errors.length) return { errors, rows: [] as { line: number; value: Normalized }[], rowCount: csv.rows.length, fileName: parsed.data.fileName ?? null, clientRequestId: parsed.data.clientRequestId };
  const rows: Row[] = csv.rows.map((r) => {
    const o: Row = { __line: String(r.line) } as Row;
    csv.headers.forEach((h, i) => (o[h] = r.values[i] ?? ""));
    if (r.values.length > csv.headers.length && r.values.slice(csv.headers.length).some((x) => x.trim())) errors.push({ line: r.line, column: null, message: "More values than columns" });
    return o;
  });
  const ctx = await loadContext(session, kind);
  const result = validateRows(kind, rows, ctx);
  errors.push(...result.errors);
  await checkExistingReferences(session.orgId, kind, result.rows, errors);
  errors.sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
  return { errors, rows: result.rows, rowCount: csv.rows.length, fileName: parsed.data.fileName ?? null, clientRequestId: parsed.data.clientRequestId };
}

function describe(v: Normalized): Record<string, string> {
  switch (v.kind) {
    case "items": return { sku: v.data.sku, name: v.data.name, type: v.data.itemType, uom: v.data.uom };
    case "customers": case "suppliers": return { name: v.data.name, contact: v.data.contact ?? "" };
    case "opening_stock": return { warehouse: v.warehouse.name, sku: v.item.sku, quantity: String(v.quantity), value: `${v.currency} ${(v.quantity * v.unitCost).toFixed(2)}` };
    default: return { party: v.party.name, reference: v.reference, due: isoDate(v.dueDate), amount: `${v.currency} ${v.amount}`, branch: v.branch.name };
  }
}

/** Validates without importing anything: row count, every error, and the first rows as they would be read. */
export async function previewImport(session: AuthenticatedSession, kind: string, input: unknown) {
  const k = assertKind(kind);
  assertCan(session, k);
  const a = await analyse(session, k, input);
  return { kind: k, rowCount: a.rowCount, valid: a.errors.length === 0, errors: a.errors.slice(0, 500), errorCount: a.errors.length, preview: a.rows.slice(0, 20).map((r) => ({ line: r.line, ...describe(r.value) })) };
}

function importView(r: Prisma.DataImportGetPayload<object>) {
  return { id: r.id, kind: r.kind, fileName: r.fileName, rowCount: r.rowCount, summary: r.summary, createdById: r.createdById, createdAt: r.createdAt };
}

/** Imports every row or none. 201 new, 200 + replayed for a retry of the same clientRequestId. */
export async function commitImport(session: AuthenticatedSession, kind: string, input: unknown): Promise<{ import: ReturnType<typeof importView>; replayed: boolean }> {
  const k = assertKind(kind);
  assertCan(session, k);
  const key = z.object({ clientRequestId: z.string().uuid() }).passthrough().safeParse(input);
  if (!key.success) throw new ValidationError("clientRequestId is required to import", key.error.issues);
  const replay = async () => {
    const prior = await prisma.dataImport.findFirst({ where: { orgId: session.orgId, clientRequestId: key.data.clientRequestId } });
    if (!prior) return null;
    if (prior.kind !== k) throw new ConflictError("clientRequestId was already used for a different import");
    return { import: importView(prior), replayed: true };
  };
  const earlier = await replay();
  if (earlier) return earlier;
  const a = await analyse(session, k, input);
  if (a.errors.length) {
    throw new ValidationError(`The file has ${a.errors.length} problem${a.errors.length === 1 ? "" : "s"}; nothing was imported`, a.errors.slice(0, 200));
  }
  const tag = a.fileName ? `import of ${a.fileName}` : "data import";
  try {
    const row = await prisma.$transaction(async (tx) => {
      const created: { line: number; id: string; ref?: string | null }[] = [];
      for (const { line, value } of a.rows) {
        if (value.kind === "items") {
          const d = value.data;
          const it = await tx.item.create({ data: {
            orgId: session.orgId, sku: d.sku, name: d.name, description: d.description ?? null, uom: d.uom, itemType: d.itemType, isSellable: d.isSellable,
            sellingPrice: d.sellingPrice ?? null, sellingPriceCurrency: d.sellingPriceCurrency ?? null, standardCost: d.standardCost ?? null,
            standardCostCurrency: d.standardCostCurrency ?? null, reorderThreshold: d.reorderThreshold ?? null, leadTimeDays: d.leadTimeDays ?? null,
          } });
          await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "item", entityId: it.id, action: "create", afterValue: { sku: it.sku, name: it.name, itemType: it.itemType }, reason: tag });
          created.push({ line, id: it.id, ref: it.sku });
        } else if (value.kind === "customers" || value.kind === "suppliers") {
          const d = { orgId: session.orgId, name: value.data.name, contact: value.data.contact ?? null, address: value.data.address ?? null, notes: value.data.notes ?? null };
          const rec = value.kind === "customers" ? await tx.customer.create({ data: d }) : await tx.supplier.create({ data: d });
          await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: value.kind === "customers" ? "customer" : "supplier", entityId: rec.id, action: "create", afterValue: { name: rec.name }, reason: tag });
          created.push({ line, id: rec.id, ref: rec.name });
        } else if (value.kind === "opening_stock") {
          const m = await postMovementInTransaction(tx, session, {
            warehouse: { id: value.warehouse.id, branchId: value.warehouse.branchId }, itemId: value.item.id, movementType: "adjustment",
            quantity: new Prisma.Decimal(value.quantity), unitCost: new Prisma.Decimal(value.unitCost), currency: value.currency,
            referenceType: "manual", referenceId: null, reason: `Opening balance (${tag})`, clientRequestId: randomUUID(),
          });
          created.push({ line, id: m.id, ref: value.item.sku });
        } else if (value.kind === "opening_receivables") {
          const amount = new Prisma.Decimal(value.amount);
          const inv = await tx.invoice.create({ data: {
            orgId: session.orgId, branchId: value.branch.id, customerId: value.party.id, salesOrderId: null, isOpeningBalance: true, status: "draft",
            currency: value.currency, pricesIncludeTax: false, customerReference: value.reference, notes: `Opening balance (${tag})`, clientRequestId: randomUUID(), createdById: session.userId,
          } });
          await tx.invoiceLine.create({ data: {
            orgId: session.orgId, invoiceId: inv.id, lineNo: 1, salesOrderLineId: null, itemId: null, description: `Opening balance — ${value.reference}`,
            quantity: 1, uom: "ea", unitPrice: amount, grossAmount: amount, discountPercent: 0, discountAmount: 0, netAmount: amount, taxPercent: 0, taxAmount: 0,
            lineTotal: amount, currency: value.currency, priceIncludesTax: false,
          } });
          const invoiceNumber = await nextInvoiceNumber(tx, session.orgId);
          await tx.invoice.update({ where: { id: inv.id }, data: { status: "issued", invoiceNumber, issueDate: value.invoiceDate, dueDate: value.dueDate, issuedAt: new Date(), issuedById: session.userId } });
          await recordAudit(tx, { orgId: session.orgId, branchId: value.branch.id, actorUserId: session.userId, entityType: "invoice", entityId: inv.id, action: "create", afterValue: { openingBalance: true, invoiceNumber, reference: value.reference, amount: amount.toString(), currency: value.currency }, reason: tag });
          await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "invoice", id: inv.id, event: "post" });
          created.push({ line, id: inv.id, ref: invoiceNumber });
        } else if (value.kind === "opening_payables") {
          const amount = new Prisma.Decimal(value.amount);
          const bill = await tx.supplierInvoice.create({ data: {
            orgId: session.orgId, branchId: value.branch.id, supplierId: value.party.id, purchaseOrderId: null, isOpeningBalance: true, supplierReference: value.reference,
            status: "draft", currency: value.currency, pricesIncludeTax: false, invoiceDate: value.invoiceDate, dueDate: value.dueDate,
            notes: `Opening balance (${tag})`, clientRequestId: randomUUID(), createdById: session.userId,
          } });
          await tx.supplierInvoiceLine.create({ data: {
            orgId: session.orgId, supplierInvoiceId: bill.id, lineNo: 1, description: `Opening balance — ${value.reference}`, quantity: 1, unitPrice: amount,
            grossAmount: amount, discountPercent: 0, discountAmount: 0, netAmount: amount, taxPercent: 0, taxAmount: 0, lineTotal: amount, currency: value.currency,
          } });
          const billNumber = await nextBillNumber(tx, session.orgId);
          await tx.supplierInvoice.update({ where: { id: bill.id }, data: { status: "posted", billNumber, postedAt: new Date(), postedById: session.userId } });
          await recordAudit(tx, { orgId: session.orgId, branchId: value.branch.id, actorUserId: session.userId, entityType: "supplier_invoice", entityId: bill.id, action: "create", afterValue: { openingBalance: true, billNumber, reference: value.reference, amount: amount.toString(), currency: value.currency }, reason: tag });
          await postLedgerForDocument(tx, session.orgId, session.userId, { kind: "supplier_invoice", id: bill.id, event: "post" });
          created.push({ line, id: bill.id, ref: billNumber });
        }
      }
      const imp = await tx.dataImport.create({ data: {
        orgId: session.orgId, kind: k, fileName: a.fileName, rowCount: a.rows.length, clientRequestId: key.data.clientRequestId, createdById: session.userId,
        summary: { created: created.length, records: created } as unknown as Prisma.InputJsonValue,
      } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "data_import", entityId: imp.id, action: "create", afterValue: { kind: k, fileName: a.fileName, rows: a.rows.length } });
      return imp;
    }, { timeout: 120_000, maxWait: 10_000 });
    return { import: importView(row), replayed: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const winner = await replay();
      if (winner) return winner;
      throw new ConflictError("A record in the file was created by someone else meanwhile (duplicate SKU or reference); preview again");
    }
    throw err;
  }
}

export async function listImports(session: AuthenticatedSession) {
  assertCapability(session.role, "data:import");
  const rows = await prisma.dataImport.findMany({ where: { orgId: session.orgId }, orderBy: { createdAt: "desc" }, take: 50 });
  return rows.map((r) => ({ ...importView(r), summary: { created: (r.summary as { created?: number }).created ?? r.rowCount } }));
}
