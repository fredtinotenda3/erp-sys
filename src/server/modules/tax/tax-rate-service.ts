// Sales tax rates (e.g. VAT) -- core, industry-agnostic, organization-wide.
//
// Rules (migration 20261210090000_tax_and_discounts enforces the first two too):
//  - A rate's code and percentage never change once created. A change in the law
//    (VAT 15% -> 15.5%) is a NEW rate; the old one is deactivated. Every
//    historical invoice/credit-note line keeps citing the exact rate it used.
//  - At most one default rate per organization; the default must be active. New
//    invoice lines use the default unless the user picks another rate or "no tax".
//  - Rates are never deleted (lines reference them); deactivated rates stay
//    readable but can't be put on new lines.
// Managing rates: tax_rate:manage (OWNER_ADMIN, FINANCE_MANAGER). Reading: anyone
// who can read invoices or manage rates.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma, type Db } from "../../shared/db";
import { assertCapability, hasCapability } from "../../shared/authz";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";

const MAX_DP4 = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

const createSchema = z
  .object({
    code: z.string().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{0,19}$/, "Use 1-20 letters, digits, - or _ (e.g. VAT15)"),
    name: z.string().trim().min(1).max(100),
    ratePercent: z.number().finite().min(0).max(100).refine(MAX_DP4, "At most 4 decimal places"),
    isDefault: z.boolean().optional(),
  })
  .strict();

const updateSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    isDefault: z.boolean().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((d) => d.name !== undefined || d.isDefault !== undefined || d.isActive !== undefined, "No fields supplied to update");

function toView(r: Prisma.TaxRateGetPayload<object>) {
  return {
    id: r.id,
    code: r.code,
    name: r.name,
    ratePercent: r.ratePercent.toString(),
    isDefault: r.isDefault,
    isActive: r.isActive,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}
export type TaxRateView = ReturnType<typeof toView>;

function assertCanRead(session: AuthenticatedSession) {
  if (!hasCapability(session.role, "invoice:read") && !hasCapability(session.role, "tax_rate:manage")) {
    throw new ForbiddenError(`Role ${session.role} cannot read tax rates`);
  }
}

export async function listTaxRates(session: AuthenticatedSession, filter: { activeOnly?: boolean } = {}) {
  assertCanRead(session);
  const rows = await prisma.taxRate.findMany({
    where: { orgId: session.orgId, ...(filter.activeOnly ? { isActive: true } : {}) },
    orderBy: [{ isActive: "desc" }, { isDefault: "desc" }, { code: "asc" }],
  });
  return rows.map(toView);
}

/**
 * Resolves the tax rate for a new document line: undefined = the org's default
 * (if any), null = no tax, an id = that ACTIVE rate of this organization.
 * Exported for invoice/credit-note services so every document resolves rates the same way.
 */
export async function resolveTaxRate(db: Db, orgId: string, taxRateId: string | null | undefined) {
  if (taxRateId === null) return null;
  if (taxRateId === undefined) return db.taxRate.findFirst({ where: { orgId, isDefault: true, isActive: true } });
  const rate = await db.taxRate.findFirst({ where: { orgId, id: taxRateId } });
  if (!rate) throw new ValidationError("taxRateId does not refer to a tax rate of this organization");
  if (!rate.isActive) throw new ValidationError(`Tax rate ${rate.code} is inactive and can't be used on new lines`);
  return rate;
}

/**
 * Resolves the taxes for a new document line. `taxRateIds` wins when given ([] or null = no tax);
 * otherwise the single `taxRateId` rule above applies. Order is kept (it is the line's tax order:
 * in tax-inclusive mode the last tax takes the rounding remainder). Duplicates are refused.
 */
export async function resolveTaxRates(db: Db, orgId: string, taxRateId: string | null | undefined, taxRateIds: string[] | null | undefined) {
  if (taxRateIds === undefined) {
    const one = await resolveTaxRate(db, orgId, taxRateId);
    return one ? [one] : [];
  }
  if (taxRateIds === null || taxRateIds.length === 0) return [];
  if (new Set(taxRateIds).size !== taxRateIds.length) throw new ValidationError("A tax can be charged only once per line");
  const out = [];
  for (const id of taxRateIds) out.push((await resolveTaxRate(db, orgId, id))!);
  return out;
}

/** Organization tax settings (read by anyone who can raise invoices). */
export async function getTaxSettings(session: AuthenticatedSession) {
  assertCanRead(session);
  const org = await prisma.organization.findUnique({ where: { id: session.orgId }, select: { pricesIncludeTaxDefault: true } });
  return { pricesIncludeTaxDefault: org?.pricesIncludeTaxDefault ?? false };
}

export async function setTaxSettings(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "tax_rate:manage");
  const parsed = z.object({ pricesIncludeTaxDefault: z.boolean() }).strict().safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid tax settings", parsed.error.issues);
  await prisma.$transaction(async (tx) => {
    const before = await tx.organization.findUnique({ where: { id: session.orgId }, select: { pricesIncludeTaxDefault: true } });
    await tx.organization.update({ where: { id: session.orgId }, data: { pricesIncludeTaxDefault: parsed.data.pricesIncludeTaxDefault } });
    await recordAudit(tx, {
      orgId: session.orgId,
      actorUserId: session.userId,
      entityType: "organization",
      entityId: session.orgId,
      action: "update",
      beforeValue: before,
      afterValue: parsed.data,
    });
  });
  return getTaxSettings(session);
}

