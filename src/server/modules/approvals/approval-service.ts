// Simple approvals for gated actions (core, industry-agnostic).
//
// Gated actions: confirming a purchase order, issuing a credit note, posting a
// stocktake, recording a customer refund, posting a supplier bill, recording a supplier payment. An organization switches a gate on with an ApprovalPolicy (optionally
// only at or above an amount in a currency). When the gate applies, the action's
// service calls assertApproved(): it passes only if an APPROVED request exists for
// that exact record at that exact amount and currency -- edit the record after
// approval and the approval no longer applies.
//
// Flow: someone who may perform the action requests approval -> every user who may
// decide (approval:decide) and can see the branch is notified -> one of them, never
// the requester (service + DB CHECK), approves or rejects -> the requester is notified.
// A pending request can be cancelled by its requester. Nothing is deleted.
//
// Policy currency rule (no implicit conversion): a threshold in USD only waives
// approval for USD documents below it; a document in any other currency needs approval.
//
// To avoid import cycles, this module reads the three gated record types directly
// (scoped by org and branch) rather than importing their services.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability, hasBranchAccess, hasCapability, ROLE_VALUES, type Capability } from "../../shared/authz";
import { ApprovalRequiredError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import { createNotifications } from "./notification-service";

export const APPROVAL_ENTITY_TYPES = ["purchase_order", "credit_note", "stocktake", "customer_refund", "supplier_invoice", "supplier_payment"] as const;
export type ApprovalEntityType = (typeof APPROVAL_ENTITY_TYPES)[number];

const ACTION: Record<ApprovalEntityType, { capability: Capability; label: string; verb: string; path: string }> = {
  purchase_order: { capability: "purchase_order:confirm", label: "purchase order", verb: "confirmed", path: "/purchasing/orders" },
  credit_note: { capability: "credit_note:issue", label: "credit note", verb: "issued", path: "/credit-notes" },
  stocktake: { capability: "stocktake:post", label: "stocktake", verb: "posted", path: "/inventory/stocktakes" },
  customer_refund: { capability: "refund:record", label: "customer refund", verb: "recorded", path: "/refunds" },
  supplier_invoice: { capability: "bill:post", label: "supplier bill", verb: "posted", path: "/payables/bills" },
  supplier_payment: { capability: "supplier_payment:record", label: "supplier payment", verb: "recorded", path: "/payables/payments" },
};

const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);

interface Subject {
  branchId: string;
  amount: Prisma.Decimal | null;
  currency: string | null;
  summary: string;
  /** The record is in the state where the gated action can still happen. */
  actionable: boolean;
}

function scope(session: AuthenticatedSession) {
  return session.role === "OWNER_ADMIN" ? {} : { branchId: { in: [...session.branchIds] } };
}

