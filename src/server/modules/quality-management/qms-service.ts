// Quality management (migration 20261214120000). See docs/QUALITY_MANAGEMENT.md.
//
//  - Incoming inspection (IQC) of goods-receipt lines against an incoming-stage plan; a failure raises an NCR.
//  - Non-conformances (NCR) from any source, with containment, disposition and root cause.
//  - CAPA with owners, due dates and independent verification.
//  - SPC: individuals / moving-range charts and capability (Cp, Cpk) from recorded measurements -- job
//    inspections (quality_measurement) and incoming inspections together, per characteristic.
//  - Calibration: instruments, calibration history, and a hard stop on using an uncalibrated instrument.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { isoDate, parseIsoDate, todayUtc } from "../receivables/ar-math";

const D = (v: Prisma.Decimal | number | string) => new Prisma.Decimal(v);
const DAY = 86_400_000;
const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use the format YYYY-MM-DD").refine((s) => parseIsoDate(s) !== null, "Not a real date");
const branchScope = (s: AuthenticatedSession) => (s.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...s.branchIds] } });

async function nextNumber(tx: Prisma.TransactionClient, orgId: string, table: "nonconformance" | "capa", prefix: string, column: string) {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${table}_number:${orgId}`}))`;
  const rows = await tx.$queryRawUnsafe<{ n: number | null }[]>(`SELECT MAX(substring(${column} from '^${prefix}-([0-9]+)$')::int) AS n FROM ${table} WHERE org_id = $1::uuid`, orgId);
  return `${prefix}-${String((rows[0]?.n ?? 0) + 1).padStart(5, "0")}`;
}

// ---------------------------------------------------------------------------
// Non-conformances
// ---------------------------------------------------------------------------

const ncrSchema = z.object({
  clientRequestId: z.string().uuid(),
  branchId: z.string().uuid(),
  source: z.enum(["incoming", "in_process", "final", "customer", "supplier", "internal"]),
  severity: z.enum(["minor", "major", "critical"]).default("minor"),
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(3).max(4000),
  itemId: z.string().uuid().optional(),
  lotRef: z.string().trim().min(1).max(100).optional(),
  quantity: z.number().finite().positive().max(1e9).optional(),
  uom: z.string().trim().min(1).max(20).optional(),
  goodsReceiptId: z.string().uuid().optional(),
  jobId: z.string().uuid().optional(),
  qualityRecordId: z.string().uuid().optional(),
  supplierId: z.string().uuid().optional(),
  customerId: z.string().uuid().optional(),
  containment: z.string().trim().min(3).max(2000).optional(),
}).strict().refine((d) => d.source !== "customer" || d.customerId, "A customer complaint names the customer");

async function createNcrTx(tx: Prisma.TransactionClient, session: AuthenticatedSession, d: z.infer<typeof ncrSchema>) {
  const ncrNumber = await nextNumber(tx, session.orgId, "nonconformance", "NCR", "ncr_number");
  const n = await tx.nonconformance.create({
    data: {
      orgId: session.orgId, branchId: d.branchId, ncrNumber, source: d.source, severity: d.severity, title: d.title, description: d.description, itemId: d.itemId ?? null, lotRef: d.lotRef ?? null,
      quantity: d.quantity !== undefined ? D(d.quantity) : null, uom: d.uom ?? null, goodsReceiptId: d.goodsReceiptId ?? null, jobId: d.jobId ?? null, qualityRecordId: d.qualityRecordId ?? null,
      supplierId: d.supplierId ?? null, customerId: d.customerId ?? null, containment: d.containment ?? null, clientRequestId: d.clientRequestId, createdById: session.userId,
    },
  });
  await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId, actorUserId: session.userId, entityType: "nonconformance", entityId: n.id, action: "create", afterValue: { ncrNumber, source: d.source, severity: d.severity } });
  return n;
}

/** 201 new / 200 replayed. */
export async function createNonconformance(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "qms:manage");
  const parsed = ncrSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid non-conformance", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.nonconformance.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) {
    if (prior.title !== d.title) throw new ConflictError("clientRequestId was already used for a different non-conformance");
    return { nonconformance: await getNonconformance(session, prior.id), replayed: true };
  }
  assertBranchAccess(session, d.branchId);
  const checks: [string | undefined, () => Promise<unknown>, string][] = [
    [d.itemId, () => prisma.item.findFirst({ where: { orgId: session.orgId, id: d.itemId } }), "item"],
    [d.goodsReceiptId, () => prisma.goodsReceipt.findFirst({ where: { orgId: session.orgId, id: d.goodsReceiptId } }), "goods receipt"],
    [d.jobId, () => prisma.productionJob.findFirst({ where: { orgId: session.orgId, id: d.jobId } }), "job"],
    [d.qualityRecordId, () => prisma.qualityRecord.findFirst({ where: { orgId: session.orgId, id: d.qualityRecordId } }), "quality record"],
    [d.supplierId, () => prisma.supplier.findFirst({ where: { orgId: session.orgId, id: d.supplierId } }), "supplier"],
    [d.customerId, () => prisma.customer.findFirst({ where: { orgId: session.orgId, id: d.customerId } }), "customer"],
  ];
  for (const [v, f, label] of checks) if (v && !(await f())) throw new ValidationError(`The ${label} is not part of this organization`);
  const n = await prisma.$transaction((tx) => createNcrTx(tx, session, d));
  return { nonconformance: await getNonconformance(session, n.id), replayed: false };
}

