-- Preventive maintenance, work orders and spare parts (core, industry-agnostic).
--
--  - maintenance_plan: recurring work on a machine every N days and/or every N running hours (running hours
--    come from machine time records). Generating due work orders is idempotent per plan and due date.
--  - maintenance_work_order (MWO-00001): preventive (from a plan) or corrective (optionally linked to the
--    breakdown downtime it fixes). open -> scheduled (planned start/end: the finite scheduler keeps that
--    machine free) -> in_progress -> completed | cancelled. Completion records failure code, root cause,
--    resolution, labour minutes and rate, contractor cost (one currency per work order); a preventive
--    completion moves its plan's next due point.
--  - maintenance_part_issue: spare parts taken from stock for a work order. Each issue is a stock movement
--    (type maintenance_issue, reference maintenance_work_order) through stock-core, so stock, average cost
--    and lots stay single-sourced; the row records the movement and the cost stamped on it. Append-only.

ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'maintenance_issue';
ALTER TYPE "ReferenceType" ADD VALUE IF NOT EXISTS 'maintenance_work_order';

CREATE TABLE "maintenance_plan" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "machine_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "tasks" TEXT NOT NULL,
    "interval_days" INTEGER,
    "interval_run_hours" DECIMAL(10,2),
    "estimated_minutes" INTEGER NOT NULL,
    "start_date" DATE NOT NULL,
    "last_done_on" DATE,
    "last_done_run_hours" DECIMAL(12,2),
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "maintenance_plan_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "maintenance_plan_interval" CHECK (("interval_days" IS NOT NULL OR "interval_run_hours" IS NOT NULL)
      AND ("interval_days" IS NULL OR "interval_days" BETWEEN 1 AND 3660) AND ("interval_run_hours" IS NULL OR "interval_run_hours" > 0)),
    CONSTRAINT "maintenance_plan_minutes" CHECK ("estimated_minutes" BETWEEN 1 AND 10080),
    CONSTRAINT "maintenance_plan_text" CHECK (length(btrim("name")) BETWEEN 1 AND 120 AND length(btrim("tasks")) BETWEEN 3 AND 4000)
);
CREATE UNIQUE INDEX "maintenance_plan_org_id_id_key" ON "maintenance_plan"("org_id", "id");
CREATE INDEX "maintenance_plan_machine_idx" ON "maintenance_plan"("machine_id");
ALTER TABLE "maintenance_plan" ADD CONSTRAINT "maintenance_plan_machine_fkey" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machine"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER maintenance_plan_no_delete BEFORE DELETE ON "maintenance_plan" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE TABLE "maintenance_work_order" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "wo_number" TEXT NOT NULL,
    "machine_id" UUID NOT NULL,
    "plan_id" UUID,
    "kind" TEXT NOT NULL,
    "priority" TEXT NOT NULL DEFAULT 'normal',
    "title" TEXT NOT NULL,
    "description" TEXT,
    "status" TEXT NOT NULL DEFAULT 'open',
    "due_date" DATE,
    "planned_start" TIMESTAMP(3),
    "planned_end" TIMESTAMP(3),
    "started_at" TIMESTAMP(3),
    "completed_at" TIMESTAMP(3),
    "downtime_record_id" UUID,
    "failure_code" TEXT,
    "root_cause" TEXT,
    "resolution" TEXT,
    "labour_minutes" INTEGER,
    "currency" CHAR(3),
    "labour_rate_per_hour" DECIMAL(14,4),
    "contractor_cost" DECIMAL(14,4),
    "assigned_to" UUID,
    "completed_by" UUID,
    "cancelled_reason" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "maintenance_work_order_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "mwo_number_format" CHECK ("wo_number" ~ '^MWO-[0-9]{5,}$'),
    CONSTRAINT "mwo_kind" CHECK ("kind" IN ('preventive', 'corrective')),
    CONSTRAINT "mwo_priority" CHECK ("priority" IN ('low', 'normal', 'high', 'urgent')),
    CONSTRAINT "mwo_status" CHECK ("status" IN ('open', 'scheduled', 'in_progress', 'completed', 'cancelled')),
    CONSTRAINT "mwo_plan_for_preventive" CHECK (("kind" = 'preventive') = ("plan_id" IS NOT NULL)),
    CONSTRAINT "mwo_planned_window" CHECK (("planned_start" IS NULL) = ("planned_end" IS NULL) AND ("planned_end" IS NULL OR "planned_end" > "planned_start")),
    CONSTRAINT "mwo_scheduled_has_window" CHECK ("status" <> 'scheduled' OR "planned_start" IS NOT NULL),
    CONSTRAINT "mwo_completion" CHECK (("status" = 'completed') = ("completed_at" IS NOT NULL)),
    CONSTRAINT "mwo_cancel" CHECK (("status" = 'cancelled') = ("cancelled_reason" IS NOT NULL)),
    CONSTRAINT "mwo_costs" CHECK (("labour_rate_per_hour" IS NULL OR "labour_rate_per_hour" >= 0) AND ("contractor_cost" IS NULL OR "contractor_cost" >= 0)
      AND ("labour_minutes" IS NULL OR "labour_minutes" BETWEEN 0 AND 100000)
      AND (("labour_rate_per_hour" IS NULL AND "contractor_cost" IS NULL) OR "currency" IS NOT NULL)),
    CONSTRAINT "mwo_title" CHECK (length(btrim("title")) BETWEEN 3 AND 200)
);
CREATE UNIQUE INDEX "maintenance_work_order_org_id_id_key" ON "maintenance_work_order"("org_id", "id");
CREATE UNIQUE INDEX "maintenance_work_order_number_key" ON "maintenance_work_order"("org_id", "wo_number");
CREATE UNIQUE INDEX "maintenance_work_order_crid_key" ON "maintenance_work_order"("org_id", "client_request_id");
CREATE UNIQUE INDEX "maintenance_work_order_plan_due_key" ON "maintenance_work_order"("plan_id", "due_date") WHERE "plan_id" IS NOT NULL AND "status" <> 'cancelled';
CREATE INDEX "maintenance_work_order_machine_idx" ON "maintenance_work_order"("machine_id", "status");
ALTER TABLE "maintenance_work_order" ADD CONSTRAINT "mwo_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_work_order" ADD CONSTRAINT "mwo_machine_fkey" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machine"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_work_order" ADD CONSTRAINT "mwo_plan_fkey" FOREIGN KEY ("org_id", "plan_id") REFERENCES "maintenance_plan"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_work_order" ADD CONSTRAINT "mwo_downtime_fkey" FOREIGN KEY ("org_id", "downtime_record_id") REFERENCES "machine_downtime_record"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_work_order" ADD CONSTRAINT "mwo_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_maintenance_work_order() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on maintenance_work_order is not permitted -- cancel it'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status NOT IN ('open', 'scheduled') THEN RAISE EXCEPTION 'A work order starts open or scheduled'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.machine_id <> OLD.machine_id OR NEW.wo_number <> OLD.wo_number OR NEW.kind <> OLD.kind OR NEW.plan_id IS DISTINCT FROM OLD.plan_id THEN
    RAISE EXCEPTION 'A work order''s machine, number and kind are fixed';
  END IF;
  IF OLD.status IN ('completed', 'cancelled') THEN RAISE EXCEPTION 'A % work order is final', OLD.status; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status IN ('scheduled', 'in_progress', 'cancelled'))
    OR (OLD.status = 'scheduled' AND NEW.status IN ('open', 'in_progress', 'cancelled'))
    OR (OLD.status = 'in_progress' AND NEW.status = 'completed')) THEN
    RAISE EXCEPTION 'A work order can''t go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER maintenance_work_order_guard BEFORE INSERT OR UPDATE OR DELETE ON "maintenance_work_order" FOR EACH ROW EXECUTE FUNCTION guard_maintenance_work_order();

