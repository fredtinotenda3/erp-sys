// Purchase requisitions (migration 20261213100000). See docs/PURCHASE_REQUISITIONS.md.
//
// A requisition is the internal "please buy this" before anyone talks to a supplier: who needs what, how
// much, by when, why. It is raised in a branch, submitted, then approved or rejected by someone other than
// the requester. Approved lines are turned into draft purchase orders (the buyer picks the supplier and
// enters real prices; estimates on the requisition are never copied as prices). A line can be split across
// several orders; what is ordered is the sum of its conversions whose PO is not cancelled.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc, ZERO } from "../receivables/ar-math";
import { createPurchaseOrder, getPurchaseOrder } from "./purchase-order-service";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");
const UNPURCHASABLE = new Set(["finished_good", "wip"]);

const lineSchema = z.object({
  itemId: z.string().uuid(),
  quantity: z.number().finite().positive("Quantity must be greater than zero").max(1e9).refine(hasAtMost4dp, "At most 4 decimal places"),
  neededBy: dateSchema.optional(),
  estimatedUnitPrice: z.number().finite().nonnegative().max(1e9).refine(hasAtMost4dp, "At most 4 decimal places").optional(),
  estimatedCurrency: z.string().trim().toUpperCase().length(3).optional(),
  notes: z.string().trim().min(1).max(500).optional(),
}).strict().refine((l) => (l.estimatedUnitPrice === undefined) === (l.estimatedCurrency === undefined), "An estimated price needs its currency (and the other way round)");

const createSchema = z.object({
  clientRequestId: z.string().uuid(),
  branchId: z.string().uuid(),
  purpose: z.string().trim().min(3, "Say what it's for (at least 3 characters)").max(500),
  neededBy: dateSchema.optional(),
  lines: z.array(lineSchema).min(1, "Add at least one line").max(100),
}).strict();

const updateSchema = z.object({
  purpose: z.string().trim().min(3).max(500).optional(),
  neededBy: dateSchema.nullable().optional(),
  lines: z.array(lineSchema).min(1).max(100).optional(),
}).strict().refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

const INCLUDE = {
  lines: {
    orderBy: { lineNo: "asc" },
    include: {
      item: { select: { id: true, sku: true, name: true, uom: true } },
      conversions: { include: { purchaseOrder: { select: { id: true, poNumber: true, status: true, supplier: { select: { name: true } } } } } },
    },
  },
} satisfies Prisma.PurchaseRequisitionInclude;
type Row = Prisma.PurchaseRequisitionGetPayload<{ include: typeof INCLUDE }>;