async function findNcr(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.nonconformance.findFirst({ where: { orgId: session.orgId, id, ...branchScope(session) }, include: { capas: { orderBy: { createdAt: "asc" } } } });
}

function capaView(c: Prisma.CapaGetPayload<object>, names: Map<string, string>) {
  return {
    id: c.id, capaNumber: c.capaNumber, ncrId: c.ncrId, kind: c.kind, title: c.title, description: c.description, owner: { id: c.ownerUserId, name: names.get(c.ownerUserId) ?? null },
    dueDate: isoDate(c.dueDate), overdue: ["open", "implemented"].includes(c.status) && c.dueDate < todayUtc(), status: c.status, actionTaken: c.actionTaken,
    implementedBy: c.implementedById ? names.get(c.implementedById) ?? null : null, implementedById: c.implementedById, implementedAt: c.implementedAt,
    verificationNote: c.verificationNote, verifiedBy: c.verifiedById ? names.get(c.verifiedById) ?? null : null, verifiedAt: c.verifiedAt, cancelledReason: c.cancelledReason, createdAt: c.createdAt,
  };
}
export type CapaView = ReturnType<typeof capaView>;

async function names(ids: (string | null | undefined)[]) {
  const want = [...new Set(ids.filter((x): x is string => !!x))];
  return new Map((await prisma.user.findMany({ where: { id: { in: want } }, select: { id: true, fullName: true } })).map((u) => [u.id, u.fullName]));
}

export async function getNonconformance(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "quality:read");
  const n = await findNcr(session, id);
  if (!n) throw new NotFoundError("Non-conformance");
  const [item, supplier, customer, job, receipt, nm] = await Promise.all([
    n.itemId ? prisma.item.findUnique({ where: { id: n.itemId }, select: { id: true, sku: true, name: true } }) : null,
    n.supplierId ? prisma.supplier.findUnique({ where: { id: n.supplierId }, select: { id: true, name: true } }) : null,
    n.customerId ? prisma.customer.findUnique({ where: { id: n.customerId }, select: { id: true, name: true } }) : null,
    n.jobId ? prisma.productionJob.findUnique({ where: { id: n.jobId }, select: { id: true, jobNumber: true } }) : null,
    n.goodsReceiptId ? prisma.goodsReceipt.findUnique({ where: { id: n.goodsReceiptId }, select: { id: true, poId: true } }) : null,
    names([n.createdById, n.closedById, ...n.capas.flatMap((c) => [c.ownerUserId, c.implementedById, c.verifiedById])]),
  ]);
  return {
    id: n.id, ncrNumber: n.ncrNumber, branchId: n.branchId, source: n.source, severity: n.severity, title: n.title, description: n.description, status: n.status,
    item, lotRef: n.lotRef, quantity: n.quantity?.toString() ?? null, uom: n.uom, supplier, customer, job, receipt, qualityRecordId: n.qualityRecordId,
    containment: n.containment, rootCause: n.rootCause, disposition: n.disposition, dispositionNote: n.dispositionNote,
    raisedBy: n.createdById ? nm.get(n.createdById) ?? null : null, closedBy: n.closedById ? nm.get(n.closedById) ?? null : null, closedAt: n.closedAt, cancelledReason: n.cancelledReason, createdAt: n.createdAt,
    capas: n.capas.map((c) => capaView(c, nm)),
  };
}
export type NcrView = Awaited<ReturnType<typeof getNonconformance>>;

export async function listNonconformances(session: AuthenticatedSession, filter: { status?: string; source?: string; supplierId?: string; open?: boolean } = {}) {
  assertCapability(session.role, "quality:read");
  const rows = await prisma.nonconformance.findMany({
    where: { orgId: session.orgId, ...branchScope(session), ...(filter.status ? { status: filter.status } : {}), ...(filter.open ? { status: { in: ["open", "investigating", "dispositioned"] } } : {}), ...(filter.source ? { source: filter.source } : {}), ...(filter.supplierId ? { supplierId: filter.supplierId } : {}) },
    include: { capas: { select: { status: true } } }, orderBy: { createdAt: "desc" }, take: 200,
  });
  return rows.map((n) => ({ id: n.id, ncrNumber: n.ncrNumber, source: n.source, severity: n.severity, title: n.title, status: n.status, disposition: n.disposition, createdAt: n.createdAt, openCapas: n.capas.filter((c) => ["open", "implemented"].includes(c.status)).length }));
}

