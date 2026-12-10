-- Quality management (core, industry-agnostic): inspection stages, incoming inspection, non-conformances,
-- CAPA, calibration. SPC charts are computed from recorded measurements (no table).
--
--  - inspection_plan.stage: incoming (purchased goods), in_process, final. Existing plans default to in_process.
--  - receipt_inspection (IQC): an inspection of one goods-receipt line against an incoming plan, with measured
--    characteristics (each optionally taken with a calibrated instrument). A failed inspection raises a
--    non-conformance automatically. It records the inspection; stock acceptance stays what the receipt posted.
--  - nonconformance (NCR-00001): what went wrong, where it was found (incoming / in-process / final / customer
--    complaint / supplier / internal), what it touches (receipt, job, quality record, supplier, customer, item,
--    lot), severity, containment, disposition and root cause. open -> investigating -> dispositioned -> closed
--    (or cancelled). Closing needs a disposition and no unfinished CAPA.
--  - capa (CAPA-00001): corrective or preventive action with an owner and due date. open -> implemented (what
--    was done) -> verified (effectiveness checked by someone OTHER than the implementer) -> closed; a failed
--    verification sends it back to open. Database-enforced.
--  - measuring_instrument + calibration_record: register with calibration interval; append-only calibration
--    results. A failed calibration takes the instrument out of service; a pass sets the next due date. An
--    instrument that is out of service or overdue can't be used for an inspection measurement.

ALTER TABLE "inspection_plan" ADD COLUMN "stage" TEXT NOT NULL DEFAULT 'in_process';
ALTER TABLE "inspection_plan" ADD CONSTRAINT "inspection_plan_stage" CHECK ("stage" IN ('incoming', 'in_process', 'final'));