function scope(session: AuthenticatedSession): Prisma.PurchaseRequisitionWhereInput {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

function view(r: Row, names: Map<string, string>) {
  const lines = r.lines.map((l) => {
    const live = l.conversions.filter((c) => c.purchaseOrder.status !== "cancelled");
    const ordered = live.reduce((t, c) => t.add(c.quantity), ZERO);
    return {
      id: l.id, lineNo: l.lineNo, item: l.item, quantity: l.quantity.toString(), uom: l.uom, neededBy: l.neededBy ? isoDate(l.neededBy) : null,
      estimatedUnitPrice: l.estimatedUnitPrice?.toString() ?? null, estimatedCurrency: l.estimatedCurrency?.trim() ?? null, notes: l.notes,
      orderedQuantity: ordered.toString(), remainingQuantity: Prisma.Decimal.max(l.quantity.sub(ordered), ZERO).toString(),
      orders: l.conversions.map((c) => ({ purchaseOrderId: c.purchaseOrder.id, poNumber: c.purchaseOrder.poNumber, supplier: c.purchaseOrder.supplier.name, status: c.purchaseOrder.status, quantity: c.quantity.toString() })),
    };
  });
  // Estimated value per currency; lines without an estimate are counted, not guessed.
  const estimates = new Map<string, Prisma.Decimal>();
  for (const l of r.lines) if (l.estimatedUnitPrice && l.estimatedCurrency) estimates.set(l.estimatedCurrency.trim(), (estimates.get(l.estimatedCurrency.trim()) ?? ZERO).add(l.estimatedUnitPrice.mul(l.quantity)));
  const allOrdered = lines.every((l) => D(l.remainingQuantity).isZero());
  const anyOrdered = lines.some((l) => !D(l.orderedQuantity).isZero());
  return {
    id: r.id, requisitionNumber: r.requisitionNumber, branchId: r.branchId, status: r.status, purpose: r.purpose, neededBy: r.neededBy ? isoDate(r.neededBy) : null,
    requestedBy: r.createdById ? { id: r.createdById, name: names.get(r.createdById) ?? null } : null,
    submittedAt: r.submittedAt, decidedBy: r.decidedById ? { id: r.decidedById, name: names.get(r.decidedById) ?? null } : null, decidedAt: r.decidedAt, decisionNote: r.decisionNote,
    cancelledReason: r.cancelledReason, createdAt: r.createdAt,
    orderState: r.status !== "approved" && !anyOrdered ? null : allOrdered ? "ordered" : anyOrdered ? "partly_ordered" : "not_ordered",
    estimatedTotals: [...estimates].map(([currency, amount]) => ({ currency, amount: amount.toString() })),
    linesWithoutEstimate: r.lines.filter((l) => !l.estimatedUnitPrice).length,
    lines,
  };
}
export type RequisitionView = ReturnType<typeof view>;

async function userNames(ids: (string | null)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  if (!want.length) return new Map<string, string>();
  const users = await prisma.user.findMany({ where: { id: { in: want } }, select: { id: true, fullName: true } });
  return new Map(users.map((u) => [u.id, u.fullName]));
}

async function find(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.purchaseRequisition.findFirst({ where: { orgId: session.orgId, id, ...scope(session) }, include: INCLUDE });
}

export async function getRequisition(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "requisition:read");
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  return view(r, await userNames([r.createdById, r.decidedById]));
}

export async function listRequisitions(session: AuthenticatedSession, filter: { status?: string; mine?: boolean; limit?: number; offset?: number } = {}) {
  assertCapability(session.role, "requisition:read");
  const status = filter.status && ["draft", "submitted", "approved", "rejected", "cancelled"].includes(filter.status) ? (filter.status as Row["status"]) : undefined;
  const where: Prisma.PurchaseRequisitionWhereInput = { orgId: session.orgId, ...scope(session), ...(status ? { status } : {}), ...(filter.mine ? { createdById: session.userId } : {}) };
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 200);
  const [total, rows] = await Promise.all([
    prisma.purchaseRequisition.count({ where }),
    prisma.purchaseRequisition.findMany({ where, include: INCLUDE, orderBy: [{ createdAt: "desc" }], take: limit, skip: Math.max(filter.offset ?? 0, 0) }),
  ]);
  const names = await userNames(rows.flatMap((r) => [r.createdById, r.decidedById]));
  return { total, rows: rows.map((r) => view(r, names)) };
}