const ncrUpdateSchema = z.object({
  action: z.enum(["investigate", "disposition", "close", "cancel", "update"]),
  severity: z.enum(["minor", "major", "critical"]).optional(),
  containment: z.string().trim().min(3).max(2000).optional(),
  rootCause: z.string().trim().min(3).max(2000).optional(),
  disposition: z.enum(["use_as_is", "rework", "scrap", "return_to_supplier", "other"]).optional(),
  dispositionNote: z.string().trim().min(3).max(2000).optional(),
  reason: z.string().trim().min(5).max(500).optional(),
}).strict();

/** Moves an NCR through investigation, disposition and closure (or cancels it), recording what was decided. */
export async function updateNonconformance(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "qms:manage");
  const parsed = ncrUpdateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  const d = parsed.data;
  const n = await findNcr(session, id);
  if (!n) throw new NotFoundError("Non-conformance");
  if (["closed", "cancelled"].includes(n.status)) throw new ConflictError(`A ${n.status} non-conformance is final`);
  const allowed: Record<string, string[]> = { investigate: ["open"], disposition: ["open", "investigating"], close: ["dispositioned"], cancel: ["open", "investigating"], update: ["open", "investigating", "dispositioned"] };
  if (!allowed[d.action]!.includes(n.status)) throw new ConflictError(`A ${n.status} non-conformance can't be ${d.action === "update" ? "updated" : `moved to ${d.action}`}`);
  if (d.action === "close" && n.capas.some((c) => ["open", "implemented"].includes(c.status))) throw new ConflictError("Every CAPA of this non-conformance must be verified or cancelled before it is closed");
  const data: Prisma.NonconformanceUpdateManyMutationInput = {
    ...(d.severity ? { severity: d.severity } : {}), ...(d.containment ? { containment: d.containment } : {}), ...(d.rootCause ? { rootCause: d.rootCause } : {}),
  };
  if (d.action === "investigate") data.status = "investigating";
  if (d.action === "disposition") {
    if (!d.disposition) throw new ValidationError("Choose a disposition");
    Object.assign(data, { status: "dispositioned", disposition: d.disposition, dispositionNote: d.dispositionNote ?? null });
  }
  if (d.action === "close") {
    if (!(d.rootCause ?? n.rootCause)) throw new ValidationError("Record the root cause before closing");
    Object.assign(data, { status: "closed", closedAt: new Date(), closedById: session.userId });
  }
  if (d.action === "cancel") {
    if (!d.reason) throw new ValidationError("Give a reason to cancel");
    Object.assign(data, { status: "cancelled", cancelledReason: d.reason });
  }
  await prisma.$transaction(async (tx) => {
    const res = await tx.nonconformance.updateMany({ where: { id: n.id, status: n.status }, data: { ...data, updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This non-conformance changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: n.branchId, actorUserId: session.userId, entityType: "nonconformance", entityId: n.id, action: d.action === "update" ? "update" : "transition", beforeValue: { status: n.status }, afterValue: { ...d } });
  });
  return getNonconformance(session, n.id);
}

// ---------------------------------------------------------------------------
// CAPA
// ---------------------------------------------------------------------------

const capaSchema = z.object({
  clientRequestId: z.string().uuid(),
  ncrId: z.string().uuid().optional(),
  kind: z.enum(["corrective", "preventive"]),
  title: z.string().trim().min(3).max(200),
  description: z.string().trim().min(3).max(4000),
  ownerUserId: z.string().uuid(),
  dueDate: dateSchema,
}).strict();

export async function createCapa(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "qms:manage");
  const parsed = capaSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid CAPA", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.capa.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) return { capa: await getCapa(session, prior.id), replayed: true };
  if (d.ncrId) {
    const n = await findNcr(session, d.ncrId);
    if (!n) throw new NotFoundError("Non-conformance");
    if (["closed", "cancelled"].includes(n.status)) throw new ConflictError(`The non-conformance is ${n.status}`);
  }
  if (!(await prisma.user.findFirst({ where: { orgId: session.orgId, id: d.ownerUserId } }))) throw new ValidationError("The owner is not a user of this organization");
  const c = await prisma.$transaction(async (tx) => {
    const capaNumber = await nextNumber(tx, session.orgId, "capa", "CAPA", "capa_number");
    const row = await tx.capa.create({ data: { orgId: session.orgId, capaNumber, ncrId: d.ncrId ?? null, kind: d.kind, title: d.title, description: d.description, ownerUserId: d.ownerUserId, dueDate: parseIsoDate(d.dueDate)!, clientRequestId: d.clientRequestId, createdById: session.userId } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "capa", entityId: row.id, action: "create", afterValue: { capaNumber, kind: d.kind, ncrId: d.ncrId } });
    return row;
  });
  return { capa: await getCapa(session, c.id), replayed: false };
}

