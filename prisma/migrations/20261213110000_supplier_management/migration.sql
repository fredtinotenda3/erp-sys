-- Supplier management (core, industry-agnostic).
--
--  - supplier.qualification_status: unassessed (default, as every existing supplier) | approved |
--    conditional | blocked. supplier.risk_level: low | medium | high, or NULL = not assessed.
--    Both are set ONLY by recording a supplier_review (the trigger below copies them), so every change has
--    a dated, attributed record with its reasons.
--  - supplier_review: append-only assessments (qualification, risk, optional 1-5 scores for quality,
--    delivery and service, notes).
--  - A blocked supplier gets no new purchase order, no PO confirmation, and no standalone bill. Bills
--    against purchase orders placed before the block, and payments of what is owed, still go through: the
--    goods were ordered and the debt is real.
--  - The performance scorecard (on-time, acceptance, lead time, prices, spend) is computed from receipts,
--    purchase orders and bills when asked for; nothing is stored.

CREATE TYPE "SupplierQualificationStatus" AS ENUM ('unassessed', 'approved', 'conditional', 'blocked');
CREATE TYPE "SupplierRiskLevel" AS ENUM ('low', 'medium', 'high');

ALTER TABLE "supplier" ADD COLUMN "qualification_status" "SupplierQualificationStatus" NOT NULL DEFAULT 'unassessed';
ALTER TABLE "supplier" ADD COLUMN "risk_level" "SupplierRiskLevel";
ALTER TABLE "supplier" ADD COLUMN "last_reviewed_at" DATE;

CREATE TABLE "supplier_review" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "review_date" DATE NOT NULL,
    "qualification_status" "SupplierQualificationStatus" NOT NULL,
    "risk_level" "SupplierRiskLevel",
    "quality_score" SMALLINT,
    "delivery_score" SMALLINT,
    "service_score" SMALLINT,
    "notes" TEXT NOT NULL,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "supplier_review_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_review_scores" CHECK (("quality_score" IS NULL OR "quality_score" BETWEEN 1 AND 5) AND ("delivery_score" IS NULL OR "delivery_score" BETWEEN 1 AND 5) AND ("service_score" IS NULL OR "service_score" BETWEEN 1 AND 5)),
    CONSTRAINT "supplier_review_notes_present" CHECK (length(btrim("notes")) BETWEEN 5 AND 2000),
    CONSTRAINT "supplier_review_not_unassessed" CHECK ("qualification_status" <> 'unassessed')
);
CREATE UNIQUE INDEX "supplier_review_org_id_client_request_id_key" ON "supplier_review"("org_id", "client_request_id");
CREATE INDEX "supplier_review_supplier_idx" ON "supplier_review"("supplier_id", "review_date");
ALTER TABLE "supplier_review" ADD CONSTRAINT "supplier_review_supplier_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER supplier_review_append_only BEFORE UPDATE OR DELETE ON "supplier_review"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- The latest review (by date, then time recorded) decides the supplier's standing.
CREATE OR REPLACE FUNCTION apply_supplier_review() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM supplier_review r WHERE r.supplier_id = NEW.supplier_id AND r.id <> NEW.id AND r.review_date > NEW.review_date) THEN
    UPDATE supplier SET qualification_status = NEW.qualification_status, risk_level = NEW.risk_level, last_reviewed_at = NEW.review_date, updated_at = now()
     WHERE id = NEW.supplier_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER supplier_review_apply AFTER INSERT ON "supplier_review"
  FOR EACH ROW EXECUTE FUNCTION apply_supplier_review();

-- Standing changes only through a review (the update made by the trigger above runs one trigger level down).
CREATE OR REPLACE FUNCTION guard_supplier_standing() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.qualification_status <> 'unassessed' OR NEW.risk_level IS NOT NULL OR NEW.last_reviewed_at IS NOT NULL THEN
      RAISE EXCEPTION 'A new supplier starts unassessed; record a review to qualify it';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.qualification_status IS DISTINCT FROM OLD.qualification_status OR NEW.risk_level IS DISTINCT FROM OLD.risk_level OR NEW.last_reviewed_at IS DISTINCT FROM OLD.last_reviewed_at)
     AND pg_trigger_depth() < 2 THEN
    RAISE EXCEPTION 'A supplier''s qualification and risk change only by recording a review';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER supplier_standing_guard BEFORE INSERT OR UPDATE ON "supplier"
  FOR EACH ROW EXECUTE FUNCTION guard_supplier_standing();

CREATE OR REPLACE FUNCTION assert_supplier_not_blocked() RETURNS trigger AS $$
DECLARE
  q text;
BEGIN
  IF TG_TABLE_NAME = 'purchase_order' THEN
    IF TG_OP = 'UPDATE' AND NOT (OLD.status::text = 'draft' AND NEW.status::text = 'confirmed') THEN RETURN NEW; END IF;
  ELSIF TG_TABLE_NAME = 'supplier_invoice' THEN
    IF NEW.purchase_order_id IS NOT NULL OR NEW.is_opening_balance THEN RETURN NEW; END IF;
    IF TG_OP = 'UPDATE' AND NEW.supplier_id = OLD.supplier_id THEN RETURN NEW; END IF;
  END IF;
  SELECT qualification_status::text INTO q FROM supplier WHERE id = NEW.supplier_id;
  IF q = 'blocked' THEN
    RAISE EXCEPTION 'This supplier is blocked: no new orders or standalone bills';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER purchase_order_supplier_not_blocked BEFORE INSERT OR UPDATE OF status ON "purchase_order"
  FOR EACH ROW EXECUTE FUNCTION assert_supplier_not_blocked();
CREATE TRIGGER supplier_invoice_supplier_not_blocked BEFORE INSERT OR UPDATE OF supplier_id ON "supplier_invoice"
  FOR EACH ROW EXECUTE FUNCTION assert_supplier_not_blocked();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON supplier_review TO mops_runtime;
  END IF;
END $$;