async function checkLines(session: AuthenticatedSession, lines: z.infer<typeof lineSchema>[]) {
  const ids = [...new Set(lines.map((l) => l.itemId))];
  const items = await prisma.item.findMany({ where: { orgId: session.orgId, id: { in: ids } } });
  if (items.length !== ids.length) throw new ValidationError("One or more items do not belong to this organization");
  for (const it of items) {
    if (!it.isActive) throw new ValidationError(`Item ${it.sku} is inactive`);
    if (UNPURCHASABLE.has(it.itemType)) throw new ValidationError(`Item ${it.sku} is made, not bought`);
  }
  const currencies = [...new Set(lines.map((l) => l.estimatedCurrency).filter((c): c is string => !!c))];
  if (currencies.length && (await prisma.currency.count({ where: { code: { in: currencies } } })) !== currencies.length) throw new ValidationError("Unknown estimate currency");
  const today = todayUtc().getTime();
  for (const [i, l] of lines.entries()) if (l.neededBy && parseIsoDate(l.neededBy)!.getTime() < today) throw new ValidationError(`Line ${i + 1}: the needed-by date is in the past`);
  const uom = new Map(items.map((i) => [i.id, i.uom]));
  return lines.map((l, i) => ({
    orgId: session.orgId, lineNo: i + 1, itemId: l.itemId, quantity: D(l.quantity), uom: uom.get(l.itemId)!,
    neededBy: l.neededBy ? parseIsoDate(l.neededBy) : null, estimatedUnitPrice: l.estimatedUnitPrice !== undefined ? D(l.estimatedUnitPrice) : null,
    estimatedCurrency: l.estimatedCurrency ?? null, notes: l.notes ?? null,
  }));
}

/** 201 new / 200 replayed. */
export async function createRequisition(session: AuthenticatedSession, input: unknown): Promise<{ requisition: RequisitionView; replayed: boolean }> {
  assertCapability(session.role, "requisition:create");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid requisition", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.purchaseRequisition.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.createdById !== session.userId || prior.branchId !== d.branchId) throw new ConflictError("clientRequestId was already used for a different requisition");
    return { requisition: await getRequisition(session, prior.id), replayed: true };
  }
  assertBranchAccess(session, d.branchId);
  const branch = await prisma.branch.findFirst({ where: { orgId: session.orgId, id: d.branchId } });
  if (!branch?.isActive) throw new ValidationError("branchId is not an active branch of this organization");
  if (d.neededBy && parseIsoDate(d.neededBy)!.getTime() < todayUtc().getTime()) throw new ValidationError("The needed-by date is in the past");
  const lines = await checkLines(session, d.lines);
  const id = await prisma.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"requisition_number:" + session.orgId}))`;
    const last = await tx.$queryRaw<{ n: number | null }[]>`SELECT MAX(substring(requisition_number from '^PR-([0-9]+)$')::int) AS n FROM purchase_requisition WHERE org_id = ${session.orgId}::uuid`;
    const requisitionNumber = `PR-${String((last[0]?.n ?? 0) + 1).padStart(5, "0")}`;
    const r = await tx.purchaseRequisition.create({ data: { orgId: session.orgId, branchId: d.branchId, requisitionNumber, purpose: d.purpose, neededBy: d.neededBy ? parseIsoDate(d.neededBy) : null, clientRequestId: d.clientRequestId, createdById: session.userId } });
    await tx.purchaseRequisitionLine.createMany({ data: lines.map((l) => ({ ...l, requisitionId: r.id })) });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "purchase_requisition", entityId: r.id, action: "create", afterValue: { requisitionNumber, lines: lines.length } });
    return r.id;
  });
  return { requisition: await getRequisition(session, id), replayed: false };
}

/** Draft only, by its requester. */
export async function updateRequisition(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "requisition:create");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid requisition update", parsed.error.issues);
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  if (r.createdById !== session.userId) throw new ForbiddenError("Only the requester can edit their requisition");
  if (r.status !== "draft") throw new ConflictError("Only a draft can be edited");
  const d = parsed.data;
  if (d.neededBy && parseIsoDate(d.neededBy)!.getTime() < todayUtc().getTime()) throw new ValidationError("The needed-by date is in the past");
  const lines = d.lines ? await checkLines(session, d.lines) : null;
  await prisma.$transaction(async (tx) => {
    const res = await tx.purchaseRequisition.updateMany({ where: { id: r.id, status: "draft" }, data: { ...(d.purpose !== undefined ? { purpose: d.purpose } : {}), ...(d.neededBy !== undefined ? { neededBy: d.neededBy ? parseIsoDate(d.neededBy) : null } : {}), updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This requisition changed meanwhile -- reload");
    if (lines) {
      await tx.purchaseRequisitionLine.deleteMany({ where: { requisitionId: r.id } });
      await tx.purchaseRequisitionLine.createMany({ data: lines.map((l) => ({ ...l, requisitionId: r.id })) });
    }
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "purchase_requisition", entityId: r.id, action: "update", afterValue: { purpose: d.purpose, neededBy: d.neededBy, lines: lines?.length } });
  });
  return getRequisition(session, r.id);
}

async function transition(session: AuthenticatedSession, id: string, from: Row["status"][], to: Row["status"], data: Prisma.PurchaseRequisitionUpdateManyMutationInput, reason?: string) {
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  if (r.status === to) return { r, changed: false };
  if (!from.includes(r.status)) throw new ConflictError(`A ${r.status} requisition can't become ${to}`);
  await prisma.$transaction(async (tx) => {
    const res = await tx.purchaseRequisition.updateMany({ where: { id: r.id, status: r.status }, data: { ...data, status: to, updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This requisition changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "purchase_requisition", entityId: r.id, action: "transition", beforeValue: { status: r.status }, afterValue: { status: to }, ...(reason ? { reason } : {}) });
  });
  return { r, changed: true };
}

