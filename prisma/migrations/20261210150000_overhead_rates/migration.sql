-- Overhead allocation rates (core, industry-agnostic). Append-only and dated: the rate in force
-- (branch-specific first, else organization-wide) on a job's completion date is frozen into its
-- cost snapshot. Bases: percent_of_material, percent_of_labour (rate = percent), per_labour_hour
-- (rate = amount per recorded labour hour, in `currency`). basis 'none' records an explicit
-- decision of no overhead from that date (overhead stays unavailable, never zero).

CREATE TYPE "OverheadBasis" AS ENUM ('none', 'percent_of_material', 'percent_of_labour', 'per_labour_hour');

CREATE TABLE "overhead_rate" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID,
    "basis" "OverheadBasis" NOT NULL,
    "rate" DECIMAL(14,4),
    "currency" CHAR(3),
    "effective_from" DATE NOT NULL,
    "notes" TEXT,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "overhead_rate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "overhead_rate_shape" CHECK (
         ("basis" = 'none' AND "rate" IS NULL AND "currency" IS NULL)
      OR ("basis" IN ('percent_of_material', 'percent_of_labour') AND "rate" >= 0 AND "rate" <= 1000 AND "currency" IS NULL)
      OR ("basis" = 'per_labour_hour' AND "rate" >= 0 AND "currency" IS NOT NULL))
);
CREATE UNIQUE INDEX "overhead_rate_org_id_id_key" ON "overhead_rate"("org_id", "id");
CREATE INDEX "overhead_rate_org_id_effective_from_idx" ON "overhead_rate"("org_id", "effective_from");
ALTER TABLE "overhead_rate" ADD CONSTRAINT "overhead_rate_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "overhead_rate" ADD CONSTRAINT "overhead_rate_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TRIGGER trg_overhead_rate_immutable BEFORE UPDATE OR DELETE ON overhead_rate FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON overhead_rate TO mops_runtime;
  END IF;
END
$$;
