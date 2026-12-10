-- Finite scheduling foundation (core, industry-agnostic): production calendar, routings, schedules.
--
--  - branch_calendar: the branch's time zone (IANA name, default UTC). Shift times are local to it.
--  - shift: named working window on chosen weekdays (1 = Monday .. 7 = Sunday), start and end as minutes after
--    local midnight; an end at or before the start crosses midnight. A branch with no shifts has no capacity.
--  - calendar_exception: non-working time (holiday, shutdown, other) for the whole branch, one work centre or
--    one machine. Planned maintenance work orders also block their machine (maintenance module).
--  - routing: how a product is made, versioned per product item: draft -> active (one per item) -> archived.
--    routing_operation: sequence, work centre, setup minutes and run minutes per unit. Operations change only
--    while the routing is a draft.
--  - production_schedule / schedule_operation: the result of a finite-scheduling run for a branch: every
--    operation of every scheduled job on one machine with start and end. Results are immutable; a schedule is
--    a draft until published; publishing supersedes the previous published schedule of the branch.

CREATE TABLE "branch_calendar" (
    "branch_id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "time_zone" TEXT NOT NULL DEFAULT 'UTC',
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "branch_calendar_pkey" PRIMARY KEY ("branch_id"),
    CONSTRAINT "branch_calendar_tz" CHECK (length("time_zone") BETWEEN 1 AND 64)
);
ALTER TABLE "branch_calendar" ADD CONSTRAINT "branch_calendar_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "shift" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "start_minute" INTEGER NOT NULL,
    "end_minute" INTEGER NOT NULL,
    "weekdays" SMALLINT[] NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "shift_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "shift_minutes" CHECK ("start_minute" BETWEEN 0 AND 1439 AND "end_minute" BETWEEN 1 AND 1440 AND "start_minute" <> "end_minute"),
    CONSTRAINT "shift_weekdays" CHECK (cardinality("weekdays") BETWEEN 1 AND 7 AND "weekdays" <@ ARRAY[1,2,3,4,5,6,7]::smallint[]),
    CONSTRAINT "shift_name" CHECK (length(btrim("name")) BETWEEN 1 AND 60)
);
CREATE UNIQUE INDEX "shift_org_id_id_key" ON "shift"("org_id", "id");
CREATE INDEX "shift_branch_idx" ON "shift"("branch_id");
ALTER TABLE "shift" ADD CONSTRAINT "shift_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "calendar_exception" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "work_centre_id" UUID,
    "machine_id" UUID,
    "kind" TEXT NOT NULL,
    "starts_at" TIMESTAMP(3) NOT NULL,
    "ends_at" TIMESTAMP(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "calendar_exception_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "calendar_exception_kind" CHECK ("kind" IN ('holiday', 'shutdown', 'other')),
    CONSTRAINT "calendar_exception_span" CHECK ("ends_at" > "starts_at" AND "ends_at" - "starts_at" <= interval '366 days'),
    CONSTRAINT "calendar_exception_scope" CHECK ("work_centre_id" IS NULL OR "machine_id" IS NULL),
    CONSTRAINT "calendar_exception_reason" CHECK (length(btrim("reason")) BETWEEN 3 AND 300)
);
CREATE INDEX "calendar_exception_branch_idx" ON "calendar_exception"("branch_id", "starts_at");
ALTER TABLE "calendar_exception" ADD CONSTRAINT "calendar_exception_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "calendar_exception" ADD CONSTRAINT "calendar_exception_wc_fkey" FOREIGN KEY ("org_id", "work_centre_id") REFERENCES "work_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "calendar_exception" ADD CONSTRAINT "calendar_exception_machine_fkey" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machine"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "routing" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "product_item_id" UUID NOT NULL,
    "version" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "notes" TEXT,
    "created_by" UUID,
    "activated_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "routing_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "routing_status" CHECK ("status" IN ('draft', 'active', 'archived')),
    CONSTRAINT "routing_version" CHECK ("version" >= 1)
);
CREATE UNIQUE INDEX "routing_org_id_id_key" ON "routing"("org_id", "id");
CREATE UNIQUE INDEX "routing_item_version_key" ON "routing"("product_item_id", "version");
CREATE UNIQUE INDEX "routing_one_active_key" ON "routing"("product_item_id") WHERE "status" = 'active';
ALTER TABLE "routing" ADD CONSTRAINT "routing_item_fkey" FOREIGN KEY ("org_id", "product_item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_routing() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft routing can be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF NEW.product_item_id <> OLD.product_item_id OR NEW.version <> OLD.version THEN RAISE EXCEPTION 'A routing''s product and version are fixed'; END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status = 'draft' AND NEW.status = 'active') OR (OLD.status = 'active' AND NEW.status = 'archived')) THEN
    RAISE EXCEPTION 'A routing can''t go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER routing_guard BEFORE UPDATE OR DELETE ON "routing" FOR EACH ROW EXECUTE FUNCTION guard_routing();

CREATE TABLE "routing_operation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "routing_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "name" TEXT NOT NULL,
    "work_centre_id" UUID NOT NULL,
    "setup_minutes" INTEGER NOT NULL DEFAULT 0,
    "run_minutes_per_unit" DECIMAL(12,4) NOT NULL,
    "notes" TEXT,
    CONSTRAINT "routing_operation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "routing_operation_times" CHECK ("setup_minutes" BETWEEN 0 AND 10080 AND "run_minutes_per_unit" > 0),
    CONSTRAINT "routing_operation_seq" CHECK ("seq" BETWEEN 1 AND 999),
    CONSTRAINT "routing_operation_name" CHECK (length(btrim("name")) BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX "routing_operation_org_id_id_key" ON "routing_operation"("org_id", "id");
CREATE UNIQUE INDEX "routing_operation_seq_key" ON "routing_operation"("routing_id", "seq");
ALTER TABLE "routing_operation" ADD CONSTRAINT "routing_operation_routing_fkey" FOREIGN KEY ("org_id", "routing_id") REFERENCES "routing"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "routing_operation" ADD CONSTRAINT "routing_operation_wc_fkey" FOREIGN KEY ("org_id", "work_centre_id") REFERENCES "work_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_routing_operation() RETURNS trigger AS $$
DECLARE
  s text;
BEGIN
  SELECT status INTO s FROM routing WHERE id = COALESCE(NEW.routing_id, OLD.routing_id);
  IF s IS NOT NULL AND s <> 'draft' THEN RAISE EXCEPTION 'Operations change only while the routing is a draft -- copy it to a new version'; END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER routing_operation_guard BEFORE INSERT OR UPDATE OR DELETE ON "routing_operation" FOR EACH ROW EXECUTE FUNCTION guard_routing_operation();

CREATE TABLE "production_schedule" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "rule" TEXT NOT NULL,
    "group_by_product" BOOLEAN NOT NULL DEFAULT false,
    "horizon_start" TIMESTAMP(3) NOT NULL,
    "horizon_end" TIMESTAMP(3) NOT NULL,
    "unscheduled" JSONB NOT NULL DEFAULT '[]',
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_by" UUID,
    "published_at" TIMESTAMP(3),
    CONSTRAINT "production_schedule_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "production_schedule_status" CHECK ("status" IN ('draft', 'published', 'superseded')),
    CONSTRAINT "production_schedule_rule" CHECK ("rule" IN ('due_date', 'priority', 'shortest')),
    CONSTRAINT "production_schedule_horizon" CHECK ("horizon_end" > "horizon_start")
);
CREATE UNIQUE INDEX "production_schedule_org_id_id_key" ON "production_schedule"("org_id", "id");
CREATE UNIQUE INDEX "production_schedule_one_published_key" ON "production_schedule"("branch_id") WHERE "status" = 'published';
ALTER TABLE "production_schedule" ADD CONSTRAINT "production_schedule_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_production_schedule() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft schedule can be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF NEW.branch_id <> OLD.branch_id OR NEW.horizon_start <> OLD.horizon_start OR NEW.rule <> OLD.rule THEN RAISE EXCEPTION 'A schedule''s results are fixed'; END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status = 'draft' AND NEW.status = 'published') OR (OLD.status = 'published' AND NEW.status = 'superseded')) THEN
    RAISE EXCEPTION 'A schedule can''t go from % to %', OLD.status, NEW.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER production_schedule_guard BEFORE UPDATE OR DELETE ON "production_schedule" FOR EACH ROW EXECUTE FUNCTION guard_production_schedule();

CREATE TABLE "schedule_operation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "schedule_id" UUID NOT NULL,
    "job_id" UUID NOT NULL,
    "routing_operation_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "operation_name" TEXT NOT NULL,
    "work_centre_id" UUID NOT NULL,
    "machine_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "planned_start" TIMESTAMP(3) NOT NULL,
    "planned_end" TIMESTAMP(3) NOT NULL,
    "setup_minutes" INTEGER NOT NULL,
    "run_minutes" INTEGER NOT NULL,
    "changeover_saved" BOOLEAN NOT NULL DEFAULT false,
    "job_sequence" INTEGER NOT NULL,
    CONSTRAINT "schedule_operation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "schedule_operation_span" CHECK ("planned_end" > "planned_start" AND "setup_minutes" >= 0 AND "run_minutes" >= 0)
);
CREATE INDEX "schedule_operation_schedule_idx" ON "schedule_operation"("schedule_id", "machine_id", "planned_start");
CREATE INDEX "schedule_operation_job_idx" ON "schedule_operation"("job_id");
ALTER TABLE "schedule_operation" ADD CONSTRAINT "schedule_operation_schedule_fkey" FOREIGN KEY ("org_id", "schedule_id") REFERENCES "production_schedule"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "schedule_operation" ADD CONSTRAINT "schedule_operation_job_fkey" FOREIGN KEY ("org_id", "job_id") REFERENCES "production_job"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "schedule_operation" ADD CONSTRAINT "schedule_operation_machine_fkey" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machine"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "schedule_operation" ADD CONSTRAINT "schedule_operation_rop_fkey" FOREIGN KEY ("org_id", "routing_operation_id") REFERENCES "routing_operation"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_schedule_operation() RETURNS trigger AS $$
DECLARE
  s text;
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'Schedule results are immutable -- run the scheduler again'; END IF;
  SELECT status INTO s FROM production_schedule WHERE id = COALESCE(NEW.schedule_id, OLD.schedule_id);
  IF TG_OP = 'INSERT' AND s IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'Operations are written only into a draft schedule'; END IF;
  IF TG_OP = 'DELETE' AND s IS NOT NULL AND s <> 'draft' THEN RAISE EXCEPTION 'A published schedule keeps its operations'; END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER schedule_operation_guard BEFORE INSERT OR UPDATE OR DELETE ON "schedule_operation" FOR EACH ROW EXECUTE FUNCTION guard_schedule_operation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON branch_calendar TO mops_runtime;
    GRANT UPDATE (time_zone, updated_at) ON branch_calendar TO mops_runtime;
    GRANT SELECT, INSERT ON shift TO mops_runtime;
    GRANT UPDATE (name, start_minute, end_minute, weekdays, is_active, updated_at) ON shift TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON calendar_exception TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON routing TO mops_runtime;
    GRANT UPDATE (status, notes, activated_at, updated_at) ON routing TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON routing_operation TO mops_runtime;
    GRANT UPDATE (seq, name, work_centre_id, setup_minutes, run_minutes_per_unit, notes) ON routing_operation TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON production_schedule TO mops_runtime;
    GRANT UPDATE (status, published_by, published_at) ON production_schedule TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON schedule_operation TO mops_runtime;
  END IF;
END $$;
