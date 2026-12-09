// Overhead allocation (core, industry-agnostic) -- completes job costing.
//
// The organization approves a method by recording a dated rate (append-only, DB-enforced):
//   percent_of_material  overhead = actual material x rate% (per currency)
//   percent_of_labour    overhead = actual labour x rate%   (per currency; unknown where no
//                        labour was recorded in that currency -- never zero)
//   per_labour_hour      overhead = recorded labour hours x rate, in the rate's currency
//                        (unknown when no labour was recorded)
//   none                 an explicit "no overhead from this date" -- overhead stays unavailable
// A branch-specific rate wins over the organization-wide one; within each, the latest
// effective_from on or before the job's completion date. The result is FROZEN into the
// completion snapshot (job_cost_actual_line.actual_overhead_cost + evidence.overhead), so a
// later rate never rewrites a finished job. Jobs completed before any rate stay unavailable.
// Overhead is computed on the cost known at completion; later cost adjustments don't re-run it.
import { z } from "zod";
import { Prisma } from "../../../generated/prisma/client";
import { prisma } from "../../shared/db";
import { assertBranchAccess, assertCapability } from "../../shared/authz";
import { ValidationError } from "../../shared/errors";
import { recordAudit } from "../iam/audit-service";
import type { AuthenticatedSession } from "../iam/session-service";
import type { ActualCostLine } from "./actual-cost";

type Tx = Prisma.TransactionClient;
const D = (v: Prisma.Decimal | string | number) => new Prisma.Decimal(v);
const ZERO = D(0);
export const OVERHEAD_BASIS_VALUES = ["none", "percent_of_material", "percent_of_labour", "per_labour_hour"] as const;
export type OverheadBasis = (typeof OVERHEAD_BASIS_VALUES)[number];

const isoDay = (d: Date) => d.toISOString().slice(0, 10);
const hasAtMost4dp = (n: number) => Math.abs(n * 1e4 - Math.round(n * 1e4)) < 1e-6;

const createSchema = z
  .object({
    branchId: z.string().uuid().nullable().optional(), // omitted/null = organization-wide
    basis: z.enum(OVERHEAD_BASIS_VALUES),
    rate: z.number().finite().nonnegative().max(9_999_999_999).refine(hasAtMost4dp, "At most 4 decimal places").optional(),
    currency: z.string().trim().toUpperCase().length(3).optional(),
    effectiveFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
    notes: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((d, ctx) => {
    if (d.basis === "none") {
      if (d.rate !== undefined || d.currency !== undefined) ctx.addIssue({ code: "custom", message: "A 'none' entry takes no rate or currency" });
    } else if (d.rate === undefined) {
      ctx.addIssue({ code: "custom", message: "Give the rate", path: ["rate"] });
    } else if (d.basis === "per_labour_hour") {
      if (!d.currency) ctx.addIssue({ code: "custom", message: "Give the currency of the hourly rate", path: ["currency"] });
    } else {
      if (d.currency) ctx.addIssue({ code: "custom", message: "A percentage rate has no currency", path: ["currency"] });
      if (d.rate > 1000) ctx.addIssue({ code: "custom", message: "A percentage can be at most 1000", path: ["rate"] });
    }
  });

type RateRow = Prisma.OverheadRateGetPayload<object>;
const toView = (r: RateRow) => ({
  id: r.id,
  branchId: r.branchId,
  basis: r.basis as OverheadBasis,
  rate: r.rate?.toString() ?? null,
  currency: r.currency?.trim() ?? null,
  effectiveFrom: isoDay(r.effectiveFrom),
  notes: r.notes,
  createdAt: r.createdAt,
});

export async function listOverheadRates(session: AuthenticatedSession) {
  assertCapability(session.role, "cost:read");
  const rows = await prisma.overheadRate.findMany({
    where: { orgId: session.orgId, ...(session.role === "OWNER_ADMIN" ? {} : { OR: [{ branchId: null }, { branchId: { in: [...session.branchIds] } }] }) },
    orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }],
  });
  return rows.map(toView);
}