export async function createTaxRate(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "tax_rate:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid tax rate", parsed.error.issues);
  const d = parsed.data;
  try {
    const row = await prisma.$transaction(async (tx) => {
      if (d.isDefault) await tx.taxRate.updateMany({ where: { orgId: session.orgId, isDefault: true }, data: { isDefault: false } });
      const created = await tx.taxRate.create({
        data: { orgId: session.orgId, code: d.code, name: d.name, ratePercent: new Prisma.Decimal(d.ratePercent), isDefault: d.isDefault ?? false, createdById: session.userId },
      });
      await recordAudit(tx, {
        orgId: session.orgId,
        actorUserId: session.userId,
        entityType: "tax_rate",
        entityId: created.id,
        action: "create",
        afterValue: { code: d.code, name: d.name, ratePercent: String(d.ratePercent), isDefault: d.isDefault ?? false },
      });
      return created;
    });
    return toView(row);
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      // Either the code is taken, or another rate was made the default at the same moment (partial unique index).
      const taken = await prisma.taxRate.findFirst({ where: { orgId: session.orgId, code: d.code }, select: { id: true } });
      throw new ConflictError(taken ? `A tax rate with code ${d.code} already exists` : "Another rate was made the default at the same time -- reload and try again");
    }
    throw err;
  }
}

export async function updateTaxRate(session: AuthenticatedSession, id: string, input: unknown) {
  assertCapability(session.role, "tax_rate:manage");
  const parsed = updateSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid tax rate update", parsed.error.issues);
  const d = parsed.data;
  if (!z.string().uuid().safeParse(id).success) throw new NotFoundError("Tax rate");
  const existing = await prisma.taxRate.findFirst({ where: { orgId: session.orgId, id } });
  if (!existing) throw new NotFoundError("Tax rate");
  // A contradictory request is refused, never partly ignored.
  if (d.isActive === false && d.isDefault === true) throw new ValidationError("An inactive rate can't be the default");
  const willBeActive = d.isActive ?? existing.isActive;
  const willBeDefault = d.isActive === false ? false : (d.isDefault ?? existing.isDefault);
  if (willBeDefault && !willBeActive) throw new ValidationError("An inactive rate can't be the default");

  const row = await prisma.$transaction(async (tx) => {
    if (willBeDefault && !existing.isDefault) await tx.taxRate.updateMany({ where: { orgId: session.orgId, isDefault: true }, data: { isDefault: false } });
    const updated = await tx.taxRate.update({
      where: { id: existing.id },
      data: { ...(d.name !== undefined ? { name: d.name } : {}), isActive: willBeActive, isDefault: willBeDefault },
    });
    await recordAudit(tx, {
      orgId: session.orgId,
      actorUserId: session.userId,
      entityType: "tax_rate",
      entityId: existing.id,
      action: "update",
      beforeValue: { name: existing.name, isDefault: existing.isDefault, isActive: existing.isActive },
      afterValue: { name: updated.name, isDefault: updated.isDefault, isActive: updated.isActive },
    });
    return updated;
  });
  return toView(row);
}
