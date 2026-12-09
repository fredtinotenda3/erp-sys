-- Stocktakes / cycle counts (core, industry-agnostic).
--
-- draft (choose items) -> counting (expected quantities snapshotted from stock_balance) ->
-- posted (one adjustment movement per variance line, through the normal ledger insert path)
-- or cancelled. Variance = counted - expected-at-snapshot, so stock that moved after the
-- snapshot is preserved (the count is taken as of the snapshot moment).
-- Enforced here: lifecycle transitions; expected quantities only set before counting starts;
-- counts only while counting; nothing changes once posted or cancelled; nothing is deleted
-- except a draft's lines.

CREATE TYPE "StocktakeStatus" AS ENUM ('draft', 'counting', 'posted', 'cancelled');

CREATE TABLE "stocktake" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "warehouse_id" UUID NOT NULL,
    "stocktake_number" TEXT NOT NULL,
    "status" "StocktakeStatus" NOT NULL DEFAULT 'draft',
    "is_full_count" BOOLEAN NOT NULL,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "started_at" TIMESTAMP(3),
    "started_by" UUID,
    "posted_at" TIMESTAMP(3),
    "posted_by" UUID,
    "cancelled_at" TIMESTAMP(3),
    "cancel_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "stocktake_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stocktake_number_format" CHECK ("stocktake_number" ~ '^ST-[0-9]{6,}$'),
    CONSTRAINT "stocktake_started_consistency" CHECK (("started_at" IS NOT NULL) = ("status" IN ('counting', 'posted') OR ("status" = 'cancelled' AND "started_at" IS NOT NULL))),
    CONSTRAINT "stocktake_posted_consistency" CHECK (("status" = 'posted') = ("posted_at" IS NOT NULL)),
    CONSTRAINT "stocktake_cancelled_consistency" CHECK (("status" = 'cancelled') = ("cancelled_at" IS NOT NULL) AND ("status" = 'cancelled') = ("cancel_reason" IS NOT NULL))
);

CREATE TABLE "stocktake_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "stocktake_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "uom" TEXT NOT NULL,
    "expected_qty" DECIMAL(14,4),
    "counted_qty" DECIMAL(14,4),
    "counted_by" UUID,
    "counted_at" TIMESTAMP(3),
    "unit_cost" DECIMAL(14,4),
    "unit_cost_currency" CHAR(3),
    "adjustment_movement_id" UUID,

    CONSTRAINT "stocktake_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stocktake_line_counted_nonnegative" CHECK ("counted_qty" IS NULL OR "counted_qty" >= 0),
    CONSTRAINT "stocktake_line_count_stamp" CHECK (("counted_qty" IS NULL) = ("counted_at" IS NULL)),
    CONSTRAINT "stocktake_line_cost_pair" CHECK (("unit_cost" IS NULL) = ("unit_cost_currency" IS NULL) AND ("unit_cost" IS NULL OR "unit_cost" >= 0))
);

CREATE UNIQUE INDEX "stocktake_org_id_stocktake_number_key" ON "stocktake"("org_id", "stocktake_number");
CREATE UNIQUE INDEX "stocktake_org_id_id_key" ON "stocktake"("org_id", "id");
CREATE UNIQUE INDEX "stocktake_org_id_client_request_id_key" ON "stocktake"("org_id", "client_request_id");
CREATE UNIQUE INDEX "stocktake_line_org_id_id_key" ON "stocktake_line"("org_id", "id");
CREATE UNIQUE INDEX "stocktake_line_stocktake_id_item_id_key" ON "stocktake_line"("stocktake_id", "item_id");
-- One open count per warehouse at a time: two overlapping snapshots of the same stock would double-post variances.
CREATE UNIQUE INDEX "stocktake_one_open_per_warehouse" ON "stocktake"("warehouse_id") WHERE "status" IN ('draft', 'counting');

ALTER TABLE "stocktake" ADD CONSTRAINT "stocktake_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stocktake" ADD CONSTRAINT "stocktake_org_id_warehouse_id_fkey" FOREIGN KEY ("org_id", "warehouse_id") REFERENCES "warehouse"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stocktake_line" ADD CONSTRAINT "stocktake_line_org_id_stocktake_id_fkey" FOREIGN KEY ("org_id", "stocktake_id") REFERENCES "stocktake"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "stocktake_line" ADD CONSTRAINT "stocktake_line_org_id_item_id_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stocktake_line" ADD CONSTRAINT "stocktake_line_org_id_adjustment_movement_id_fkey" FOREIGN KEY ("org_id", "adjustment_movement_id") REFERENCES "stock_movement"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_stocktake_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on stocktake is not permitted -- cancel it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.warehouse_id <> OLD.warehouse_id
     OR NEW.stocktake_number <> OLD.stocktake_number OR NEW.is_full_count <> OLD.is_full_count OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A stocktake''s organization, branch, warehouse, number, scope and request id never change';
  END IF;
  IF OLD.status IN ('posted', 'cancelled') THEN
    RAISE EXCEPTION 'A % stocktake cannot be changed', OLD.status;
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('counting', 'cancelled'))
    OR (OLD.status = 'counting' AND NEW.status IN ('posted', 'cancelled'))) THEN
    RAISE EXCEPTION 'A stocktake cannot move from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_stocktake_guard BEFORE UPDATE OR DELETE ON stocktake FOR EACH ROW EXECUTE FUNCTION guard_stocktake_change();

CREATE OR REPLACE FUNCTION guard_stocktake_line_change() RETURNS trigger AS $$
DECLARE
  st_status text;
BEGIN
  SELECT status INTO st_status FROM stocktake WHERE id = COALESCE(NEW.stocktake_id, OLD.stocktake_id);
  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF TG_OP IN ('INSERT', 'DELETE') THEN
    IF st_status <> 'draft' THEN
      RAISE EXCEPTION 'Items can only be added to or removed from a draft stocktake';
    END IF;
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.stocktake_id <> OLD.stocktake_id OR NEW.item_id <> OLD.item_id OR NEW.uom <> OLD.uom THEN
    RAISE EXCEPTION 'A stocktake line''s identity never changes';
  END IF;
  IF NEW.expected_qty IS DISTINCT FROM OLD.expected_qty AND st_status <> 'draft' THEN
    RAISE EXCEPTION 'Expected quantities are fixed once counting has started';
  END IF;
  IF (NEW.counted_qty IS DISTINCT FROM OLD.counted_qty OR NEW.unit_cost IS DISTINCT FROM OLD.unit_cost
      OR NEW.unit_cost_currency IS DISTINCT FROM OLD.unit_cost_currency) AND st_status <> 'counting' THEN
    RAISE EXCEPTION 'Counts can only be recorded while the stocktake is counting';
  END IF;
  IF NEW.adjustment_movement_id IS DISTINCT FROM OLD.adjustment_movement_id
     AND (st_status <> 'counting' OR OLD.adjustment_movement_id IS NOT NULL) THEN
    RAISE EXCEPTION 'A stocktake line''s adjustment is linked once, when it is posted';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_stocktake_line_guard BEFORE INSERT OR UPDATE OR DELETE ON stocktake_line FOR EACH ROW EXECUTE FUNCTION guard_stocktake_line_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON stocktake TO mops_runtime;
    GRANT UPDATE (status, notes, started_at, started_by, posted_at, posted_by, cancelled_at, cancel_reason, updated_at) ON stocktake TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON stocktake_line TO mops_runtime;
    GRANT UPDATE (expected_qty, counted_qty, counted_by, counted_at, unit_cost, unit_cost_currency, adjustment_movement_id) ON stocktake_line TO mops_runtime;
  END IF;
END
$$;