export async function submitRequisition(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "requisition:create");
  const r = await find(session, id);
  if (r && r.createdById !== session.userId) throw new ForbiddenError("Only the requester can submit their requisition");
  await transition(session, id, ["draft"], "submitted", { submittedAt: new Date() });
  return getRequisition(session, id);
}

/** Back to draft for changes (requester, while still submitted). */
export async function withdrawRequisition(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "requisition:create");
  const r = await find(session, id);
  if (r && r.createdById !== session.userId) throw new ForbiddenError("Only the requester can withdraw their requisition");
  await transition(session, id, ["submitted"], "draft", { submittedAt: null });
  return getRequisition(session, id);
}

const decisionSchema = z.object({ decision: z.enum(["approve", "reject"]), note: z.string().trim().max(500).optional() }).strict()
  .refine((d) => d.decision === "approve" || (d.note?.length ?? 0) >= 5, "Give a reason of at least 5 characters to reject");

export async function decideRequisition(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "requisition:approve");
  const parsed = decisionSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid decision", parsed.error.issues);
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  if (r.createdById === session.userId) throw new ForbiddenError("You can't approve or reject your own requisition");
  const to = parsed.data.decision === "approve" ? "approved" : "rejected";
  await transition(session, id, ["submitted"], to, { decidedById: session.userId, decidedAt: new Date(), decisionNote: parsed.data.note || null }, parsed.data.note);
  return getRequisition(session, id);
}