/** The gated record as approvals sees it, or null when it doesn't exist or is out of the caller's scope. */
async function loadSubject(db: Db, session: AuthenticatedSession, entityType: ApprovalEntityType, entityId: string): Promise<Subject | null> {
  if (!z.string().uuid().safeParse(entityId).success) return null;
  if (entityType === "purchase_order") {
    const po = await db.purchaseOrder.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { lines: true, supplier: { select: { name: true } } } });
    if (!po) return null;
    const total = po.lines.reduce((t, l) => t.add(D(l.quantity).mul(D(l.unitPrice))), ZERO).toDecimalPlaces(4);
    return { branchId: po.branchId, amount: total, currency: po.currency.trim(), summary: `Purchase order ${po.poNumber} — ${po.supplier.name}`, actionable: po.status === "draft" };
  }
  if (entityType === "credit_note") {
    const cn = await db.creditNote.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { lines: true, customer: { select: { name: true } }, invoice: { select: { invoiceNumber: true } } } });
    if (!cn) return null;
    const total = cn.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);
    return { branchId: cn.branchId, amount: total, currency: cn.currency.trim(), summary: `Credit note against ${cn.invoice.invoiceNumber} — ${cn.customer.name}`, actionable: cn.status === "draft" };
  }
  if (entityType === "customer_refund") {
    const rf = await db.customerRefund.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { customer: { select: { name: true } } } });
    if (!rf) return null;
    return { branchId: rf.branchId, amount: rf.amount, currency: rf.currency.trim(), summary: `Refund to ${rf.customer.name}`, actionable: rf.status === "draft" };
  }
  if (entityType === "supplier_invoice") {
    const b = await db.supplierInvoice.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { lines: { select: { lineTotal: true } }, supplier: { select: { name: true } } } });
    if (!b) return null;
    const total = b.lines.reduce((t, l) => t.add(l.lineTotal), ZERO);
    return { branchId: b.branchId, amount: total, currency: b.currency.trim(), summary: `Bill ${b.supplierReference} from ${b.supplier.name}`, actionable: b.status === "draft" };
  }
  if (entityType === "supplier_payment") {
    const p = await db.supplierPayment.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { supplier: { select: { name: true } } } });
    if (!p) return null;
    return { branchId: p.branchId, amount: p.amount, currency: p.currency.trim(), summary: `Payment to ${p.supplier.name}`, actionable: p.status === "draft" };
  }
  const st = await db.stocktake.findFirst({ where: { orgId: session.orgId, id: entityId, ...scope(session) }, include: { warehouse: { select: { name: true } } } });
  if (!st) return null;
  return { branchId: st.branchId, amount: null, currency: null, summary: `Stocktake ${st.stocktakeNumber} — ${st.warehouse.name}`, actionable: st.status === "counting" };
}

/** Does this action need approval under the organization's current policy? */
export async function approvalRequired(db: Db, orgId: string, entityType: ApprovalEntityType, amount: Prisma.Decimal | null, currency: string | null): Promise<boolean> {
  const policy = await db.approvalPolicy.findFirst({ where: { orgId, entityType, isActive: true } });
  if (!policy) return false;
  if (policy.minAmount === null) return true;
  if (amount === null || currency === null || policy.currency?.trim() !== currency) return true; // never compare across currencies
  return amount.greaterThanOrEqualTo(policy.minAmount);
}

const sameAmount = (a: Prisma.Decimal | null, b: Prisma.Decimal | null) => (a === null ? b === null : b !== null && a.equals(b));

/**
 * Called by the gated action, inside its own transaction, just before it happens.
 * Throws ApprovalRequiredError unless the policy doesn't apply or an approval for
 * exactly this amount and currency exists.
 */
export async function assertApproved(
  db: Db,
  session: AuthenticatedSession,
  entityType: ApprovalEntityType,
  entityId: string,
  amount: Prisma.Decimal | null,
  currency: string | null,
): Promise<void> {
  if (!(await approvalRequired(db, session.orgId, entityType, amount, currency))) return;
  const approved = await db.approvalRequest.findMany({ where: { orgId: session.orgId, entityType, entityId, status: "approved" }, orderBy: { decidedAt: "desc" } });
  if (approved.some((r) => sameAmount(r.amount, amount) && (r.currency?.trim() ?? null) === currency)) return;
  const a = ACTION[entityType];
  throw new ApprovalRequiredError(
    approved.length > 0
      ? `This ${a.label} changed after it was approved, so it needs approval again before it can be ${a.verb}.`
      : `This ${a.label} needs approval before it can be ${a.verb}. Request approval, then try again once it is approved.`,
  );
}

function toView(r: Prisma.ApprovalRequestGetPayload<object>) {
  return {
    id: r.id,
    entityType: r.entityType as ApprovalEntityType,
    entityId: r.entityId,
    link: `${ACTION[r.entityType as ApprovalEntityType]?.path ?? ""}/${r.entityId}`,
    branchId: r.branchId,
    status: r.status,
    amount: r.amount === null ? null : r.amount.toString(),
    currency: r.currency?.trim() ?? null,
    summary: r.summary,
    requestedById: r.requestedById,
    requestedAt: r.requestedAt,
    decidedById: r.decidedById,
    decidedAt: r.decidedAt,
    decisionNote: r.decisionNote,
  };
}
export type ApprovalView = ReturnType<typeof toView>;