CREATE TABLE "measuring_instrument" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "location" TEXT,
    "interval_days" INTEGER NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'in_service',
    "last_calibrated_on" DATE,
    "next_due_on" DATE,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "measuring_instrument_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "measuring_instrument_status" CHECK ("status" IN ('in_service', 'out_of_service', 'retired')),
    CONSTRAINT "measuring_instrument_interval" CHECK ("interval_days" BETWEEN 1 AND 3660),
    CONSTRAINT "measuring_instrument_text" CHECK (length(btrim("code")) BETWEEN 1 AND 40 AND length(btrim("name")) BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX "measuring_instrument_org_id_id_key" ON "measuring_instrument"("org_id", "id");
CREATE UNIQUE INDEX "measuring_instrument_code_key" ON "measuring_instrument"("org_id", lower("code"));
ALTER TABLE "measuring_instrument" ADD CONSTRAINT "measuring_instrument_org_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER measuring_instrument_no_delete BEFORE DELETE ON "measuring_instrument" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE TABLE "calibration_record" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "instrument_id" UUID NOT NULL,
    "calibrated_on" DATE NOT NULL,
    "result" TEXT NOT NULL,
    "performed_by" TEXT NOT NULL,
    "certificate_ref" TEXT,
    "notes" TEXT,
    "next_due_on" DATE,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "calibration_record_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "calibration_record_result" CHECK ("result" IN ('pass', 'adjusted', 'fail')),
    CONSTRAINT "calibration_record_next" CHECK (("result" = 'fail') = ("next_due_on" IS NULL)),
    CONSTRAINT "calibration_record_by" CHECK (length(btrim("performed_by")) BETWEEN 2 AND 200)
);
CREATE INDEX "calibration_record_instrument_idx" ON "calibration_record"("instrument_id", "calibrated_on");
ALTER TABLE "calibration_record" ADD CONSTRAINT "calibration_record_instrument_fkey" FOREIGN KEY ("org_id", "instrument_id") REFERENCES "measuring_instrument"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER calibration_record_append_only BEFORE UPDATE OR DELETE ON "calibration_record" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE TABLE "nonconformance" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "ncr_number" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "severity" TEXT NOT NULL DEFAULT 'minor',
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "item_id" UUID,
    "lot_ref" TEXT,
    "quantity" DECIMAL(14,4),
    "uom" TEXT,
    "goods_receipt_id" UUID,
    "job_id" UUID,
    "quality_record_id" UUID,
    "supplier_id" UUID,
    "customer_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'open',
    "containment" TEXT,
    "root_cause" TEXT,
    "disposition" TEXT,
    "disposition_note" TEXT,
    "closed_by" UUID,
    "closed_at" TIMESTAMP(3),
    "cancelled_reason" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "nonconformance_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ncr_number_format" CHECK ("ncr_number" ~ '^NCR-[0-9]{5,}$'),
    CONSTRAINT "ncr_source" CHECK ("source" IN ('incoming', 'in_process', 'final', 'customer', 'supplier', 'internal')),
    CONSTRAINT "ncr_severity" CHECK ("severity" IN ('minor', 'major', 'critical')),
    CONSTRAINT "ncr_status" CHECK ("status" IN ('open', 'investigating', 'dispositioned', 'closed', 'cancelled')),
    CONSTRAINT "ncr_disposition" CHECK ("disposition" IS NULL OR "disposition" IN ('use_as_is', 'rework', 'scrap', 'return_to_supplier', 'other')),
    CONSTRAINT "ncr_disposition_needed" CHECK ("status" NOT IN ('dispositioned', 'closed') OR "disposition" IS NOT NULL),
    CONSTRAINT "ncr_closed" CHECK (("status" = 'closed') = ("closed_at" IS NOT NULL)),
    CONSTRAINT "ncr_cancelled" CHECK (("status" = 'cancelled') = ("cancelled_reason" IS NOT NULL)),
    CONSTRAINT "ncr_customer_source" CHECK ("source" <> 'customer' OR "customer_id" IS NOT NULL),
    CONSTRAINT "ncr_text" CHECK (length(btrim("title")) BETWEEN 3 AND 200 AND length(btrim("description")) BETWEEN 3 AND 4000),
    CONSTRAINT "ncr_qty" CHECK ("quantity" IS NULL OR "quantity" > 0)
);
CREATE UNIQUE INDEX "nonconformance_org_id_id_key" ON "nonconformance"("org_id", "id");
CREATE UNIQUE INDEX "nonconformance_number_key" ON "nonconformance"("org_id", "ncr_number");
CREATE UNIQUE INDEX "nonconformance_crid_key" ON "nonconformance"("org_id", "client_request_id");
CREATE INDEX "nonconformance_status_idx" ON "nonconformance"("org_id", "status");
CREATE INDEX "nonconformance_supplier_idx" ON "nonconformance"("supplier_id") WHERE "supplier_id" IS NOT NULL;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_item_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_receipt_fkey" FOREIGN KEY ("org_id", "goods_receipt_id") REFERENCES "goods_receipt"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_job_fkey" FOREIGN KEY ("org_id", "job_id") REFERENCES "production_job"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_quality_record_fkey" FOREIGN KEY ("quality_record_id") REFERENCES "quality_record"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_supplier_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "nonconformance" ADD CONSTRAINT "ncr_customer_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "capa" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "capa_number" TEXT NOT NULL,
    "ncr_id" UUID,
    "kind" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "owner_user_id" UUID NOT NULL,
    "due_date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'open',
    "action_taken" TEXT,
    "implemented_by" UUID,
    "implemented_at" TIMESTAMP(3),
    "verification_note" TEXT,
    "verified_by" UUID,
    "verified_at" TIMESTAMP(3),
    "cancelled_reason" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "capa_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "capa_number_format" CHECK ("capa_number" ~ '^CAPA-[0-9]{5,}$'),
    CONSTRAINT "capa_kind" CHECK ("kind" IN ('corrective', 'preventive')),
    CONSTRAINT "capa_status" CHECK ("status" IN ('open', 'implemented', 'verified', 'cancelled')),
    CONSTRAINT "capa_implemented" CHECK ("status" NOT IN ('implemented', 'verified') OR ("action_taken" IS NOT NULL AND "implemented_at" IS NOT NULL)),
    CONSTRAINT "capa_verified" CHECK (("status" = 'verified') = ("verified_at" IS NOT NULL)),
    CONSTRAINT "capa_cancelled" CHECK (("status" = 'cancelled') = ("cancelled_reason" IS NOT NULL)),
    CONSTRAINT "capa_text" CHECK (length(btrim("title")) BETWEEN 3 AND 200 AND length(btrim("description")) BETWEEN 3 AND 4000)
);
CREATE UNIQUE INDEX "capa_org_id_id_key" ON "capa"("org_id", "id");
CREATE UNIQUE INDEX "capa_number_key" ON "capa"("org_id", "capa_number");
CREATE UNIQUE INDEX "capa_crid_key" ON "capa"("org_id", "client_request_id");
CREATE INDEX "capa_ncr_idx" ON "capa"("ncr_id");
ALTER TABLE "capa" ADD CONSTRAINT "capa_ncr_fkey" FOREIGN KEY ("org_id", "ncr_id") REFERENCES "nonconformance"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_capa() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on capa is not permitted -- cancel it'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' THEN RAISE EXCEPTION 'A CAPA starts open'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.capa_number <> OLD.capa_number OR NEW.ncr_id IS DISTINCT FROM OLD.ncr_id OR NEW.kind <> OLD.kind THEN RAISE EXCEPTION 'A CAPA''s number, NCR and kind are fixed'; END IF;
  IF OLD.status IN ('verified', 'cancelled') THEN RAISE EXCEPTION 'A % CAPA is final', OLD.status; END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status = 'open' AND NEW.status IN ('implemented', 'cancelled')) OR (OLD.status = 'implemented' AND NEW.status IN ('verified', 'open'))) THEN
    RAISE EXCEPTION 'A CAPA can''t go from % to %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'verified' AND NEW.verified_by IS NOT DISTINCT FROM NEW.implemented_by THEN
    RAISE EXCEPTION 'A CAPA is verified by someone other than the person who implemented it';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER capa_guard BEFORE INSERT OR UPDATE OR DELETE ON "capa" FOR EACH ROW EXECUTE FUNCTION guard_capa();