/** The requester (draft / submitted) or an approver (also approved: closes what is not yet ordered). */
export async function cancelRequisition(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "requisition:read");
  const parsed = z.object({ reason: z.string().trim().min(5).max(500) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Give a reason of at least 5 characters", parsed.error.issues);
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  const mine = r.createdById === session.userId;
  const approver = ["OWNER_ADMIN", "OPERATIONS_MANAGER", "FINANCE_MANAGER"].includes(session.role);
  if (r.status === "approved" ? !approver : !(mine || approver)) throw new ForbiddenError("You can't cancel this requisition");
  await transition(session, id, ["draft", "submitted", "approved"], "cancelled", { cancelledReason: parsed.data.reason }, parsed.data.reason);
  return getRequisition(session, id);
}

const convertSchema = z.object({
  clientRequestId: z.string().uuid(),
  supplierId: z.string().uuid(),
  currency: z.string().trim().toUpperCase().length(3),
  requestedDeliveryDate: dateSchema.optional(),
  lines: z.array(z.object({
    requisitionLineId: z.string().uuid(),
    quantity: z.number().finite().positive().max(1e9).refine(hasAtMost4dp, "At most 4 decimal places"),
    unitPrice: z.number().finite().nonnegative().max(1e9).refine(hasAtMost4dp, "At most 4 decimal places"),
  }).strict()).min(1).max(100).refine((ls) => new Set(ls.map((l) => l.requisitionLineId)).size === ls.length, "Each requisition line may appear only once"),
}).strict();

/**
 * Turns approved lines into ONE draft purchase order for the chosen supplier, at the prices the buyer enters.
 * The PO and its conversion trail are written in one transaction; the database refuses ordering more than a
 * line's remaining quantity even under concurrency. 201 new / 200 replayed (same clientRequestId).
 */
export async function convertRequisition(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "purchase_order:create");
  assertCapability(session.role, "requisition:read");
  const parsed = convertSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid order", parsed.error.issues);
  const d = parsed.data;
  const r = await find(session, id);
  if (!r) throw new NotFoundError("Requisition");
  const prior = await prisma.purchaseRequisitionConversion.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (!r.lines.some((l) => l.id === prior.requisitionLineId)) throw new ConflictError("clientRequestId was already used for a different order");
    return { purchaseOrder: await getPurchaseOrder(session, prior.purchaseOrderId), replayed: true };
  }
  if (r.status !== "approved") throw new ConflictError("Only an approved requisition can be ordered");
  const supplier = await prisma.supplier.findFirst({ where: { orgId: session.orgId, id: d.supplierId } });
  if (supplier?.qualificationStatus === "blocked") throw new ConflictError(`${supplier.name} is blocked: choose another supplier`);
  const byId = new Map(r.lines.map((l) => [l.id, l]));
  const chosen = d.lines.map((x, i) => {
    const l = byId.get(x.requisitionLineId);
    if (!l) throw new ValidationError(`Line ${i + 1} is not a line of ${r.requisitionNumber}`);
    const ordered = l.conversions.filter((c) => c.purchaseOrder.status !== "cancelled").reduce((t, c) => t.add(c.quantity), ZERO);
    if (D(x.quantity).greaterThan(l.quantity.sub(ordered))) throw new ConflictError(`${l.item.sku}: only ${l.quantity.sub(ordered).toString()} ${l.uom} is left to order`);
    return { l, x };
  });
  const neededDates = chosen.map((c) => c.l.neededBy ?? r.neededBy).filter((x): x is Date => !!x);
  const requestedDeliveryDate = d.requestedDeliveryDate ?? (neededDates.length ? isoDate(new Date(Math.min(...neededDates.map((x) => x.getTime())))) : undefined);
  const po = await createPurchaseOrder(session, {
    branchId: r.branchId, supplierId: d.supplierId, currency: d.currency, ...(requestedDeliveryDate ? { requestedDeliveryDate } : {}),
    notes: `From ${r.requisitionNumber}: ${r.purpose}`.slice(0, 2000),
    lines: chosen.map(({ l, x }) => ({ itemId: l.itemId, quantity: x.quantity, uom: l.uom, unitPrice: x.unitPrice })),
  }, {
    afterCreate: async (tx, poId) => {
      const poLines = await tx.purchaseOrderLine.findMany({ where: { poId }, orderBy: { lineNo: "asc" } });
      for (const [i, { l, x }] of chosen.entries()) {
        await tx.purchaseRequisitionConversion.create({ data: { orgId: session.orgId, requisitionLineId: l.id, purchaseOrderId: poId, purchaseOrderLineId: poLines[i]!.id, quantity: D(x.quantity), clientRequestId: d.clientRequestId, createdById: session.userId } });
      }
      await recordAudit(tx, { orgId: session.orgId, branchId: r.branchId, actorUserId: session.userId, entityType: "purchase_requisition", entityId: r.id, action: "update", afterValue: { orderedOn: poId, lines: chosen.length } });
    },
  });
  return { purchaseOrder: po, replayed: false };
}