CREATE TABLE "maintenance_part_issue" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "work_order_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "warehouse_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "stock_movement_id" UUID NOT NULL,
    "unit_cost" DECIMAL(14,4),
    "currency" CHAR(3),
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "maintenance_part_issue_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "maintenance_part_issue_qty" CHECK ("quantity" > 0)
);
CREATE UNIQUE INDEX "maintenance_part_issue_crid_key" ON "maintenance_part_issue"("org_id", "client_request_id");
CREATE INDEX "maintenance_part_issue_wo_idx" ON "maintenance_part_issue"("work_order_id");
ALTER TABLE "maintenance_part_issue" ADD CONSTRAINT "mpi_wo_fkey" FOREIGN KEY ("org_id", "work_order_id") REFERENCES "maintenance_work_order"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_part_issue" ADD CONSTRAINT "mpi_item_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "maintenance_part_issue" ADD CONSTRAINT "mpi_movement_fkey" FOREIGN KEY ("stock_movement_id") REFERENCES "stock_movement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER maintenance_part_issue_append_only BEFORE UPDATE OR DELETE ON "maintenance_part_issue" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON maintenance_plan TO mops_runtime;
    GRANT UPDATE (name, tasks, interval_days, interval_run_hours, estimated_minutes, start_date, last_done_on, last_done_run_hours, is_active, updated_at) ON maintenance_plan TO mops_runtime;
    GRANT SELECT, INSERT ON maintenance_work_order TO mops_runtime;
    GRANT UPDATE (priority, title, description, status, due_date, planned_start, planned_end, started_at, completed_at, downtime_record_id, failure_code, root_cause, resolution,
                  labour_minutes, currency, labour_rate_per_hour, contractor_cost, assigned_to, completed_by, cancelled_reason, updated_at) ON maintenance_work_order TO mops_runtime;
    GRANT SELECT, INSERT ON maintenance_part_issue TO mops_runtime;
  END IF;
END $$;
