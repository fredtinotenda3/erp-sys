// Basic MRP (core, industry-agnostic): what to make and what to buy, from what is on the books.
//
// Netting, item by item in low-level-code order (a product before its components, so planned
// production explodes into the components below it, any number of BOM levels):
//   gross demand  = open sales-order lines still to dispatch
//                 + open jobs' material still to issue (requirement - net issued)
//                 + components of production suggested at a higher level (BOM x (1 + scrap%))
//   supply        = on hand (warehouses in scope)
//                 + open purchase orders still to receive (ordered - accepted)
//                 + open jobs' output still to come (planned - finished goods received)
//   projected     = supply - gross demand
//   suggested     = shortfall, or -- when the item has a reorder threshold -- enough to bring the
//                   projected balance up to that threshold
//   action        = "make" when the item has an ACTIVE BOM, else "buy"
//
// Limits, stated in the result: not time-phased (no dates, lead times or lot sizing);
// reservations allocate stock between orders and don't change item totals, so they are shown
// for information only; units are the item's stock unit (BOM lines are assumed to use it, as
// job creation does). A BOM cycle is reported, never looped. Nothing is created: suggestions
// are for a person to turn into jobs and purchase orders.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ValidationError } from "../../shared/errors";
import type { AuthenticatedSession } from "../iam/session-service";
import { heldByItemWarehouse } from "../inventory/reservation-service";

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);
const OPEN_ORDER = ["confirmed", "in_production", "partially_delivered"] as const;
const OPEN_JOB = ["planned", "released", "in_progress", "on_hold"] as const;
const OPEN_PO = ["confirmed", "partially_received"] as const;
const MAX_LEVEL = 25;

const filterSchema = z.object({ branchId: z.string().uuid().optional(), onlySuggestions: z.boolean().optional() }).strict();

type Acc = {
  salesDemand: Prisma.Decimal;
  jobMaterialDemand: Prisma.Decimal;
  plannedDependentDemand: Prisma.Decimal;
  onHand: Prisma.Decimal;
  held: Prisma.Decimal;
  openPurchase: Prisma.Decimal;
  openProduction: Prisma.Decimal;
  salesOrders: Set<string>;
  jobs: Set<string>;
  purchaseOrders: Set<string>;
};
const emptyAcc = (): Acc => ({
  salesDemand: ZERO, jobMaterialDemand: ZERO, plannedDependentDemand: ZERO, onHand: ZERO, held: ZERO, openPurchase: ZERO, openProduction: ZERO,
  salesOrders: new Set(), jobs: new Set(), purchaseOrders: new Set(),
});