/** Users who may decide a request for this branch, except the requester. */
async function approverIds(db: Db, orgId: string, branchId: string, exceptUserId: string): Promise<string[]> {
  const roles = ROLE_VALUES.filter((r) => hasCapability(r, "approval:decide"));
  const users = await db.user.findMany({
    where: { orgId, isActive: true, role: { in: [...roles] }, id: { not: exceptUserId } },
    select: { id: true, role: true, branchAccessGranted: { select: { branchId: true } } },
  });
  return users.filter((u) => hasBranchAccess({ role: u.role, branchIds: u.branchAccessGranted.map((b) => b.branchId) }, branchId)).map((u) => u.id);
}

const requestSchema = z.object({ entityType: z.enum(APPROVAL_ENTITY_TYPES), entityId: z.string().uuid() }).strict();

/** Asks for approval. Idempotent: an existing pending (or still-valid approved) request is returned. */
export async function requestApproval(session: AuthenticatedSession, input: unknown) {
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid approval request", parsed.error.issues);
  const { entityType, entityId } = parsed.data;
  const a = ACTION[entityType];
  assertCapability(session.role, a.capability); // only someone who could perform the action asks for it
  const subject = await loadSubject(prisma, session, entityType, entityId);
  if (!subject) throw new NotFoundError(a.label);
  if (!subject.actionable) throw new ConflictError(`This ${a.label} can no longer be ${a.verb}`);
  if (!(await approvalRequired(prisma, session.orgId, entityType, subject.amount, subject.currency))) {
    throw new ValidationError(`No approval is required to ${a.verb.replace(/ed$/, "")} this ${a.label}`);
  }
  const existing = await prisma.approvalRequest.findMany({ where: { orgId: session.orgId, entityType, entityId, status: { in: ["pending", "approved"] } } });
  const reusable = existing.find((r) => r.status === "pending" || (sameAmount(r.amount, subject.amount) && (r.currency?.trim() ?? null) === subject.currency));
  if (reusable) return toView(reusable);

  try {
    const row = await prisma.$transaction(async (tx) => {
      const created = await tx.approvalRequest.create({
        data: {
          orgId: session.orgId,
          branchId: subject.branchId,
          entityType,
          entityId,
          amount: subject.amount,
          currency: subject.currency,
          summary: subject.summary,
          requestedById: session.userId,
        },
      });
      const amountText = subject.amount ? ` (${subject.currency} ${subject.amount.toFixed(2)})` : "";
      await createNotifications(tx, session.orgId, await approverIds(tx, session.orgId, subject.branchId, session.userId), {
        type: "approval_requested",
        title: `Approval requested: ${subject.summary}${amountText}`,
        body: `Needs approval before it can be ${a.verb}.`,
        link: "/approvals",
      });
      await recordAudit(tx, {
        orgId: session.orgId,
        branchId: subject.branchId,
        actorUserId: session.userId,
        entityType: "approval_request",
        entityId: created.id,
        action: "create",
        afterValue: { entityType, entityId, amount: subject.amount?.toString() ?? null, currency: subject.currency },
      });
      return created;
    });
    return toView(row);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      const pending = await prisma.approvalRequest.findFirst({ where: { orgId: session.orgId, entityType, entityId, status: "pending" } });
      if (pending) return toView(pending);
    }
    throw err;
  }
}

const decideSchema = z
  .object({ decision: z.enum(["approve", "reject"]), note: z.string().trim().max(500).optional() })
  .strict()
  .refine((d) => d.decision === "approve" || (d.note !== undefined && d.note.length >= 3), { message: "Say why it is rejected (at least 3 characters)", path: ["note"] });