CREATE OR REPLACE FUNCTION guard_nonconformance() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on nonconformance is not permitted -- cancel it'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'open' THEN RAISE EXCEPTION 'A non-conformance starts open'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.ncr_number <> OLD.ncr_number OR NEW.source <> OLD.source THEN RAISE EXCEPTION 'A non-conformance''s number and source are fixed'; END IF;
  IF OLD.status IN ('closed', 'cancelled') THEN RAISE EXCEPTION 'A % non-conformance is final', OLD.status; END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'open' AND NEW.status IN ('investigating', 'dispositioned', 'cancelled'))
    OR (OLD.status = 'investigating' AND NEW.status IN ('dispositioned', 'cancelled'))
    OR (OLD.status = 'dispositioned' AND NEW.status = 'closed')) THEN
    RAISE EXCEPTION 'A non-conformance can''t go from % to %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'closed' AND EXISTS (SELECT 1 FROM capa c WHERE c.ncr_id = NEW.id AND c.status IN ('open', 'implemented')) THEN
    RAISE EXCEPTION 'Every CAPA of this non-conformance must be verified or cancelled before it is closed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER nonconformance_guard BEFORE INSERT OR UPDATE OR DELETE ON "nonconformance" FOR EACH ROW EXECUTE FUNCTION guard_nonconformance();