export async function runMrp(session: AuthenticatedSession, input: unknown = {}) {
  assertCapability(session.role, "mrp:read");
  const parsed = filterSchema.safeParse(input ?? {});
  if (!parsed.success) throw new ValidationError("Invalid MRP filter", parsed.error.issues);
  const f = parsed.data;
  if (f.branchId) assertBranchAccess(session, f.branchId);
  const orgId = session.orgId;
  const branchFilter = f.branchId ? { branchId: f.branchId } : session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };

  const [items, boms, orderLines, jobs, poLines, warehouses] = await Promise.all([
    prisma.item.findMany({ where: { orgId }, select: { id: true, sku: true, name: true, uom: true, itemType: true, isActive: true, reorderThreshold: true } }),
    prisma.billOfMaterial.findMany({ where: { orgId, status: "active" }, select: { id: true, productItemId: true, version: true, lines: { select: { materialItemId: true, quantity: true, expectedScrapPct: true } } } }),
    prisma.salesOrderLine.findMany({
      where: { orgId, salesOrder: { status: { in: [...OPEN_ORDER] }, ...branchFilter } },
      select: { itemId: true, quantity: true, salesOrder: { select: { orderNumber: true } }, dispatchLines: { select: { quantity: true } } },
    }),
    prisma.productionJob.findMany({
      where: { orgId, status: { in: [...OPEN_JOB] }, ...branchFilter },
      select: { id: true, jobNumber: true, productItemId: true, plannedQty: true, materialRequirements: { select: { materialItemId: true, expectedQty: true } } },
    }),
    prisma.purchaseOrderLine.findMany({
      where: { orgId, po: { status: { in: [...OPEN_PO] }, ...branchFilter } },
      select: { itemId: true, quantity: true, po: { select: { poNumber: true } }, goodsReceiptLines: { select: { acceptedQty: true } } },
    }),
    prisma.warehouse.findMany({ where: { orgId, ...branchFilter }, select: { id: true } }),
  ]);
  const whIds = warehouses.map((w) => w.id);
  const jobIds = jobs.map((j) => j.id);
  const [balances, jobMovements, held] = await Promise.all([
    whIds.length ? prisma.stockBalance.findMany({ where: { orgId, warehouseId: { in: whIds } }, select: { itemId: true, quantity: true } }) : [],
    jobIds.length
      ? prisma.stockMovement.groupBy({
          by: ["referenceId", "itemId", "movementType"],
          where: { orgId, referenceType: "production_job", referenceId: { in: jobIds }, movementType: { in: ["production_consumption", "material_return", "finished_goods_receipt"] } },
          _sum: { quantity: true },
        })
      : [],
    whIds.length ? heldByItemWarehouse(prisma, orgId, { warehouseIds: whIds }) : new Map<string, Prisma.Decimal>(),
  ]);

  const acc = new Map<string, Acc>();
  const at = (id: string) => {
    let a = acc.get(id);
    if (!a) acc.set(id, (a = emptyAcc()));
    return a;
  };

  for (const l of orderLines) {
    const remaining = l.quantity.sub(l.dispatchLines.reduce((t, d) => t.add(d.quantity), ZERO));
    if (remaining.lte(0)) continue;
    const a = at(l.itemId);
    a.salesDemand = a.salesDemand.add(remaining);
    a.salesOrders.add(l.salesOrder.orderNumber);
  }
  const moved = (jobId: string, itemId: string, type: string) =>
    jobMovements.find((m) => m.referenceId === jobId && m.itemId === itemId && m.movementType === type)?._sum.quantity ?? ZERO;
  for (const j of jobs) {
    // Output still to come.
    const toCome = Prisma.Decimal.max(j.plannedQty.sub(moved(j.id, j.productItemId, "finished_goods_receipt")), ZERO);
    if (toCome.gt(0)) {
      const a = at(j.productItemId);
      a.openProduction = a.openProduction.add(toCome);
      a.jobs.add(j.jobNumber);
    }
    // Material still to issue (consumption is negative, returns positive).
    for (const r of j.materialRequirements) {
      const netIssued = moved(j.id, r.materialItemId, "production_consumption").add(moved(j.id, r.materialItemId, "material_return")).neg();
      const still = Prisma.Decimal.max(r.expectedQty.sub(netIssued), ZERO);
      if (still.lte(0)) continue;
      const a = at(r.materialItemId);
      a.jobMaterialDemand = a.jobMaterialDemand.add(still);
      a.jobs.add(j.jobNumber);
    }
  }
  for (const l of poLines) {
    const outstanding = l.quantity.sub(l.goodsReceiptLines.reduce((t, g) => t.add(g.acceptedQty), ZERO));
    if (outstanding.lte(0)) continue;
    const a = at(l.itemId);
    a.openPurchase = a.openPurchase.add(outstanding);
    a.purchaseOrders.add(l.po.poNumber);
  }
  for (const b of balances) {
    const a = at(b.itemId);
    a.onHand = a.onHand.add(b.quantity);
  }
  for (const [k, v] of held) {
    const a = at(k.split(":")[0]!);
    a.held = a.held.add(v);
  }
  for (const i of items) if (i.reorderThreshold !== null && i.isActive) at(i.id);

  // Low-level codes over active BOMs, with cycle detection.
  const bomOf = new Map(boms.map((b) => [b.productItemId, b]));
  const level = new Map<string, number>();
  const cycles = new Set<string>();
  const visit = (itemId: string, depth: number, path: Set<string>) => {
    if (path.has(itemId) || depth > MAX_LEVEL) {
      cycles.add(itemId);
      return;
    }
    if ((level.get(itemId) ?? -1) >= depth) return;
    level.set(itemId, depth);
    const bom = bomOf.get(itemId);
    if (!bom) return;
    path.add(itemId);
    for (const l of bom.lines) visit(l.materialItemId, depth + 1, path);
    path.delete(itemId);
  };
  for (const id of new Set([...acc.keys(), ...bomOf.keys()])) visit(id, 0, new Set());
  for (const id of level.keys()) at(id);

  const itemById = new Map(items.map((i) => [i.id, i]));
  const order = [...acc.keys()].sort((x, y) => (level.get(x) ?? 0) - (level.get(y) ?? 0) || (itemById.get(x)?.sku ?? "").localeCompare(itemById.get(y)?.sku ?? ""));

  const rows = [];
  for (const id of order) {
    const item = itemById.get(id);
    if (!item) continue;
    const a = acc.get(id)!;
    const gross = a.salesDemand.add(a.jobMaterialDemand).add(a.plannedDependentDemand);
    const supply = a.onHand.add(a.openPurchase).add(a.openProduction);
    const projected = supply.sub(gross);
    const threshold = item.reorderThreshold;
    const target = threshold ?? ZERO;
    const suggested = Prisma.Decimal.max(target.sub(projected), ZERO);
    const bom = bomOf.get(id);
    const action = bom ? ("make" as const) : ("buy" as const);
    const reason = suggested.isZero() ? null : projected.lt(0) ? ("shortage" as const) : ("below_reorder_threshold" as const);
    if (bom && suggested.gt(0) && !cycles.has(id)) {
      for (const l of bom.lines) {
        const scrap = l.expectedScrapPct ? l.expectedScrapPct.div(100).add(1) : D(1);
        const need = l.quantity.mul(suggested).mul(scrap).toDecimalPlaces(4, Prisma.Decimal.ROUND_UP);
        const c = at(l.materialItemId);
        c.plannedDependentDemand = c.plannedDependentDemand.add(need);
        // A component first reached only through this explosion is already in `order`
        // (every BOM component got a level above), so it is processed after this item.
      }
    }
    const row = {
      itemId: id,
      sku: item.sku,
      name: item.name,
      uom: item.uom,
      itemType: item.itemType,
      level: level.get(id) ?? 0,
      action,
      bom: bom ? { id: bom.id, version: bom.version } : null,
      demand: { salesOrders: a.salesDemand.toString(), jobMaterials: a.jobMaterialDemand.toString(), plannedProduction: a.plannedDependentDemand.toString(), total: gross.toString() },
      supply: { onHand: a.onHand.toString(), openPurchaseOrders: a.openPurchase.toString(), openJobs: a.openProduction.toString(), incoming: a.openPurchase.add(a.openProduction).toString(), total: supply.toString() },
      reservedOnHand: a.held.toString(),
      projected: projected.toString(),
      reorderThreshold: threshold?.toString() ?? null,
      suggestedQty: suggested.toString(),
      reason,
      bomCycle: cycles.has(id),
      inactiveItem: !item.isActive,
      references: { salesOrders: [...a.salesOrders].sort().slice(0, 20), jobs: [...a.jobs].sort().slice(0, 20), purchaseOrders: [...a.purchaseOrders].sort().slice(0, 20) },
    };
    if (gross.isZero() && supply.isZero() && suggested.isZero() && threshold === null) continue;
    if (f.onlySuggestions && suggested.isZero()) continue;
    rows.push(row);
  }

  return {
    generatedAt: new Date(),
    branchId: f.branchId ?? null,
    basis: "not_time_phased" as const,
    notes: [
      "Quantities only: no dates, lead times or lot sizes are applied.",
      "Reservations allocate stock between orders; they don't change item totals and are shown for information.",
      "Suggestions are not created automatically: turn them into production jobs and purchase orders.",
    ],
    summary: {
      itemsToMake: rows.filter((r) => r.action === "make" && r.suggestedQty !== "0").length,
      itemsToBuy: rows.filter((r) => r.action === "buy" && r.suggestedQty !== "0").length,
      bomCycles: [...cycles].map((id) => itemById.get(id)?.sku ?? id),
    },
    rows,
  };
}

