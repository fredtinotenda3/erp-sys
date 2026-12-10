-- Time-phased MRP: item lead times, and a record of every draft document created from an MRP
-- suggestion (core, industry-agnostic).
--
-- item.lead_time_days: days from releasing an order (purchase or production) to having the goods.
--   NULL = unknown -- MRP then plans with no offset and says so; it never assumes 0.
-- mrp_conversion: one row per draft purchase order or draft production job created from MRP,
--   keyed by the request's client_request_id so a retried request never creates a second document.
--   Append-only: it is the "created from MRP" trail.

ALTER TABLE "item" ADD COLUMN "lead_time_days" INTEGER;
ALTER TABLE "item" ADD CONSTRAINT "item_lead_time_days_range" CHECK ("lead_time_days" IS NULL OR ("lead_time_days" >= 0 AND "lead_time_days" <= 3650));

CREATE TYPE "MrpConversionKind" AS ENUM ('purchase_order', 'production_job');

CREATE TABLE "mrp_conversion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "kind" "MrpConversionKind" NOT NULL,
    "purchase_order_id" UUID,
    "production_job_id" UUID,
    "client_request_id" UUID NOT NULL,
    -- What the planner saw when converting (need/release dates, quantities), for the trail.
    "basis" JSONB NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mrp_conversion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mrp_conversion_one_document" CHECK (
      ("kind" = 'purchase_order' AND "purchase_order_id" IS NOT NULL AND "production_job_id" IS NULL) OR
      ("kind" = 'production_job' AND "production_job_id" IS NOT NULL AND "purchase_order_id" IS NULL))
);
CREATE UNIQUE INDEX "mrp_conversion_org_id_client_request_id_key" ON "mrp_conversion"("org_id", "client_request_id");
CREATE INDEX "mrp_conversion_org_id_created_at_idx" ON "mrp_conversion"("org_id", "created_at");
ALTER TABLE "mrp_conversion" ADD CONSTRAINT "mrp_conversion_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "mrp_conversion" ADD CONSTRAINT "mrp_conversion_po_fkey" FOREIGN KEY ("org_id", "purchase_order_id") REFERENCES "purchase_order"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "mrp_conversion" ADD CONSTRAINT "mrp_conversion_job_fkey" FOREIGN KEY ("org_id", "production_job_id") REFERENCES "production_job"("org_id", "id") ON DELETE RESTRICT;

CREATE TRIGGER trg_mrp_conversion_immutable BEFORE UPDATE OR DELETE ON mrp_conversion FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON mrp_conversion TO mops_runtime;
  END IF;
END
$$;