CREATE TABLE "receipt_inspection" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "goods_receipt_line_id" UUID NOT NULL,
    "plan_id" UUID,
    "sample_qty" DECIMAL(14,4) NOT NULL,
    "defective_qty" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "result" TEXT NOT NULL,
    "notes" TEXT,
    "ncr_id" UUID,
    "inspector_user_id" UUID,
    "client_request_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "receipt_inspection_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "receipt_inspection_result" CHECK ("result" IN ('pass', 'fail')),
    CONSTRAINT "receipt_inspection_qty" CHECK ("sample_qty" > 0 AND "defective_qty" >= 0 AND "defective_qty" <= "sample_qty")
);
CREATE UNIQUE INDEX "receipt_inspection_org_id_id_key" ON "receipt_inspection"("org_id", "id");
CREATE UNIQUE INDEX "receipt_inspection_crid_key" ON "receipt_inspection"("org_id", "client_request_id");
CREATE INDEX "receipt_inspection_line_idx" ON "receipt_inspection"("goods_receipt_line_id");
ALTER TABLE "receipt_inspection" ADD CONSTRAINT "ri_line_fkey" FOREIGN KEY ("org_id", "goods_receipt_line_id") REFERENCES "goods_receipt_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "receipt_inspection" ADD CONSTRAINT "ri_plan_fkey" FOREIGN KEY ("org_id", "plan_id") REFERENCES "inspection_plan"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "receipt_inspection" ADD CONSTRAINT "ri_ncr_fkey" FOREIGN KEY ("org_id", "ncr_id") REFERENCES "nonconformance"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER receipt_inspection_append_only BEFORE DELETE ON "receipt_inspection" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE TABLE "receipt_inspection_measurement" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "inspection_id" UUID NOT NULL,
    "characteristic_id" UUID NOT NULL,
    "characteristic_name" TEXT NOT NULL,
    "min_value" DECIMAL(14,4),
    "max_value" DECIMAL(14,4),
    "measured_value" DECIMAL(14,4) NOT NULL,
    "passed" BOOLEAN NOT NULL,
    "instrument_id" UUID,
    "recorded_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "receipt_inspection_measurement_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "rim_characteristic_idx" ON "receipt_inspection_measurement"("characteristic_id", "recorded_at");
ALTER TABLE "receipt_inspection_measurement" ADD CONSTRAINT "rim_inspection_fkey" FOREIGN KEY ("org_id", "inspection_id") REFERENCES "receipt_inspection"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "receipt_inspection_measurement" ADD CONSTRAINT "rim_characteristic_fkey" FOREIGN KEY ("org_id", "characteristic_id") REFERENCES "inspection_characteristic"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "receipt_inspection_measurement" ADD CONSTRAINT "rim_instrument_fkey" FOREIGN KEY ("org_id", "instrument_id") REFERENCES "measuring_instrument"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION assert_instrument_usable() RETURNS trigger AS $$
DECLARE
  i record;
BEGIN
  IF NEW.instrument_id IS NULL THEN RETURN NEW; END IF;
  SELECT status, next_due_on, code INTO i FROM measuring_instrument WHERE id = NEW.instrument_id;
  IF i.status <> 'in_service' THEN RAISE EXCEPTION 'Instrument % is %', i.code, replace(i.status, '_', ' '); END IF;
  IF i.next_due_on IS NULL OR i.next_due_on < current_date THEN RAISE EXCEPTION 'Instrument % is not calibrated (calibration due)', i.code; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER rim_instrument_usable BEFORE INSERT ON "receipt_inspection_measurement" FOR EACH ROW EXECUTE FUNCTION assert_instrument_usable();
CREATE TRIGGER rim_append_only BEFORE UPDATE OR DELETE ON "receipt_inspection_measurement" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT UPDATE (stage) ON inspection_plan TO mops_runtime;
    GRANT SELECT, INSERT ON measuring_instrument TO mops_runtime;
    GRANT UPDATE (name, location, interval_days, status, last_calibrated_on, next_due_on, updated_at) ON measuring_instrument TO mops_runtime;
    GRANT SELECT, INSERT ON calibration_record TO mops_runtime;
    GRANT SELECT, INSERT ON nonconformance TO mops_runtime;
    GRANT UPDATE (severity, title, description, status, containment, root_cause, disposition, disposition_note, closed_by, closed_at, cancelled_reason, updated_at) ON nonconformance TO mops_runtime;
    GRANT SELECT, INSERT ON capa TO mops_runtime;
    GRANT UPDATE (title, description, owner_user_id, due_date, status, action_taken, implemented_by, implemented_at, verification_note, verified_by, verified_at, cancelled_reason, updated_at) ON capa TO mops_runtime;
    GRANT SELECT, INSERT ON receipt_inspection TO mops_runtime;
    GRANT UPDATE (ncr_id) ON receipt_inspection TO mops_runtime;
    GRANT SELECT, INSERT ON receipt_inspection_measurement TO mops_runtime;
  END IF;
END $$;