export async function getCapa(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "quality:read");
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("CAPA");
  const c = await prisma.capa.findFirst({ where: { orgId: session.orgId, id } });
  if (!c) throw new NotFoundError("CAPA");
  return capaView(c, await names([c.ownerUserId, c.implementedById, c.verifiedById]));
}

export async function listCapas(session: AuthenticatedSession, filter: { status?: string; mine?: boolean } = {}) {
  assertCapability(session.role, "quality:read");
  const rows = await prisma.capa.findMany({ where: { orgId: session.orgId, ...(filter.status ? { status: filter.status } : {}), ...(filter.mine ? { ownerUserId: session.userId } : {}) }, orderBy: [{ dueDate: "asc" }], take: 200 });
  const nm = await names(rows.flatMap((c) => [c.ownerUserId, c.implementedById, c.verifiedById]));
  return rows.map((c) => capaView(c, nm));
}

/** implement (the owner or a QMS manager), verify / reject (someone other than the implementer), cancel. */
export async function progressCapa(session: AuthenticatedSession, id: string, input: unknown) {
  const parsed = z.object({ action: z.enum(["implement", "verify", "reject", "cancel"]), note: z.string().trim().min(3).max(4000) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Give a note of at least 3 characters", parsed.error.issues);
  const { action, note } = parsed.data;
  const c = await prisma.capa.findFirst({ where: { orgId: session.orgId, id } });
  if (!c) throw new NotFoundError("CAPA");
  let from: string;
  let data: Prisma.CapaUpdateManyMutationInput;
  if (action === "implement") {
    if (c.ownerUserId !== session.userId) assertCapability(session.role, "qms:manage");
    else if (!hasCapability(session.role, "quality:read")) assertCapability(session.role, "quality:read");
    from = "open";
    data = { status: "implemented", actionTaken: note, implementedById: session.userId, implementedAt: new Date() };
  } else if (action === "verify" || action === "reject") {
    assertCapability(session.role, "capa:verify");
    if (c.implementedById === session.userId) throw new ForbiddenError("The person who implemented a CAPA can't verify it");
    from = "implemented";
    data = action === "verify" ? { status: "verified", verificationNote: note, verifiedById: session.userId, verifiedAt: new Date() } : { status: "open", verificationNote: `Not effective: ${note}` };
  } else {
    assertCapability(session.role, "qms:manage");
    from = "open";
    data = { status: "cancelled", cancelledReason: note };
  }
  if (c.status !== from) throw new ConflictError(`A ${c.status} CAPA can't be ${action === "reject" ? "rejected" : `${action}ed`}`);
  await prisma.$transaction(async (tx) => {
    const res = await tx.capa.updateMany({ where: { id: c.id, status: from }, data: { ...data, updatedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This CAPA changed meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "capa", entityId: c.id, action: "transition", beforeValue: { status: c.status }, afterValue: { status: data.status }, reason: note });
  });
  return getCapa(session, c.id);
}

// ---------------------------------------------------------------------------
// Calibration
// ---------------------------------------------------------------------------

function instrumentView(i: Prisma.MeasuringInstrumentGetPayload<object>) {
  const today = todayUtc();
  const due = i.nextDueOn;
  return {
    id: i.id, code: i.code, name: i.name, location: i.location, intervalDays: i.intervalDays, status: i.status,
    lastCalibratedOn: i.lastCalibratedOn ? isoDate(i.lastCalibratedOn) : null, nextDueOn: due ? isoDate(due) : null,
    calibrationState: i.status !== "in_service" ? i.status : !due ? "never_calibrated" : due < today ? "overdue" : due.getTime() - today.getTime() <= 14 * DAY ? "due_soon" : "ok",
    usable: i.status === "in_service" && !!due && due >= today,
  };
}
export type InstrumentView = ReturnType<typeof instrumentView>;

export async function listInstruments(session: AuthenticatedSession) {
  assertCapability(session.role, "quality:read");
  return (await prisma.measuringInstrument.findMany({ where: { orgId: session.orgId }, orderBy: { code: "asc" } })).map(instrumentView);
}

export async function createInstrument(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "calibration:manage");
  const parsed = z.object({ code: z.string().trim().min(1).max(40), name: z.string().trim().min(1).max(120), location: z.string().trim().min(1).max(120).optional(), intervalDays: z.number().int().min(1).max(3660) }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid instrument", parsed.error.issues);
  try {
    return await prisma.$transaction(async (tx) => {
      const i = await tx.measuringInstrument.create({ data: { orgId: session.orgId, ...parsed.data, location: parsed.data.location ?? null, createdById: session.userId } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "measuring_instrument", entityId: i.id, action: "create", afterValue: parsed.data });
      return instrumentView(i);
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(`Instrument code "${parsed.data.code}" is already used`);
    throw err;
  }
}

/** Records a calibration: pass / adjusted -> in service until the next due date; fail -> out of service. */
export async function recordCalibration(session: AuthenticatedSession, instrumentId: string, input: unknown) {
  assertCapability(session.role, "calibration:manage");
  const parsed = z.object({ calibratedOn: dateSchema, result: z.enum(["pass", "adjusted", "fail"]), performedBy: z.string().trim().min(2).max(200), certificateRef: z.string().trim().min(1).max(200).optional(), notes: z.string().trim().min(1).max(2000).optional() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid calibration", parsed.error.issues);
  const d = parsed.data;
  const i = await prisma.measuringInstrument.findFirst({ where: { orgId: session.orgId, id: instrumentId } });
  if (!i) throw new NotFoundError("Instrument");
  if (i.status === "retired") throw new ConflictError("The instrument is retired");
  const on = parseIsoDate(d.calibratedOn)!;
  if (on > todayUtc()) throw new ValidationError("A calibration can't be dated in the future");
  const next = d.result === "fail" ? null : new Date(on.getTime() + i.intervalDays * DAY);
  await prisma.$transaction(async (tx) => {
    await tx.calibrationRecord.create({ data: { orgId: session.orgId, instrumentId: i.id, calibratedOn: on, result: d.result, performedBy: d.performedBy, certificateRef: d.certificateRef ?? null, notes: d.notes ?? null, nextDueOn: next, createdById: session.userId } });
    await tx.measuringInstrument.update({ where: { id: i.id }, data: d.result === "fail" ? { status: "out_of_service", lastCalibratedOn: on } : { status: "in_service", lastCalibratedOn: on, nextDueOn: next } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "measuring_instrument", entityId: i.id, action: "update", afterValue: { calibration: d.result, nextDueOn: next ? isoDate(next) : null } });
  });
  return getInstrument(session, i.id);
}

export async function retireInstrument(session: AuthenticatedSession, instrumentId: string) {
  assertCapability(session.role, "calibration:manage");
  const i = await prisma.measuringInstrument.findFirst({ where: { orgId: session.orgId, id: instrumentId } });
  if (!i) throw new NotFoundError("Instrument");
  await prisma.$transaction(async (tx) => {
    await tx.measuringInstrument.update({ where: { id: i.id }, data: { status: "retired" } });
    await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "measuring_instrument", entityId: i.id, action: "update", afterValue: { status: "retired" } });
  });
  return getInstrument(session, i.id);
}

export async function getInstrument(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "quality:read");
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Instrument");
  const i = await prisma.measuringInstrument.findFirst({ where: { orgId: session.orgId, id }, include: { calibrations: { orderBy: { calibratedOn: "desc" } } } });
  if (!i) throw new NotFoundError("Instrument");
  return { ...instrumentView(i), history: i.calibrations.map((c) => ({ id: c.id, calibratedOn: isoDate(c.calibratedOn), result: c.result, performedBy: c.performedBy, certificateRef: c.certificateRef, notes: c.notes, nextDueOn: c.nextDueOn ? isoDate(c.nextDueOn) : null })) };
}

// ---------------------------------------------------------------------------
// Incoming inspection (IQC)
// ---------------------------------------------------------------------------

const iqcSchema = z.object({
  clientRequestId: z.string().uuid(),
  goodsReceiptLineId: z.string().uuid(),
  planId: z.string().uuid().optional(),
  sampleQty: z.number().finite().positive().max(1e9),
  defectiveQty: z.number().finite().min(0).max(1e9).default(0),
  measurements: z.array(z.object({ characteristicId: z.string().uuid(), value: z.number().finite(), instrumentId: z.string().uuid().optional() }).strict()).max(100).default([]),
  notes: z.string().trim().min(1).max(2000).optional(),
}).strict().refine((d) => d.defectiveQty <= d.sampleQty, "Defective units can't exceed the sample");

/** Records an incoming inspection. Any defective unit or failed measurement fails it and raises an NCR. */
export async function recordReceiptInspection(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "qms:manage");
  const parsed = iqcSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid inspection", parsed.error.issues);
  const d = parsed.data;
  const prior = await prisma.receiptInspection.findFirst({ where: { orgId: session.orgId, clientRequestId: d.clientRequestId } });
  if (prior) return { inspection: await getReceiptInspection(session, prior.id), replayed: true };
  const line = await prisma.goodsReceiptLine.findFirst({ where: { orgId: session.orgId, id: d.goodsReceiptLineId }, include: { receipt: { include: { po: { select: { supplierId: true, poNumber: true } } } }, item: { select: { sku: true, uom: true } } } });
  if (!line) throw new NotFoundError("Goods-receipt line");
  assertBranchAccess(session, line.receipt.branchId);
  if (D(d.sampleQty).greaterThan(line.receivedQty)) throw new ValidationError(`The sample can't exceed the ${line.receivedQty.toString()} received`);
  const plan = d.planId ? await prisma.inspectionPlan.findFirst({ where: { orgId: session.orgId, id: d.planId }, include: { characteristics: true } }) : null;
  if (d.planId && !plan) throw new NotFoundError("Inspection plan");
  if (plan && (plan.itemId !== line.itemId || plan.stage !== "incoming")) throw new ValidationError("Use an incoming-inspection plan for this item");
  const chars = new Map((plan?.characteristics ?? []).map((c) => [c.id, c]));
  const ms = d.measurements.map((m) => {
    const c = chars.get(m.characteristicId);
    if (!c) throw new ValidationError("A measurement's characteristic is not part of the plan");
    const v = D(m.value);
    const passed = (c.minValue === null || v.greaterThanOrEqualTo(c.minValue)) && (c.maxValue === null || v.lessThanOrEqualTo(c.maxValue));
    return { c, v, passed, instrumentId: m.instrumentId ?? null };
  });
  const failed = d.defectiveQty > 0 || ms.some((m) => !m.passed);
  const id = await prisma.$transaction(async (tx) => {
    const ri = await tx.receiptInspection.create({ data: { orgId: session.orgId, goodsReceiptLineId: line.id, planId: plan?.id ?? null, sampleQty: D(d.sampleQty), defectiveQty: D(d.defectiveQty), result: failed ? "fail" : "pass", notes: d.notes ?? null, inspectorUserId: session.userId, clientRequestId: d.clientRequestId } });
    for (const m of ms) {
      await tx.receiptInspectionMeasurement.create({ data: { orgId: session.orgId, inspectionId: ri.id, characteristicId: m.c.id, characteristicName: m.c.name, minValue: m.c.minValue, maxValue: m.c.maxValue, measuredValue: m.v, passed: m.passed, instrumentId: m.instrumentId } });
    }
    if (failed) {
      const fails = ms.filter((m) => !m.passed).map((m) => `${m.c.name} ${m.v.toString()} (limits ${m.c.minValue ?? "-"}..${m.c.maxValue ?? "-"})`);
      const n = await createNcrTx(tx, session, {
        clientRequestId: crypto.randomUUID(), branchId: line.receipt.branchId, source: "incoming", severity: "minor", title: `Incoming inspection failed: ${line.item.sku} (${line.receipt.po.poNumber})`,
        description: [d.defectiveQty > 0 ? `${d.defectiveQty} defective in a sample of ${d.sampleQty}.` : null, fails.length ? `Out of limits: ${fails.join("; ")}.` : null, d.notes ?? null].filter(Boolean).join(" "),
        itemId: line.itemId, quantity: d.defectiveQty > 0 ? d.defectiveQty : undefined, uom: line.item.uom, goodsReceiptId: line.receiptId, supplierId: line.receipt.po.supplierId,
      });
      await tx.receiptInspection.update({ where: { id: ri.id }, data: { ncrId: n.id } });
    }
    await recordAudit(tx, { orgId: session.orgId, branchId: line.receipt.branchId, actorUserId: session.userId, entityType: "receipt_inspection", entityId: ri.id, action: "create", afterValue: { result: failed ? "fail" : "pass", sku: line.item.sku } });
    return ri.id;
  });
  return { inspection: await getReceiptInspection(session, id), replayed: false };
}

export async function getReceiptInspection(session: AuthenticatedSession, id: string) {
  assertCapability(session.role, "quality:read");
  const ri = await prisma.receiptInspection.findFirst({ where: { orgId: session.orgId, id }, include: { measurements: true } });
  if (!ri) throw new NotFoundError("Inspection");
  return {
    id: ri.id, goodsReceiptLineId: ri.goodsReceiptLineId, planId: ri.planId, sampleQty: ri.sampleQty.toString(), defectiveQty: ri.defectiveQty.toString(), result: ri.result, notes: ri.notes, ncrId: ri.ncrId, createdAt: ri.createdAt,
    measurements: ri.measurements.map((m) => ({ characteristic: m.characteristicName, min: m.minValue?.toString() ?? null, max: m.maxValue?.toString() ?? null, value: m.measuredValue.toString(), passed: m.passed, instrumentId: m.instrumentId })),
  };
}

/** Receipt lines awaiting incoming inspection: items with an active incoming plan, received in the last N days, not yet inspected. */
export async function listIqcQueue(session: AuthenticatedSession, filter: { days?: number } = {}) {
  assertCapability(session.role, "quality:read");
  const since = new Date(Date.now() - Math.min(Math.max(filter.days ?? 30, 1), 365) * DAY);
  const rows = await prisma.$queryRaw<{ line_id: string; receipt_id: string; received_at: Date; po_number: string; supplier: string; item_id: string; sku: string; name: string; received: Prisma.Decimal; plan_id: string; plan_name: string; inspected: boolean }[]>`
    SELECT l.id AS line_id, r.id AS receipt_id, r.received_at, po.po_number, s.name AS supplier, i.id AS item_id, i.sku, i.name, l.received_qty AS received, p.id AS plan_id, p.name AS plan_name,
           EXISTS (SELECT 1 FROM receipt_inspection ri WHERE ri.goods_receipt_line_id = l.id) AS inspected
      FROM goods_receipt_line l JOIN goods_receipt r ON r.id = l.receipt_id JOIN purchase_order po ON po.id = r.po_id JOIN supplier s ON s.id = po.supplier_id JOIN item i ON i.id = l.item_id
      JOIN LATERAL (SELECT id, name FROM inspection_plan p WHERE p.item_id = l.item_id AND p.stage = 'incoming' AND p.is_active ORDER BY p.created_at DESC LIMIT 1) p ON true
     WHERE l.org_id = ${session.orgId}::uuid AND r.received_at >= ${since}
       AND (${session.role === "OWNER_ADMIN"} OR r.branch_id = ANY(${[...session.branchIds]}::uuid[]))
     ORDER BY inspected, r.received_at DESC LIMIT 200`;
  return rows.map((r) => ({ goodsReceiptLineId: r.line_id, receiptId: r.receipt_id, receivedAt: r.received_at, poNumber: r.po_number, supplier: r.supplier, item: { id: r.item_id, sku: r.sku, name: r.name }, receivedQty: D(r.received).toString(), plan: { id: r.plan_id, name: r.plan_name }, inspected: r.inspected }));
}

// ---------------------------------------------------------------------------
// SPC
// ---------------------------------------------------------------------------

/**
 * Individuals and moving-range (I-MR) chart for one characteristic, from job inspections and incoming
 * inspections, oldest first (the last `limit` points). Limits: X-bar +- 2.66 MR-bar; MR UCL = 3.267 MR-bar.
 * Signals: a point beyond the limits; 8 in a row on one side of the centre line; 6 in a row steadily rising or
 * falling. Capability (sigma = MR-bar / 1.128): Cp and Cpk against the characteristic's limits. Fewer than
 * 5 points: no limits ("not enough data").
 */
export async function getSpcChart(session: AuthenticatedSession, characteristicId: string, filter: { limit?: number; from?: string } = {}) {
  assertCapability(session.role, "quality:read");
  if (!z.string().uuid().safeParse(characteristicId).success) throw new NotFoundError("Characteristic");
  const c = await prisma.inspectionCharacteristic.findFirst({ where: { orgId: session.orgId, id: characteristicId }, include: { plan: { select: { id: true, name: true, stage: true, item: { select: { sku: true, name: true } } } } } });
  if (!c) throw new NotFoundError("Characteristic");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 100), 5), 500);
  const from = filter.from ? parseIsoDate(filter.from) : null;
  const pts = await prisma.$queryRaw<{ at: Date; v: Prisma.Decimal; src: string; ref: string | null }[]>`
    SELECT * FROM (
      SELECT m.recorded_at AS at, m.measured_value AS v, 'job' AS src, j.job_number AS ref FROM quality_measurement m JOIN quality_record q ON q.id = m.quality_record_id JOIN production_job j ON j.id = q.job_id
       WHERE m.characteristic_id = ${c.id}::uuid AND (${from === null} OR m.recorded_at >= ${from})
      UNION ALL
      SELECT m.recorded_at, m.measured_value, 'incoming', po.po_number FROM receipt_inspection_measurement m JOIN receipt_inspection ri ON ri.id = m.inspection_id
        JOIN goods_receipt_line l ON l.id = ri.goods_receipt_line_id JOIN goods_receipt r ON r.id = l.receipt_id JOIN purchase_order po ON po.id = r.po_id
       WHERE m.characteristic_id = ${c.id}::uuid AND (${from === null} OR m.recorded_at >= ${from})
    ) x ORDER BY at DESC LIMIT ${limit}`;
  const points = pts.reverse().map((p) => ({ at: p.at, value: Number(p.v), source: p.src, ref: p.ref }));
  const n = points.length;
  const base = { characteristic: { id: c.id, name: c.name, uom: c.uom, min: c.minValue?.toString() ?? null, max: c.maxValue?.toString() ?? null, target: c.targetValue?.toString() ?? null }, plan: c.plan, count: n };
  if (n < 5) return { ...base, enoughData: false as const, points: points.map((p) => ({ ...p, movingRange: null, signals: [] as string[] })), limits: null, capability: null };
  const mean = points.reduce((t, p) => t + p.value, 0) / n;
  const mrs = points.slice(1).map((p, i) => Math.abs(p.value - points[i]!.value));
  const mrBar = mrs.reduce((t, x) => t + x, 0) / mrs.length;
  const ucl = mean + 2.66 * mrBar;
  const lcl = mean - 2.66 * mrBar;
  const signals: string[][] = points.map(() => []);
  points.forEach((p, i) => { if (p.value > ucl || p.value < lcl) signals[i]!.push("beyond control limits"); });
  for (let i = 7; i < n; i++) {
    const run = points.slice(i - 7, i + 1);
    if (run.every((p) => p.value > mean) || run.every((p) => p.value < mean)) signals[i]!.push("8 in a row on one side");
  }
  for (let i = 5; i < n; i++) {
    const run = points.slice(i - 5, i + 1);
    const up = run.every((p, k) => k === 0 || p.value > run[k - 1]!.value);
    const down = run.every((p, k) => k === 0 || p.value < run[k - 1]!.value);
    if (up || down) signals[i]!.push(`6 in a row ${up ? "rising" : "falling"}`);
  }
  const sigma = mrBar / 1.128;
  const usl = c.maxValue === null ? null : Number(c.maxValue);
  const lsl = c.minValue === null ? null : Number(c.minValue);
  const r3 = (x: number) => Math.round(x * 1000) / 1000;
  const capability = sigma > 0 ? {
    sigma: r3(sigma),
    cp: usl !== null && lsl !== null ? r3((usl - lsl) / (6 * sigma)) : null,
    cpk: usl !== null || lsl !== null ? r3(Math.min(usl !== null ? (usl - mean) / (3 * sigma) : Infinity, lsl !== null ? (mean - lsl) / (3 * sigma) : Infinity)) : null,
    outOfSpec: points.filter((p) => (usl !== null && p.value > usl) || (lsl !== null && p.value < lsl)).length,
  } : null;
  return {
    ...base, enoughData: true as const,
    limits: { mean: r3(mean), ucl: r3(ucl), lcl: r3(lcl), mrBar: r3(mrBar), mrUcl: r3(3.267 * mrBar) },
    capability,
    inControl: signals.every((s) => s.length === 0),
    points: points.map((p, i) => ({ ...p, movingRange: i === 0 ? null : r3(mrs[i - 1]!), signals: signals[i]! })),
  };
}
export type SpcChart = Awaited<ReturnType<typeof getSpcChart>>;

