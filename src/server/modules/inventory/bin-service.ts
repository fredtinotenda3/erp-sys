// Warehouse bins and barcode workflows (migration 20261214130000). See docs/WAREHOUSE_BINS.md.
//
// stock-core (stock_movement / stock_balance) stays the single truth of HOW MUCH a warehouse holds; nothing
// here changes it. Bins record WHERE inside the warehouse it sits, as an append-only sub-ledger:
//   putaway  unbinned stock -> a location        move  location -> location
//   pick     a location -> out (picked for an issue or dispatch)
//   unbin    a location -> out (correction: the stock already left through another flow)
// Unbinned = on hand - binned. Binned can't be put away beyond what is on hand (per item, and per lot for
// lot-tracked stock), and can't be taken out of a location beyond what it holds. If stock later leaves the
// warehouse without being picked, binned > on hand shows as a discrepancy for someone to resolve -- never
// silently corrected.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { findWarehouseInScope } from "./warehouse-service";
import { isAvailable, listLotsWithRemaining } from "./lot-availability";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const KINDS = ["receiving", "storage", "picking", "shipping", "quarantine"] as const;
const uuid = z.string().uuid();
/** Query-string filters arrive optional; these say which one is missing instead of failing later. */
function need<T>(v: T | undefined, label: string): T {
  if (v === undefined || v === null || (typeof v === "number" && !Number.isFinite(v))) throw new ValidationError(`Choose ${label}`);
  return v;
}

async function warehouseOrThrow(session: AuthenticatedSession, id: string) {
  if (!uuid.safeParse(id).success) throw new NotFoundError("Warehouse");
  const wh = await findWarehouseInScope(session, id);
  if (!wh) throw new NotFoundError("Warehouse");
  return wh;
}

// ---------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------

export async function listLocations(session: AuthenticatedSession, warehouseId: string, filter: { includeInactive?: boolean } = {}) {
  assertCapability(session.role, "wms:read");
  await warehouseOrThrow(session, warehouseId);
  const [locs, stock] = await Promise.all([
    prisma.warehouseLocation.findMany({ where: { orgId: session.orgId, warehouseId, ...(filter.includeInactive ? {} : { isActive: true }) }, orderBy: { code: "asc" } }),
    binBalances(session.orgId, { warehouseId }),
  ]);
  return locs.map((l) => {
    const here = stock.filter((s) => s.locationId === l.id);
    return { id: l.id, code: l.code, name: l.name, kind: l.kind, isActive: l.isActive, items: new Set(here.map((s) => s.itemId)).size, lines: here.length };
  });
}
export type LocationRow = Awaited<ReturnType<typeof listLocations>>[number];

const locationSchema = z.object({
  warehouseId: uuid,
  code: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$/, "Use letters, digits and . _ / - (up to 40), starting with a letter or digit"),
  name: z.string().trim().min(1).max(120).optional(),
  kind: z.enum(KINDS).default("storage"),
}).strict();

export async function createLocation(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "wms:manage");
  const parsed = locationSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid location", parsed.error.issues);
  const d = parsed.data;
  const wh = await warehouseOrThrow(session, d.warehouseId);
  const code = d.code.toUpperCase();
  try {
    return await prisma.$transaction(async (tx) => {
      const l = await tx.warehouseLocation.create({ data: { orgId: session.orgId, warehouseId: wh.id, code, name: d.name ?? null, kind: d.kind, createdById: session.userId } });
      await recordAudit(tx, { orgId: session.orgId, branchId: wh.branchId, actorUserId: session.userId, entityType: "warehouse_location", entityId: l.id, action: "create", afterValue: { code, kind: d.kind, warehouse: wh.name } });
      return { id: l.id, code: l.code, name: l.name, kind: l.kind, isActive: l.isActive };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(`Location code ${code} is already used`);
    throw err;
  }
}

/** Bulk-creates a run of locations: prefix + zero-padded numbers, e.g. A-01 .. A-20. Existing codes are skipped. */
export async function createLocationRange(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "wms:manage");
  const parsed = z.object({ warehouseId: uuid, prefix: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]{0,30}$/, "Use letters, digits and . _ / -"), from: z.number().int().min(0).max(9999), to: z.number().int().min(0).max(9999), digits: z.number().int().min(1).max(4).default(2), kind: z.enum(KINDS).default("storage") }).strict()
    .refine((d) => d.to >= d.from && d.to - d.from < 200, "Create at most 200 locations at a time").safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid range", parsed.error.issues);
  const d = parsed.data;
  const wh = await warehouseOrThrow(session, d.warehouseId);
  const codes = Array.from({ length: d.to - d.from + 1 }, (_, i) => `${d.prefix}${String(d.from + i).padStart(d.digits, "0")}`.toUpperCase());
  const existing = new Set((await prisma.$queryRaw<{ c: string }[]>`SELECT upper(code) AS c FROM warehouse_location WHERE org_id = ${session.orgId}::uuid AND upper(code) = ANY(${codes})`).map((r) => r.c));
  const fresh = codes.filter((c) => !existing.has(c));
  await prisma.$transaction(async (tx) => {
    if (fresh.length) await tx.warehouseLocation.createMany({ data: fresh.map((code) => ({ orgId: session.orgId, warehouseId: wh.id, code, kind: d.kind, createdById: session.userId })) });
    await recordAudit(tx, { orgId: session.orgId, branchId: wh.branchId, actorUserId: session.userId, entityType: "warehouse_location", entityId: wh.id, action: "create", afterValue: { created: fresh, skipped: [...existing] } });
  });
  return { created: fresh, skipped: [...existing] };
}

