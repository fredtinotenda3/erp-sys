// Cost centres / departments (migration 20261214090000). See docs/GENERAL_LEDGER.md "Cost centres".
// One optional dimension on journal lines: bill lines, bank entries and manual journals carry it into the
// ledger; budgets can be scoped to one; the income statement filters by it. Never deleted (deactivate).
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";

const codeSchema = z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9.-]{0,19}$/, "Code: letters, digits, '.' or '-', up to 20");
const createSchema = z.object({ code: codeSchema, name: z.string().trim().min(1).max(120), branchId: z.string().uuid().optional() }).strict();
const updateSchema = z.object({ code: codeSchema.optional(), name: z.string().trim().min(1).max(120).optional(), branchId: z.string().uuid().nullable().optional(), isActive: z.boolean().optional() }).strict()
  .refine((d) => Object.values(d).some((v) => v !== undefined), "No fields supplied to update");

const view = (c: Prisma.CostCentreGetPayload<object>) => ({ id: c.id, code: c.code, name: c.name, branchId: c.branchId, isActive: c.isActive, createdAt: c.createdAt });
export type CostCentreView = ReturnType<typeof view>;

/** Readable by anyone who posts or reports by cost centre. */
export async function listCostCentres(session: AuthenticatedSession, filter: { includeInactive?: boolean } = {}) {
  if (!(["gl:read", "budget:read", "bill:create", "bank:entry", "cost_centre:manage"] as const).some((c) => hasCapability(session.role, c))) assertCapability(session.role, "gl:read");
  const rows = await prisma.costCentre.findMany({ where: { orgId: session.orgId, ...(filter.includeInactive ? {} : { isActive: true }) }, orderBy: { code: "asc" } });
  return rows.map(view);
}

export async function createCostCentre(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "cost_centre:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid cost centre", parsed.error.issues);
  const d = parsed.data;
  if (d.branchId) assertBranchAccess(session, d.branchId);
  try {
    return await prisma.$transaction(async (tx) => {
      const c = await tx.costCentre.create({ data: { orgId: session.orgId, code: d.code, name: d.name, branchId: d.branchId ?? null, createdById: session.userId } });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "cost_centre", entityId: c.id, action: "create", afterValue: { code: d.code, name: d.name } });
      return view(c);
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError(`Cost centre code "${d.code}" is already used`);
    throw err;
  }
}

export async function updateCostCentre(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "cost_centre:manage");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues[0]?.message ?? "Invalid update", parsed.error.issues);
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Cost centre");
  const c = await prisma.costCentre.findFirst({ where: { orgId: session.orgId, id } });
  if (!c) throw new NotFoundError("Cost centre");
  if (parsed.data.branchId) assertBranchAccess(session, parsed.data.branchId);
  try {
    return await prisma.$transaction(async (tx) => {
      const u = await tx.costCentre.update({ where: { id: c.id }, data: parsed.data });
      await recordAudit(tx, { orgId: session.orgId, actorUserId: session.userId, entityType: "cost_centre", entityId: c.id, action: "update", beforeValue: view(c), afterValue: parsed.data });
      return view(u);
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") throw new ConflictError("That code is already used");
    throw err;
  }
}