/** Supplier quality: incoming inspections and NCRs per supplier (for the supplier scorecard). */
export async function getSupplierQuality(session: AuthenticatedSession, supplierId: string) {
  assertCapability(session.role, "quality:read");
  const [ins] = await prisma.$queryRaw<{ total: bigint; failed: bigint; sample: Prisma.Decimal | null; defective: Prisma.Decimal | null }[]>`
    SELECT count(*) AS total, count(*) FILTER (WHERE ri.result = 'fail') AS failed, sum(ri.sample_qty) AS sample, sum(ri.defective_qty) AS defective
      FROM receipt_inspection ri JOIN goods_receipt_line l ON l.id = ri.goods_receipt_line_id JOIN goods_receipt r ON r.id = l.receipt_id JOIN purchase_order po ON po.id = r.po_id
     WHERE ri.org_id = ${session.orgId}::uuid AND po.supplier_id = ${supplierId}::uuid`;
  const ncrs = await prisma.nonconformance.groupBy({ by: ["status"], where: { orgId: session.orgId, supplierId }, _count: true });
  const total = Number(ins?.total ?? 0);
  return {
    inspections: total, failed: Number(ins?.failed ?? 0), passRate: total ? Math.round(((total - Number(ins!.failed)) / total) * 1000) / 10 : null,
    defectRate: ins?.sample && !D(ins.sample).isZero() ? Math.round(D(ins.defective ?? 0).div(ins.sample).toNumber() * 1000) / 10 : null,
    ncrs: Object.fromEntries(ncrs.map((g) => [g.status, g._count])),
  };
}

