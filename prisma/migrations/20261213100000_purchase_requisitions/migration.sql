-- Purchase requisitions (core, industry-agnostic).
--
--  - purchase_requisition: an internal request to buy, raised by the person who needs the goods, in a
--    branch. Gap-free PR-00001 numbers. draft -> submitted -> approved | rejected; draft / submitted /
--    approved -> cancelled. The requester can't approve or reject their own requisition (segregation of
--    duties, enforced here as well as in the service). Never deleted.
--  - purchase_requisition_line: item, quantity in the item's unit at the time, needed-by date, optional
--    estimated unit price (with its currency) -- an estimate, never a commitment. Lines change only while
--    the requisition is a draft.
--  - purchase_requisition_conversion: append-only trail of approved lines turned into purchase-order lines.
--    The ordered quantity of a line is the sum of its conversions whose purchase order is not cancelled, so
--    cancelling a PO frees the quantity again. Converting more than the remaining quantity is refused.

CREATE TYPE "PurchaseRequisitionStatus" AS ENUM ('draft', 'submitted', 'approved', 'rejected', 'cancelled');

CREATE TABLE "purchase_requisition" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "requisition_number" TEXT NOT NULL,
    "status" "PurchaseRequisitionStatus" NOT NULL DEFAULT 'draft',
    "purpose" TEXT NOT NULL,
    "needed_by" DATE,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "submitted_at" TIMESTAMP(3),
    "decided_by" UUID,
    "decided_at" TIMESTAMP(3),
    "decision_note" TEXT,
    "cancelled_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "purchase_requisition_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_requisition_number_format" CHECK ("requisition_number" ~ '^PR-[0-9]{5,}$'),
    CONSTRAINT "purchase_requisition_purpose_present" CHECK (length(btrim("purpose")) BETWEEN 3 AND 500),
    CONSTRAINT "purchase_requisition_decision_fields" CHECK (("status" IN ('approved', 'rejected')) = ("decided_at" IS NOT NULL) OR ("status" = 'cancelled')),
    CONSTRAINT "purchase_requisition_reject_reason" CHECK ("status" <> 'rejected' OR length(btrim(coalesce("decision_note", ''))) >= 5),
    CONSTRAINT "purchase_requisition_cancel_reason" CHECK (("status" = 'cancelled') = ("cancelled_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "purchase_requisition_org_id_id_key" ON "purchase_requisition"("org_id", "id");
CREATE UNIQUE INDEX "purchase_requisition_org_id_requisition_number_key" ON "purchase_requisition"("org_id", "requisition_number");
CREATE UNIQUE INDEX "purchase_requisition_org_id_client_request_id_key" ON "purchase_requisition"("org_id", "client_request_id");
CREATE INDEX "purchase_requisition_org_id_status_idx" ON "purchase_requisition"("org_id", "status");
ALTER TABLE "purchase_requisition" ADD CONSTRAINT "purchase_requisition_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisition" ADD CONSTRAINT "purchase_requisition_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "purchase_requisition_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "requisition_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "item_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "uom" TEXT NOT NULL,
    "needed_by" DATE,
    "estimated_unit_price" DECIMAL(14,4),
    "estimated_currency" CHAR(3),
    "notes" TEXT,
    CONSTRAINT "purchase_requisition_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_requisition_line_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "purchase_requisition_line_estimate_pair" CHECK (("estimated_unit_price" IS NULL) = ("estimated_currency" IS NULL)),
    CONSTRAINT "purchase_requisition_line_estimate_nonneg" CHECK ("estimated_unit_price" IS NULL OR "estimated_unit_price" >= 0)
);
CREATE UNIQUE INDEX "purchase_requisition_line_org_id_id_key" ON "purchase_requisition_line"("org_id", "id");
CREATE UNIQUE INDEX "purchase_requisition_line_requisition_id_line_no_key" ON "purchase_requisition_line"("requisition_id", "line_no");
ALTER TABLE "purchase_requisition_line" ADD CONSTRAINT "purchase_requisition_line_requisition_fkey" FOREIGN KEY ("org_id", "requisition_id") REFERENCES "purchase_requisition"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisition_line" ADD CONSTRAINT "purchase_requisition_line_item_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisition_line" ADD CONSTRAINT "purchase_requisition_line_currency_fkey" FOREIGN KEY ("estimated_currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "purchase_requisition_conversion" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "requisition_line_id" UUID NOT NULL,
    "purchase_order_id" UUID NOT NULL,
    "purchase_order_line_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "purchase_requisition_conversion_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "purchase_requisition_conversion_qty_positive" CHECK ("quantity" > 0)
);
CREATE UNIQUE INDEX "purchase_requisition_conversion_req_key" ON "purchase_requisition_conversion"("org_id", "client_request_id", "requisition_line_id");
CREATE UNIQUE INDEX "purchase_requisition_conversion_po_line_key" ON "purchase_requisition_conversion"("purchase_order_line_id");
CREATE INDEX "purchase_requisition_conversion_line_idx" ON "purchase_requisition_conversion"("requisition_line_id");
ALTER TABLE "purchase_requisition_conversion" ADD CONSTRAINT "purchase_requisition_conversion_line_fkey" FOREIGN KEY ("org_id", "requisition_line_id") REFERENCES "purchase_requisition_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisition_conversion" ADD CONSTRAINT "purchase_requisition_conversion_po_fkey" FOREIGN KEY ("org_id", "purchase_order_id") REFERENCES "purchase_order"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "purchase_requisition_conversion" ADD CONSTRAINT "purchase_requisition_conversion_po_line_fkey" FOREIGN KEY ("org_id", "purchase_order_line_id") REFERENCES "purchase_order_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Status transitions, segregation of duties, no deletes.
CREATE OR REPLACE FUNCTION guard_purchase_requisition_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on purchase_requisition is not permitted -- cancel it instead';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A requisition starts as a draft'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.requisition_number <> OLD.requisition_number OR NEW.created_by IS DISTINCT FROM OLD.created_by OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A requisition''s identity can''t change';
  END IF;
  IF OLD.status <> 'draft' AND (NEW.purpose <> OLD.purpose OR NEW.branch_id <> OLD.branch_id OR NEW.needed_by IS DISTINCT FROM OLD.needed_by) THEN
    RAISE EXCEPTION 'Only a draft requisition can be edited';
  END IF;
  IF NEW.status <> OLD.status AND NOT (
       (OLD.status = 'draft' AND NEW.status IN ('submitted', 'cancelled'))
    OR (OLD.status = 'submitted' AND NEW.status IN ('approved', 'rejected', 'cancelled', 'draft'))
    OR (OLD.status = 'approved' AND NEW.status = 'cancelled')) THEN
    RAISE EXCEPTION 'A requisition can''t go from % to %', OLD.status, NEW.status;
  END IF;
  IF NEW.status IN ('approved', 'rejected') AND OLD.status = 'submitted' AND NEW.decided_by IS NOT DISTINCT FROM OLD.created_by THEN
    RAISE EXCEPTION 'The requester can''t approve or reject their own requisition';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER purchase_requisition_guard BEFORE INSERT OR UPDATE OR DELETE ON "purchase_requisition"
  FOR EACH ROW EXECUTE FUNCTION guard_purchase_requisition_change();