async function findRequestInScope(session: AuthenticatedSession, id: string) {
  if (!z.string().uuid().safeParse(id).success) return null;
  return prisma.approvalRequest.findFirst({ where: { orgId: session.orgId, id, ...scope(session) } });
}

export async function decideApproval(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "approval:decide");
  const parsed = decideSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid decision", parsed.error.issues);
  const req = await findRequestInScope(session, id);
  if (!req) throw new NotFoundError("Approval request");
  if (req.requestedById === session.userId) throw new ForbiddenError("You can't decide your own approval request");
  if (req.status !== "pending") throw new ConflictError(`This request was already ${req.status}`);
  const status = parsed.data.decision === "approve" ? "approved" : "rejected";

  await prisma.$transaction(async (tx) => {
    const res = await tx.approvalRequest.updateMany({
      where: { orgId: session.orgId, id: req.id, status: "pending" },
      data: { status, decidedById: session.userId, decidedAt: new Date(), decisionNote: parsed.data.note ?? null },
    });
    if (res.count !== 1) throw new ConflictError("This request was decided by someone else -- reload");
    await createNotifications(tx, session.orgId, [req.requestedById], {
      type: "approval_decided",
      title: `${status === "approved" ? "Approved" : "Rejected"}: ${req.summary}`,
      body: parsed.data.note ?? null,
      link: `${ACTION[req.entityType as ApprovalEntityType].path}/${req.entityId}`,
    });
    await recordAudit(tx, {
      orgId: session.orgId,
      branchId: req.branchId,
      actorUserId: session.userId,
      entityType: "approval_request",
      entityId: req.id,
      action: "transition",
      beforeValue: { status: "pending" },
      afterValue: { status },
      reason: parsed.data.note ?? null,
    });
  });
  return toView((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })));
}

export async function cancelApprovalRequest(session: AuthenticatedSession, id: string) {
  const req = await findRequestInScope(session, id);
  if (!req || req.requestedById !== session.userId) throw new NotFoundError("Approval request");
  if (req.status === "cancelled") return toView(req);
  if (req.status !== "pending") throw new ConflictError(`This request was already ${req.status}`);
  await prisma.$transaction(async (tx) => {
    const res = await tx.approvalRequest.updateMany({ where: { id: req.id, status: "pending" }, data: { status: "cancelled", decidedAt: new Date() } });
    if (res.count !== 1) throw new ConflictError("This request was decided meanwhile -- reload");
    await recordAudit(tx, { orgId: session.orgId, branchId: req.branchId, actorUserId: session.userId, entityType: "approval_request", entityId: req.id, action: "transition", beforeValue: { status: "pending" }, afterValue: { status: "cancelled" } });
  });
  return toView((await prisma.approvalRequest.findUniqueOrThrow({ where: { id: req.id } })));
}

/**
 * Deciders see every request in their branches; everyone else sees only their own.
 * Optional filter by record, to show a record's approval state on its page.
 */
export async function listApprovals(session: AuthenticatedSession, filter: { status?: string; entityType?: string; entityId?: string; limit?: number } = {}) {
  if (filter.status && !["pending", "approved", "rejected", "cancelled"].includes(filter.status)) throw new ValidationError("Invalid status filter");
  if (filter.entityType && !(APPROVAL_ENTITY_TYPES as readonly string[]).includes(filter.entityType)) throw new ValidationError("Invalid entityType");
  if (filter.entityId && !z.string().uuid().safeParse(filter.entityId).success) throw new ValidationError("Invalid entityId");
  const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 100);
  const decider = hasCapability(session.role, "approval:decide");
  const rows = await prisma.approvalRequest.findMany({
    where: {
      orgId: session.orgId,
      ...scope(session),
      ...(decider ? {} : { requestedById: session.userId }),
      ...(filter.status ? { status: filter.status as "pending" } : {}),
      ...(filter.entityType ? { entityType: filter.entityType } : {}),
      ...(filter.entityId ? { entityId: filter.entityId } : {}),
    },
    orderBy: [{ requestedAt: "desc" }, { id: "desc" }],
    take: limit,
  });
  // Names of the people involved (same organization), so a decider can see who asked.
  const ids = [...new Set(rows.flatMap((r) => [r.requestedById, r.decidedById].filter((x): x is string => Boolean(x))))];
  const users = ids.length ? await prisma.user.findMany({ where: { orgId: session.orgId, id: { in: ids } }, select: { id: true, fullName: true } }) : [];
  const name = new Map(users.map((u) => [u.id, u.fullName]));
  return rows.map((r) => ({ ...toView(r), requestedByName: name.get(r.requestedById) ?? null, decidedByName: r.decidedById ? (name.get(r.decidedById) ?? null) : null }));
}

