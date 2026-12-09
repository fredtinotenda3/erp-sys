-- Stock reservations against one sales-order line or one production job (core, industry-agnostic).
-- A reservation never moves stock. What it still holds is derived by the service (reserved minus
-- what its order line dispatched / its job consumed from that warehouse, zero once finished), so
-- nothing here needs maintaining as fulfilment happens. Enforced: exactly one source; positive
-- quantity; active -> released is the only change, stamped once; nothing is deleted.

CREATE TYPE "ReservationStatus" AS ENUM ('active', 'released');

CREATE TABLE "stock_reservation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "warehouse_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "sales_order_line_id" UUID,
    "job_id" UUID,
    "status" "ReservationStatus" NOT NULL DEFAULT 'active',
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "released_at" TIMESTAMP(3),
    "released_by" UUID,
    "release_reason" TEXT,

    CONSTRAINT "stock_reservation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "stock_reservation_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "stock_reservation_one_source" CHECK (("sales_order_line_id" IS NULL) <> ("job_id" IS NULL)),
    CONSTRAINT "stock_reservation_release_consistency" CHECK (("status" = 'released') = ("released_at" IS NOT NULL) AND ("status" = 'released') = ("release_reason" IS NOT NULL))
);

CREATE UNIQUE INDEX "stock_reservation_org_id_id_key" ON "stock_reservation"("org_id", "id");
CREATE UNIQUE INDEX "stock_reservation_org_id_client_request_id_key" ON "stock_reservation"("org_id", "client_request_id");
CREATE INDEX "stock_reservation_org_id_item_id_warehouse_id_idx" ON "stock_reservation"("org_id", "item_id", "warehouse_id");

ALTER TABLE "stock_reservation" ADD CONSTRAINT "stock_reservation_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_reservation" ADD CONSTRAINT "stock_reservation_org_id_warehouse_id_fkey" FOREIGN KEY ("org_id", "warehouse_id") REFERENCES "warehouse"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_reservation" ADD CONSTRAINT "stock_reservation_org_id_item_id_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_reservation" ADD CONSTRAINT "stock_reservation_org_id_sales_order_line_id_fkey" FOREIGN KEY ("org_id", "sales_order_line_id") REFERENCES "sales_order_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "stock_reservation" ADD CONSTRAINT "stock_reservation_org_id_job_id_fkey" FOREIGN KEY ("org_id", "job_id") REFERENCES "production_job"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_stock_reservation_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on stock_reservation is not permitted -- release it instead';
  END IF;
  IF OLD.status <> 'active' OR NEW.status <> 'released' THEN
    RAISE EXCEPTION 'A reservation can only be released, once';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.warehouse_id <> OLD.warehouse_id OR NEW.item_id <> OLD.item_id
     OR NEW.quantity <> OLD.quantity OR NEW.sales_order_line_id IS DISTINCT FROM OLD.sales_order_line_id OR NEW.job_id IS DISTINCT FROM OLD.job_id
     OR NEW.notes IS DISTINCT FROM OLD.notes OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'Releasing a reservation may only set its release fields';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_stock_reservation_guard BEFORE UPDATE OR DELETE ON stock_reservation FOR EACH ROW EXECUTE FUNCTION guard_stock_reservation_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON stock_reservation TO mops_runtime;
    GRANT UPDATE (status, released_at, released_by, release_reason) ON stock_reservation TO mops_runtime;
  END IF;
END
$$;