/** People a CAPA can be assigned to: the organization's active users (names only). */
export async function listCapaOwners(session: AuthenticatedSession) {
  assertCapability(session.role, "qms:manage");
  return prisma.user.findMany({ where: { orgId: session.orgId, isActive: true }, select: { id: true, fullName: true }, orderBy: { fullName: "asc" } });
}

/** Characteristics that have measurements to chart, with how many points each has. */
export async function listSpcCharacteristics(session: AuthenticatedSession) {
  assertCapability(session.role, "quality:read");
  const rows = await prisma.$queryRaw<{ id: string; name: string; uom: string | null; plan: string; stage: string; sku: string; n: bigint }[]>`
    SELECT c.id, c.name, c.uom, p.name AS plan, p.stage, i.sku,
           (SELECT count(*) FROM quality_measurement m WHERE m.characteristic_id = c.id) + (SELECT count(*) FROM receipt_inspection_measurement m WHERE m.characteristic_id = c.id) AS n
      FROM inspection_characteristic c JOIN inspection_plan p ON p.id = c.plan_id JOIN item i ON i.id = p.item_id
     WHERE c.org_id = ${session.orgId}::uuid ORDER BY i.sku, p.name, c.sequence`;
  return rows.map((r) => ({ id: r.id, name: r.name, uom: r.uom, plan: r.plan, stage: r.stage, sku: r.sku, points: Number(r.n) }));
}