// ---------------------------------------------------------------------------
// Policies
// ---------------------------------------------------------------------------

export async function listApprovalPolicies(session: AuthenticatedSession) {
  if (!hasCapability(session.role, "approval_policy:manage") && !hasCapability(session.role, "approval:decide")) {
    throw new ForbiddenError(`Role ${session.role} cannot read approval policies`);
  }
  const rows = await prisma.approvalPolicy.findMany({ where: { orgId: session.orgId } });
  return APPROVAL_ENTITY_TYPES.map((t) => {
    const p = rows.find((r) => r.entityType === t);
    return { entityType: t, label: ACTION[t].label, isActive: p?.isActive ?? false, minAmount: p?.minAmount?.toString() ?? null, currency: p?.currency?.trim() ?? null };
  });
}

const policySchema = z
  .object({
    isActive: z.boolean(),
    minAmount: z.number().finite().nonnegative().nullable().optional(),
    currency: z.string().trim().toUpperCase().length(3).nullable().optional(),
  })
  .strict()
  .refine((d) => (d.minAmount == null) === (d.currency == null), { message: "Give both a minimum amount and its currency, or neither", path: ["minAmount"] });

export async function setApprovalPolicy(session: AuthenticatedSession, entityType: string, input: unknown) {
  assertCapability(session.role, "approval_policy:manage");
  if (!(APPROVAL_ENTITY_TYPES as readonly string[]).includes(entityType)) throw new NotFoundError("Approval policy");
  const parsed = policySchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid approval policy", parsed.error.issues);
  const d = parsed.data;
  if (entityType === "stocktake" && d.minAmount != null) throw new ValidationError("Stocktake approval has no amount threshold");
  if (d.currency && !(await prisma.currency.findUnique({ where: { code: d.currency } }))) throw new ValidationError(`Unknown currency code "${d.currency}"`);
  const data = { isActive: d.isActive, minAmount: d.minAmount == null ? null : D(d.minAmount), currency: d.currency ?? null };
  await prisma.$transaction(async (tx) => {
    const before = await tx.approvalPolicy.findFirst({ where: { orgId: session.orgId, entityType } });
    const saved = before
      ? await tx.approvalPolicy.update({ where: { id: before.id }, data })
      : await tx.approvalPolicy.create({ data: { orgId: session.orgId, entityType, ...data, createdById: session.userId } });
    await recordAudit(tx, {
      orgId: session.orgId,
      actorUserId: session.userId,
      entityType: "approval_policy",
      entityId: saved.id,
      action: before ? "update" : "create",
      beforeValue: before ? { isActive: before.isActive, minAmount: before.minAmount?.toString() ?? null, currency: before.currency } : undefined,
      afterValue: { entityType, isActive: d.isActive, minAmount: d.minAmount ?? null, currency: d.currency ?? null },
    });
  });
  return (await listApprovalPolicies(session)).find((p) => p.entityType === entityType)!;
}


/** Whether the organization has switched approvals on for this kind of document (for showing the right buttons). */
export async function isApprovalPolicyActive(session: AuthenticatedSession, entityType: ApprovalEntityType): Promise<boolean> {
  const p = await prisma.approvalPolicy.findFirst({ where: { orgId: session.orgId, entityType }, select: { isActive: true } });
  return p?.isActive ?? false;
}