export async function updateLocation(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "wms:manage");
  const parsed = z.object({ name: z.string().trim().min(1).max(120).nullable().optional(), kind: z.enum(KINDS).optional(), isActive: z.boolean().optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  const l = await locationOrThrow(session, id);
  if (parsed.data.isActive === false && (await binBalances(session.orgId, { locationId: l.id })).length > 0) throw new ConflictError(`Location ${l.code} still holds stock -- move it out first`);
  return prisma.$transaction(async (tx) => {
    const u = await tx.warehouseLocation.update({ where: { id: l.id }, data: { ...parsed.data, updatedAt: new Date() } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "warehouse_location", entityId: l.id, action: "update", beforeValue: { name: l.name, kind: l.kind, isActive: l.isActive }, afterValue: parsed.data });
    return { id: u.id, code: u.code, name: u.name, kind: u.kind, isActive: u.isActive };
  });
}

async function locationOrThrow(session: AuthenticatedSession, id: string) {
  if (!uuid.safeParse(id).success) throw new NotFoundError("Location");
  const l = await prisma.warehouseLocation.findFirst({ where: { orgId: session.orgId, id } });
  if (!l) throw new NotFoundError("Location");
  await warehouseOrThrow(session, l.warehouseId);
  return l;
}

async function locationByCode(session: AuthenticatedSession, code: string) {
  const rows = await prisma.$queryRaw<{ id: string }[]>`SELECT id FROM warehouse_location WHERE org_id = ${session.orgId}::uuid AND upper(code) = upper(${code.trim()})`;
  if (!rows[0]) throw new NotFoundError(`Location ${code.trim().toUpperCase()}`);
  return locationOrThrow(session, rows[0].id);
}

// ---------------------------------------------------------------------------
// Balances
// ---------------------------------------------------------------------------

interface BinBalance { locationId: string; itemId: string; lotId: string | null; quantity: Prisma.Decimal }

async function binBalances(orgId: string, f: { warehouseId?: string; itemId?: string; locationId?: string }, db: Prisma.TransactionClient | typeof prisma = prisma): Promise<BinBalance[]> {
  const rows = await db.$queryRaw<{ location_id: string; item_id: string; lot_id: string | null; qty: Prisma.Decimal }[]>`
    SELECT location_id, item_id, lot_id, sum(q) AS qty FROM (
      SELECT to_location_id AS location_id, item_id, lot_id, quantity AS q, warehouse_id FROM bin_movement WHERE org_id = ${orgId}::uuid AND to_location_id IS NOT NULL
      UNION ALL
      SELECT from_location_id, item_id, lot_id, -quantity, warehouse_id FROM bin_movement WHERE org_id = ${orgId}::uuid AND from_location_id IS NOT NULL
    ) x
    WHERE (${f.warehouseId ?? null}::uuid IS NULL OR warehouse_id = ${f.warehouseId ?? null}::uuid)
      AND (${f.itemId ?? null}::uuid IS NULL OR item_id = ${f.itemId ?? null}::uuid)
      AND (${f.locationId ?? null}::uuid IS NULL OR location_id = ${f.locationId ?? null}::uuid)
    GROUP BY location_id, item_id, lot_id HAVING sum(q) <> 0`;
  return rows.map((r) => ({ locationId: r.location_id, itemId: r.item_id, lotId: r.lot_id, quantity: D(r.qty) }));
}

async function describe(orgId: string, rows: BinBalance[]) {
  const [items, lots, locs] = await Promise.all([
    prisma.item.findMany({ where: { orgId, id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, sku: true, name: true, uom: true } }),
    prisma.materialLot.findMany({ where: { orgId, id: { in: rows.flatMap((r) => (r.lotId ? [r.lotId] : [])) } }, select: { id: true, lotNumber: true, expiryDate: true, status: true } }),
    prisma.warehouseLocation.findMany({ where: { orgId, id: { in: [...new Set(rows.map((r) => r.locationId))] } }, select: { id: true, code: true, kind: true } }),
  ]);
  const I = new Map(items.map((x) => [x.id, x])), L = new Map(lots.map((x) => [x.id, x])), P = new Map(locs.map((x) => [x.id, x]));
  return rows.map((r) => ({
    location: P.get(r.locationId) ?? { id: r.locationId, code: "?", kind: "?" }, item: I.get(r.itemId) ?? { id: r.itemId, sku: "?", name: "?", uom: "" },
    lot: r.lotId ? (() => { const l = L.get(r.lotId); return l ? { id: l.id, lotNumber: l.lotNumber, expiryDate: l.expiryDate, status: l.status } : null; })() : null,
    quantity: r.quantity.toString(),
  })).sort((a, b) => a.location.code.localeCompare(b.location.code) || a.item.sku.localeCompare(b.item.sku));
}

/** What is in each bin, optionally for one item or one location. */
export async function getBinStock(session: AuthenticatedSession, filter: { warehouseId?: string; itemId?: string; locationId?: string }) {
  assertCapability(session.role, "wms:read");
  await warehouseOrThrow(session, need(filter.warehouseId, "a warehouse"));
  if (filter.itemId && !uuid.safeParse(filter.itemId).success) throw new ValidationError("Unknown item");
  if (filter.locationId && !uuid.safeParse(filter.locationId).success) throw new ValidationError("Unknown location");
  return describe(session.orgId, await binBalances(session.orgId, filter));
}
export type BinStockRow = Awaited<ReturnType<typeof getBinStock>>[number];

/** Scanner lookup: a scanned location code -> the location and what it holds. */
export async function scanLocation(session: AuthenticatedSession, code: string) {
  assertCapability(session.role, "wms:read");
  const l = await locationByCode(session, code);
  return { location: { id: l.id, code: l.code, name: l.name, kind: l.kind, isActive: l.isActive, warehouseId: l.warehouseId }, contents: await describe(session.orgId, await binBalances(session.orgId, { locationId: l.id })) };
}

/** Bins vs stock-core per item: on hand (the truth), binned, unbinned, and any discrepancy. */
export async function getBinReconciliation(session: AuthenticatedSession, warehouseId: string) {
  assertCapability(session.role, "wms:read");
  const wh = await warehouseOrThrow(session, warehouseId);
  const [balances, bins] = await Promise.all([
    prisma.stockBalance.findMany({ where: { orgId: session.orgId, warehouseId: wh.id }, include: { item: { select: { id: true, sku: true, name: true, uom: true } } } }),
    binBalances(session.orgId, { warehouseId: wh.id }),
  ]);
  const binned = new Map<string, Prisma.Decimal>();
  for (const b of bins) binned.set(b.itemId, (binned.get(b.itemId) ?? D(0)).add(b.quantity));
  const ids = new Set([...balances.filter((b) => !b.quantity.isZero()).map((b) => b.itemId), ...binned.keys()]);
  const items = new Map((await prisma.item.findMany({ where: { orgId: session.orgId, id: { in: [...ids] } }, select: { id: true, sku: true, name: true, uom: true } })).map((i) => [i.id, i]));
  return [...ids].map((id) => {
    const onHand = balances.find((b) => b.itemId === id)?.quantity ?? D(0);
    const inBins = binned.get(id) ?? D(0);
    const unbinned = onHand.sub(inBins);
    return { item: items.get(id)!, onHand: onHand.toString(), binned: inBins.toString(), unbinned: unbinned.gte(0) ? unbinned.toString() : "0", discrepancy: unbinned.lt(0) ? unbinned.neg().toString() : null };
  }).sort((a, b) => (a.discrepancy ? 0 : 1) - (b.discrepancy ? 0 : 1) || a.item.sku.localeCompare(b.item.sku));
}
export type BinReconciliationRow = Awaited<ReturnType<typeof getBinReconciliation>>[number];

// ---------------------------------------------------------------------------
// Movements (the scanner posts these)
// ---------------------------------------------------------------------------

const moveSchema = z.object({
  clientRequestId: uuid,
  kind: z.enum(["putaway", "move", "pick", "unbin"]),
  warehouseId: uuid.optional(),
  itemId: uuid.optional(),
  sku: z.string().trim().min(1).max(100).optional(),
  lotId: uuid.optional(),
  lotNumber: z.string().trim().min(1).max(100).optional(),
  from: z.string().trim().min(1).max(40).optional(),
  to: z.string().trim().min(1).max(40).optional(),
  quantity: z.number().finite().positive().max(1e9),
  reference: z.string().trim().min(1).max(200).optional(),
}).strict()
  .refine((d) => d.itemId || d.sku, "Scan or choose the item")
  .refine((d) => (d.kind === "putaway" ? !d.from && d.to : d.kind === "move" ? d.from && d.to : d.from && !d.to), "Give the locations this movement needs: putaway -> to, move -> from and to, pick / unbin -> from");

/** Records a bin movement. Locations are given by code (as scanned); items by id or SKU; lots by id or number. */
export async function recordBinMovement(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "wms:move");
  const parsed = moveSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid movement", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.binMovement.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (!prior.quantity.eq(d.quantity) || prior.kind !== d.kind) throw new ConflictError("clientRequestId was already used for a different movement");
    return { movement: prior, replayed: true };
  }
  const from = d.from ? await locationByCode(session, d.from) : null;
  const to = d.to ? await locationByCode(session, d.to) : null;
  const warehouseId = from?.warehouseId ?? to!.warehouseId;
  if (d.warehouseId && d.warehouseId !== warehouseId) throw new ValidationError("The location is not in the chosen warehouse");
  if (from && to && from.warehouseId !== to.warehouseId) throw new ValidationError("Both locations must be in the same warehouse -- use a stock transfer between warehouses");
  if (to && !to.isActive) throw new ConflictError(`Location ${to.code} is inactive`);
  const wh = await warehouseOrThrow(session, warehouseId);
  const item = d.itemId
    ? await prisma.item.findFirst({ where: { orgId: session.orgId, id: d.itemId }, select: { id: true, sku: true, uom: true } })
    : await prisma.item.findFirst({ where: { orgId: session.orgId, sku: { equals: d.sku!, mode: "insensitive" } }, select: { id: true, sku: true, uom: true } });
  if (!item) throw new NotFoundError(d.sku ? `Item ${d.sku}` : "Item");
  let lotId = d.lotId ?? null;
  if (!lotId && d.lotNumber) {
    const lot = await prisma.materialLot.findFirst({ where: { orgId: session.orgId, itemId: item.id, warehouseId, lotNumber: d.lotNumber } });
    if (!lot) throw new NotFoundError(`Lot ${d.lotNumber} of ${item.sku} in this warehouse`);
    lotId = lot.id;
  }
  const qty = D(d.quantity);

  const movement = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`bin:${warehouseId}:${item.id}`}))`;
    const bins = await binBalances(session.orgId, { warehouseId, itemId: item.id }, tx);
    if (from) {
      const here = bins.find((b) => b.locationId === from.id && b.lotId === lotId)?.quantity ?? D(0);
      if (here.lt(qty)) throw new ConflictError(`${from.code} holds ${here.toString()} ${item.uom} of ${item.sku}${lotId ? " in that lot" : ""}, not ${qty.toString()}`);
    }
    if (d.kind === "putaway") {
      const onHand = (await tx.stockBalance.findUnique({ where: { itemId_warehouseId: { itemId: item.id, warehouseId } } }))?.quantity ?? D(0);
      const binned = bins.reduce((s, b) => s.add(b.quantity), D(0));
      const unbinned = onHand.sub(binned);
      if (unbinned.lt(qty)) throw new ConflictError(`Only ${unbinned.gt(0) ? unbinned.toString() : "0"} ${item.uom} of ${item.sku} is on hand and not yet in a bin`);
      if (lotId) {
        const lot = (await listLotsWithRemaining(tx, session.orgId, item.id, warehouseId)).find((l) => l.id === lotId);
        if (!lot) throw new NotFoundError("Lot");
        const lotBinned = bins.filter((b) => b.lotId === lotId).reduce((s, b) => s.add(b.quantity), D(0));
        if (lot.remaining.sub(lotBinned).lt(qty)) throw new ConflictError(`Lot ${lot.lotNumber} has ${lot.remaining.sub(lotBinned).toString()} left to put away`);
      }
    }
    const m = await tx.binMovement.create({ data: { orgId: session.orgId, warehouseId, itemId: item.id, lotId, fromLocationId: from?.id ?? null, toLocationId: to?.id ?? null, quantity: qty, kind: d.kind, reference: d.reference ?? null, createdById: session.userId, clientRequestId: d.clientRequestId } });
    await recordAudit(tx, { orgId: session.orgId, branchId: wh.branchId, actorUserId: session.userId, entityType: "bin_movement", entityId: m.id, action: "create", afterValue: { kind: d.kind, sku: item.sku, quantity: qty.toString(), from: from?.code ?? null, to: to?.code ?? null } });
    return m;
  });
  return { movement, replayed: false };
}

export async function listBinMovements(session: AuthenticatedSession, input: { warehouseId?: string; itemId?: string; locationId?: string; limit?: number }) {
  assertCapability(session.role, "wms:read");
  const filter = { ...input, warehouseId: need(input.warehouseId, "a warehouse") };
  await warehouseOrThrow(session, filter.warehouseId);
  if ((filter.itemId && !uuid.safeParse(filter.itemId).success) || (filter.locationId && !uuid.safeParse(filter.locationId).success)) throw new ValidationError("Unknown item or location");
  const rows = await prisma.binMovement.findMany({
    where: { orgId: session.orgId, warehouseId: filter.warehouseId, ...(filter.itemId ? { itemId: filter.itemId } : {}), ...(filter.locationId ? { OR: [{ fromLocationId: filter.locationId }, { toLocationId: filter.locationId }] } : {}) },
    orderBy: { createdAt: "desc" }, take: Math.min(Math.max(filter.limit ?? 100, 1), 500),
  });
  const locs = new Map((await prisma.warehouseLocation.findMany({ where: { orgId: session.orgId, warehouseId: filter.warehouseId } })).map((l) => [l.id, l.code]));
  const items = new Map((await prisma.item.findMany({ where: { orgId: session.orgId, id: { in: [...new Set(rows.map((r) => r.itemId))] } }, select: { id: true, sku: true } })).map((i) => [i.id, i.sku]));
  const lots = new Map((await prisma.materialLot.findMany({ where: { orgId: session.orgId, id: { in: rows.flatMap((r) => (r.lotId ? [r.lotId] : [])) } }, select: { id: true, lotNumber: true } })).map((l) => [l.id, l.lotNumber]));
  return rows.map((r) => ({ id: r.id, kind: r.kind, sku: items.get(r.itemId) ?? "?", lotNumber: r.lotId ? lots.get(r.lotId) ?? null : null, from: r.fromLocationId ? locs.get(r.fromLocationId) ?? null : null, to: r.toLocationId ? locs.get(r.toLocationId) ?? null : null, quantity: r.quantity.toString(), reference: r.reference, createdAt: r.createdAt }));
}

// ---------------------------------------------------------------------------
// Directed putaway and picking
// ---------------------------------------------------------------------------

/**
 * Where to put stock away: locations already holding the same item and lot, then the same item, then empty
 * storage / picking locations. There is no bin capacity model: suggestions are by consolidation only.
 */
export async function suggestPutaway(session: AuthenticatedSession, input: { warehouseId?: string; itemId?: string; lotId?: string }) {
  assertCapability(session.role, "wms:read");
  const filter = { warehouseId: need(input.warehouseId, "a warehouse"), itemId: need(input.itemId, "an item"), lotId: input.lotId };
  await warehouseOrThrow(session, filter.warehouseId);
  const [locs, bins] = await Promise.all([
    prisma.warehouseLocation.findMany({ where: { orgId: session.orgId, warehouseId: filter.warehouseId, isActive: true }, orderBy: { code: "asc" } }),
    binBalances(session.orgId, { warehouseId: filter.warehouseId }),
  ]);
  const occupied = new Set(bins.map((b) => b.locationId));
  const sameLot = filter.lotId ? new Set(bins.filter((b) => b.itemId === filter.itemId && b.lotId === filter.lotId).map((b) => b.locationId)) : new Set<string>();
  const sameItem = new Set(bins.filter((b) => b.itemId === filter.itemId).map((b) => b.locationId));
  const usable = locs.filter((l) => l.kind === "storage" || l.kind === "picking");
  const out: { code: string; kind: string; reason: string }[] = [];
  for (const l of usable) if (sameLot.has(l.id)) out.push({ code: l.code, kind: l.kind, reason: "holds the same lot" });
  for (const l of usable) if (sameItem.has(l.id) && !sameLot.has(l.id)) out.push({ code: l.code, kind: l.kind, reason: "holds the same item" });
  for (const l of usable) if (!occupied.has(l.id)) out.push({ code: l.code, kind: l.kind, reason: "empty" });
  return out.slice(0, 10);
}

/**
 * Which bins to pick a quantity from: first-expiry-first-out by lot (no expiry last, then oldest received), from
 * picking locations before storage, skipping lots that are expired, on hold or quarantined and quarantine /
 * receiving locations. Reports any shortfall instead of over-allocating.
 */
export async function suggestPick(session: AuthenticatedSession, input: { warehouseId?: string; itemId?: string; quantity?: number }) {
  assertCapability(session.role, "wms:read");
  const filter = { warehouseId: need(input.warehouseId, "a warehouse"), itemId: need(input.itemId, "an item"), quantity: need(input.quantity, "the quantity to pick") };
  if (!uuid.safeParse(filter.itemId).success) throw new ValidationError("Unknown item");
  await warehouseOrThrow(session, filter.warehouseId);
  if (!(filter.quantity > 0)) throw new ValidationError("Give the quantity to pick");
  const [bins, locs, lots] = await Promise.all([
    binBalances(session.orgId, { warehouseId: filter.warehouseId, itemId: filter.itemId }),
    prisma.warehouseLocation.findMany({ where: { orgId: session.orgId, warehouseId: filter.warehouseId } }),
    listLotsWithRemaining(prisma, session.orgId, filter.itemId, filter.warehouseId),
  ]);
  const L = new Map(locs.map((l) => [l.id, l]));
  const lotOrder = new Map(lots.map((l, i) => [l.id, i]));
  const lotOk = new Map(lots.map((l) => [l.id, isAvailable(l)]));
  const rank = (k: string) => (k === "picking" ? 0 : k === "storage" ? 1 : k === "shipping" ? 2 : 9);
  const candidates = bins
    .filter((b) => b.quantity.gt(0) && rank(L.get(b.locationId)?.kind ?? "") < 9 && (b.lotId === null || lotOk.get(b.lotId)))
    .sort((a, b) => (a.lotId === null ? 1e9 : lotOrder.get(a.lotId)!) - (b.lotId === null ? 1e9 : lotOrder.get(b.lotId)!) || rank(L.get(a.locationId)!.kind) - rank(L.get(b.locationId)!.kind) || L.get(a.locationId)!.code.localeCompare(L.get(b.locationId)!.code));
  let left = D(filter.quantity);
  const picks: BinBalance[] = [];
  for (const c of candidates) {
    if (left.lte(0)) break;
    const take = Prisma.Decimal.min(left, c.quantity);
    picks.push({ ...c, quantity: take });
    left = left.sub(take);
  }
  return { lines: await describe(session.orgId, picks).then((rows) => rows.sort((a, b) => picks.findIndex((p) => p.locationId === a.location.id && (p.lotId ?? null) === (a.lot?.id ?? null)) - picks.findIndex((p) => p.locationId === b.location.id && (p.lotId ?? null) === (b.lot?.id ?? null)))), shortfall: left.gt(0) ? left.toString() : null };
}