CREATE OR REPLACE FUNCTION guard_purchase_requisition_line_change() RETURNS trigger AS $$
DECLARE
  s text;
BEGIN
  SELECT status::text INTO s FROM purchase_requisition WHERE id = COALESCE(NEW.requisition_id, OLD.requisition_id);
  IF s IS DISTINCT FROM 'draft' THEN
    RAISE EXCEPTION 'Lines change only while the requisition is a draft';
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER purchase_requisition_line_guard BEFORE INSERT OR UPDATE OR DELETE ON "purchase_requisition_line"
  FOR EACH ROW EXECUTE FUNCTION guard_purchase_requisition_line_change();

-- A conversion needs an approved requisition, the same item, and stays within the line's quantity.
CREATE OR REPLACE FUNCTION assert_requisition_conversion() RETURNS trigger AS $$
DECLARE
  l record;
  p record;
  ordered numeric;
BEGIN
  SELECT rl.item_id, rl.quantity, r.status::text AS status INTO l
    FROM purchase_requisition_line rl JOIN purchase_requisition r ON r.id = rl.requisition_id WHERE rl.id = NEW.requisition_line_id FOR SHARE OF r;
  IF l.status <> 'approved' THEN
    RAISE EXCEPTION 'Only an approved requisition can be ordered';
  END IF;
  SELECT pol.item_id, pol.po_id INTO p FROM purchase_order_line pol WHERE pol.id = NEW.purchase_order_line_id;
  IF p.item_id <> l.item_id OR p.po_id <> NEW.purchase_order_id THEN
    RAISE EXCEPTION 'A conversion links a requisition line to a purchase-order line for the same item';
  END IF;
  SELECT COALESCE(sum(c.quantity), 0) INTO ordered FROM purchase_requisition_conversion c JOIN purchase_order po ON po.id = c.purchase_order_id
   WHERE c.requisition_line_id = NEW.requisition_line_id AND po.status <> 'cancelled';
  IF ordered + NEW.quantity > l.quantity THEN
    RAISE EXCEPTION 'Ordering % would exceed the requisition line (% of % already ordered)', NEW.quantity, ordered, l.quantity;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER purchase_requisition_conversion_assert BEFORE INSERT ON "purchase_requisition_conversion"
  FOR EACH ROW EXECUTE FUNCTION assert_requisition_conversion();
CREATE TRIGGER purchase_requisition_conversion_append_only BEFORE UPDATE OR DELETE ON "purchase_requisition_conversion"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON purchase_requisition TO mops_runtime;
    GRANT UPDATE (status, purpose, branch_id, needed_by, submitted_at, decided_by, decided_at, decision_note, cancelled_reason, updated_at) ON purchase_requisition TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON purchase_requisition_line TO mops_runtime;
    GRANT SELECT, INSERT ON purchase_requisition_conversion TO mops_runtime;
  END IF;
END $$;