const CSV_COLUMNS = ["sku", "name", "uom", "level", "action", "salesOrders", "jobMaterials", "plannedProduction", "onHand", "openPurchaseOrders", "openJobs", "projected", "reorderThreshold", "suggestedQty", "reason"] as const;

/** CSV with spreadsheet-formula neutralisation (OWASP CSV injection). */
export function mrpToCsv(result: Awaited<ReturnType<typeof runMrp>>) {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? "" : String(v);
    if (/^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [CSV_COLUMNS.join(",")];
  for (const r of result.rows) {
    const flat: Record<(typeof CSV_COLUMNS)[number], unknown> = {
      sku: r.sku, name: r.name, uom: r.uom, level: r.level, action: r.action,
      salesOrders: r.demand.salesOrders, jobMaterials: r.demand.jobMaterials, plannedProduction: r.demand.plannedProduction,
      onHand: r.supply.onHand, openPurchaseOrders: r.supply.openPurchaseOrders, openJobs: r.supply.openJobs,
      projected: r.projected, reorderThreshold: r.reorderThreshold, suggestedQty: r.suggestedQty, reason: r.reason,
    };
    lines.push(CSV_COLUMNS.map((c) => cell(flat[c])).join(","));
  }
  return lines.join("\r\n") + "\r\n";
}