export async function createOverheadRate(session: AuthenticatedSession, input: unknown) {
  assertCapability(session.role, "overhead:manage");
  const parsed = createSchema.safeParse(input);
  if (!parsed.success) throw new ValidationError("Invalid overhead rate", parsed.error.issues);
  const d = parsed.data;
  const effectiveFrom = new Date(`${d.effectiveFrom}T00:00:00Z`);
  if (Number.isNaN(effectiveFrom.getTime()) || isoDay(effectiveFrom) !== d.effectiveFrom) throw new ValidationError("effectiveFrom must be a real date");
  if (d.branchId) {
    assertBranchAccess(session, d.branchId);
    if (!(await prisma.branch.findFirst({ where: { orgId: session.orgId, id: d.branchId } }))) throw new ValidationError("Unknown branch");
  } else if (session.role !== "OWNER_ADMIN") {
    // An organization-wide rate affects branches the caller may not see.
    throw new ValidationError("Only the owner can set an organization-wide rate; choose a branch");
  }
  if (d.currency && !(await prisma.currency.findUnique({ where: { code: d.currency } }))) throw new ValidationError(`Unknown currency code "${d.currency}"`);
  const row = await prisma.$transaction(async (tx) => {
    const r = await tx.overheadRate.create({
      data: { orgId: session.orgId, branchId: d.branchId ?? null, basis: d.basis, rate: d.rate === undefined ? null : D(d.rate), currency: d.currency ?? null, effectiveFrom, notes: d.notes ?? null, createdById: session.userId },
    });
    await recordAudit(tx, { orgId: session.orgId, branchId: d.branchId ?? null, actorUserId: session.userId, entityType: "overhead_rate", entityId: r.id, action: "create", afterValue: toView(r) });
    return r;
  });
  return toView(row);
}

/** The rate in force for a branch on a date: branch-specific first, else organization-wide. */
export async function resolveOverheadRate(db: Tx | typeof prisma, orgId: string, branchId: string, onDate: Date) {
  const day = new Date(`${isoDay(onDate)}T00:00:00Z`);
  const latest = (branch: string | null) =>
    db.overheadRate.findFirst({ where: { orgId, branchId: branch, effectiveFrom: { lte: day } }, orderBy: [{ effectiveFrom: "desc" }, { createdAt: "desc" }] });
  return (await latest(branchId)) ?? (await latest(null));
}

export type OverheadResult =
  | { status: "applied"; rateId: string; basis: OverheadBasis; rate: string; currency: string | null; perCurrency: Record<string, string | null> }
  | { status: "unavailable"; reason: "no_overhead_method" | "overhead_method_none" | "no_labour_recorded"; rateId: string | null };

/** Pure allocation over the cost lines known at completion. */
export function allocateOverhead(rate: RateRow | null, lines: ActualCostLine[], labour: { records: number; hours: number }): OverheadResult {
  if (!rate) return { status: "unavailable", reason: "no_overhead_method", rateId: null };
  if (rate.basis === "none" || rate.rate === null) return { status: "unavailable", reason: "overhead_method_none", rateId: rate.id };
  const r = rate.rate;
  const per: Record<string, string | null> = {};
  if (rate.basis === "percent_of_material") {
    for (const l of lines) per[l.currency] = l.materialCost.mul(r).div(100).toDecimalPlaces(4).toString();
  } else if (rate.basis === "percent_of_labour") {
    for (const l of lines) per[l.currency] = l.labourCost === null ? null : l.labourCost.mul(r).div(100).toDecimalPlaces(4).toString();
  } else {
    if (labour.records === 0) return { status: "unavailable", reason: "no_labour_recorded", rateId: rate.id };
    const cur = rate.currency!.trim();
    for (const l of lines) per[l.currency] = "0"; // the method puts all overhead in the rate's currency
    per[cur] = D(String(labour.hours)).mul(r).toDecimalPlaces(4).toString();
  }
  return { status: "applied", rateId: rate.id, basis: rate.basis as OverheadBasis, rate: r.toString(), currency: rate.currency?.trim() ?? null, perCurrency: per };
}

/** Overhead in every currency of the job is known (no null). */
export function overheadFullyKnown(o: OverheadResult): boolean {
  return o.status === "applied" && Object.values(o.perCurrency).every((v) => v !== null);
}

export { ZERO as OVERHEAD_ZERO };
