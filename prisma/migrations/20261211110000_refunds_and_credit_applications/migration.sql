-- Customer refunds and applying a customer's credit to another invoice (core, industry-agnostic).
--
-- An invoice's balance, everywhere (service, AR, these checks), is:
--   total - issued credit notes - allocations from recorded payments
--         + credit applied OUT of it - credit applied INTO it + refunds paid out of it
-- Positive = owed by the customer; negative = the customer is in credit on that invoice.
-- A payment's unallocated cash is: amount - allocations - recorded refunds paid out of it.
--
-- credit_application: moves (part of) an invoice's credit balance onto another open invoice of the
--   same customer, branch and currency. Append-only; can be reversed once, with a reason.
-- customer_refund: money paid back to the customer, out of a payment's unallocated cash or an
--   invoice's credit balance. draft -> recorded (gap-free RF- number) -> void. Bounded at recording.
-- Every bound is re-checked here under row locks, whatever the service did.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TYPE "CreditApplicationStatus" AS ENUM ('active', 'reversed');
CREATE TYPE "CustomerRefundStatus" AS ENUM ('draft', 'recorded', 'void');

CREATE TABLE "credit_application" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "source_invoice_id" UUID NOT NULL,
    "target_invoice_id" UUID NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "applied_on" DATE NOT NULL,
    "status" "CreditApplicationStatus" NOT NULL DEFAULT 'active',
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reversed_at" TIMESTAMP(3),
    "reversed_by" UUID,
    "reverse_reason" TEXT,
    CONSTRAINT "credit_application_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "credit_application_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "credit_application_distinct_invoices" CHECK ("source_invoice_id" <> "target_invoice_id"),
    CONSTRAINT "credit_application_reversal_complete" CHECK (
      ("status" = 'reversed') = ("reversed_at" IS NOT NULL) AND ("status" = 'reversed') = ("reverse_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "credit_application_org_id_id_key" ON "credit_application"("org_id", "id");
CREATE UNIQUE INDEX "credit_application_org_id_client_request_id_key" ON "credit_application"("org_id", "client_request_id");
CREATE INDEX "credit_application_source_idx" ON "credit_application"("source_invoice_id");
CREATE INDEX "credit_application_target_idx" ON "credit_application"("target_invoice_id");
CREATE INDEX "credit_application_customer_idx" ON "credit_application"("org_id", "customer_id");
ALTER TABLE "credit_application" ADD CONSTRAINT "credit_application_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_application" ADD CONSTRAINT "credit_application_customer_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_application" ADD CONSTRAINT "credit_application_source_fkey" FOREIGN KEY ("org_id", "source_invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_application" ADD CONSTRAINT "credit_application_target_fkey" FOREIGN KEY ("org_id", "target_invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_application" ADD CONSTRAINT "credit_application_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT;

CREATE TABLE "customer_refund" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "refund_number" TEXT,
    "status" "CustomerRefundStatus" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "source_payment_id" UUID,
    "source_invoice_id" UUID,
    "refunded_on" DATE,
    "reference" TEXT,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "recorded_at" TIMESTAMP(3),
    "recorded_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    CONSTRAINT "customer_refund_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "customer_refund_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "customer_refund_one_source" CHECK (("source_payment_id" IS NULL) <> ("source_invoice_id" IS NULL)),
    CONSTRAINT "customer_refund_number_when_recorded" CHECK (("status" = 'draft') = ("refund_number" IS NULL) OR ("status" = 'void' AND "recorded_at" IS NULL AND "refund_number" IS NULL)),
    CONSTRAINT "customer_refund_recorded_fields" CHECK (("recorded_at" IS NULL) = ("refunded_on" IS NULL)),
    CONSTRAINT "customer_refund_void_fields" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "customer_refund_org_id_id_key" ON "customer_refund"("org_id", "id");
CREATE UNIQUE INDEX "customer_refund_org_id_client_request_id_key" ON "customer_refund"("org_id", "client_request_id");
CREATE UNIQUE INDEX "customer_refund_org_id_refund_number_key" ON "customer_refund"("org_id", "refund_number");
CREATE INDEX "customer_refund_customer_idx" ON "customer_refund"("org_id", "customer_id");
CREATE INDEX "customer_refund_source_payment_idx" ON "customer_refund"("source_payment_id");
CREATE INDEX "customer_refund_source_invoice_idx" ON "customer_refund"("source_invoice_id");
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_customer_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_payment_fkey" FOREIGN KEY ("org_id", "source_payment_id") REFERENCES "customer_payment"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_invoice_fkey" FOREIGN KEY ("org_id", "source_invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT;

-- ---------------------------------------------------------------------------
-- Balances (one definition for every check)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION invoice_balance(p_invoice uuid) RETURNS numeric AS $$
  SELECT COALESCE((SELECT sum(line_total) FROM invoice_line WHERE invoice_id = p_invoice), 0)
       - COALESCE((SELECT sum(l.line_total) FROM credit_note_line l JOIN credit_note c ON c.id = l.credit_note_id
                    WHERE c.invoice_id = p_invoice AND c.status = 'issued'), 0)
       - COALESCE((SELECT sum(a.amount) FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
                    WHERE a.invoice_id = p_invoice AND p.status = 'recorded'), 0)
       + COALESCE((SELECT sum(amount) FROM credit_application WHERE source_invoice_id = p_invoice AND status = 'active'), 0)
       - COALESCE((SELECT sum(amount) FROM credit_application WHERE target_invoice_id = p_invoice AND status = 'active'), 0)
       + COALESCE((SELECT sum(amount) FROM customer_refund WHERE source_invoice_id = p_invoice AND status = 'recorded'), 0)
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION payment_unallocated(p_payment uuid) RETURNS numeric AS $$
  SELECT (SELECT amount FROM customer_payment WHERE id = p_payment)
       - COALESCE((SELECT sum(amount) FROM payment_allocation WHERE payment_id = p_payment), 0)
       - COALESCE((SELECT sum(amount) FROM customer_refund WHERE source_payment_id = p_payment AND status = 'recorded'), 0)
$$ LANGUAGE sql STABLE;

-- ---------------------------------------------------------------------------
-- Payment allocations: refunds use up a payment too, and an invoice can't be paid beyond what it
-- still owes after credits (previously: beyond its total).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_payment_allocation_valid() RETURNS trigger AS $$
DECLARE
  pay record;
  inv record;
  left_on_payment numeric;
  owed numeric;
BEGIN
  SELECT * INTO pay FROM customer_payment WHERE id = NEW.payment_id AND org_id = NEW.org_id FOR UPDATE;
  SELECT * INTO inv FROM invoice WHERE id = NEW.invoice_id AND org_id = NEW.org_id FOR UPDATE;

  IF pay.status <> 'recorded' THEN
    RAISE EXCEPTION 'Cannot allocate from a void payment';
  END IF;
  IF inv.status <> 'issued' THEN
    RAISE EXCEPTION 'Payments can only be allocated to issued invoices (this one is %)', inv.status;
  END IF;
  IF pay.customer_id <> inv.customer_id THEN
    RAISE EXCEPTION 'Payment and invoice belong to different customers';
  END IF;
  IF pay.branch_id <> inv.branch_id THEN
    RAISE EXCEPTION 'Payment and invoice belong to different branches';
  END IF;
  IF pay.currency <> inv.currency THEN
    RAISE EXCEPTION 'Payment currency % does not match invoice currency % -- no implicit conversion', pay.currency, inv.currency;
  END IF;

  left_on_payment := payment_unallocated(NEW.payment_id);
  IF NEW.amount > left_on_payment THEN
    RAISE EXCEPTION 'Allocation exceeds the payment''s unallocated amount (% left)', left_on_payment;
  END IF;
  owed := invoice_balance(NEW.invoice_id);
  IF NEW.amount > owed THEN
    RAISE EXCEPTION 'Allocation exceeds the invoice''s outstanding amount (% owed)', greatest(owed, 0);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- A payment that has paid out a refund can't be voided until the refund is.
CREATE OR REPLACE FUNCTION guard_customer_payment_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on customer_payment is not permitted -- void it instead';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void payment cannot be changed';
  END IF;
  IF NEW.status <> 'void' THEN
    RAISE EXCEPTION 'A recorded payment can only be voided';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.payment_number <> OLD.payment_number
     OR NEW.customer_id <> OLD.customer_id OR NEW.received_on <> OLD.received_on OR NEW.amount <> OLD.amount
     OR NEW.currency <> OLD.currency OR NEW.method <> OLD.method OR NEW.reference IS DISTINCT FROM OLD.reference
     OR NEW.notes IS DISTINCT FROM OLD.notes OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'Voiding a payment may only set its void fields';
  END IF;
  IF EXISTS (SELECT 1 FROM customer_refund WHERE source_payment_id = OLD.id AND status = 'recorded') THEN
    RAISE EXCEPTION 'This payment has refunds paid out of it; void those refunds before voiding the payment';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- An invoice that credit was applied to or from, or that paid out a refund, can't be voided.
CREATE OR REPLACE FUNCTION guard_invoice_credit_links() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'void' AND OLD.status <> 'void' AND (
       EXISTS (SELECT 1 FROM credit_application WHERE (source_invoice_id = OLD.id OR target_invoice_id = OLD.id) AND status = 'active')
    OR EXISTS (SELECT 1 FROM customer_refund WHERE source_invoice_id = OLD.id AND status = 'recorded')) THEN
    RAISE EXCEPTION 'This invoice has credit applied to or from it, or refunds paid out of it; reverse those before voiding the invoice';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_credit_links BEFORE UPDATE ON invoice FOR EACH ROW EXECUTE FUNCTION guard_invoice_credit_links();

-- ---------------------------------------------------------------------------
-- Credit applications
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_credit_application() RETURNS trigger AS $$
DECLARE
  src record;
  tgt record;
  src_credit numeric;
  tgt_owed numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on credit_application is not permitted -- reverse it instead';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status <> 'active' OR NEW.status <> 'reversed'
       OR (to_jsonb(NEW) - 'status' - 'reversed_at' - 'reversed_by' - 'reverse_reason')
          <> (to_jsonb(OLD) - 'status' - 'reversed_at' - 'reversed_by' - 'reverse_reason') THEN
      RAISE EXCEPTION 'A credit application can only be reversed, once';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'A credit application is created active';
  END IF;
  -- Lock both invoices in id order (no deadlock with a concurrent application the other way round).
  PERFORM 1 FROM invoice WHERE id IN (NEW.source_invoice_id, NEW.target_invoice_id) ORDER BY id FOR UPDATE;
  SELECT * INTO src FROM invoice WHERE id = NEW.source_invoice_id AND org_id = NEW.org_id;
  SELECT * INTO tgt FROM invoice WHERE id = NEW.target_invoice_id AND org_id = NEW.org_id;
  IF src.status <> 'issued' OR tgt.status <> 'issued' THEN
    RAISE EXCEPTION 'Credit can only move between issued invoices';
  END IF;
  IF src.customer_id <> NEW.customer_id OR tgt.customer_id <> NEW.customer_id THEN
    RAISE EXCEPTION 'Credit can only move between invoices of the same customer';
  END IF;
  IF src.branch_id <> NEW.branch_id OR tgt.branch_id <> NEW.branch_id THEN
    RAISE EXCEPTION 'Credit can only move between invoices of the same branch';
  END IF;
  IF src.currency <> NEW.currency OR tgt.currency <> NEW.currency THEN
    RAISE EXCEPTION 'Credit can only move between invoices in the same currency -- no implicit conversion';
  END IF;
  src_credit := -invoice_balance(NEW.source_invoice_id);
  IF NEW.amount > src_credit THEN
    RAISE EXCEPTION 'Applying % exceeds the source invoice''s credit balance (%)', NEW.amount, greatest(src_credit, 0);
  END IF;
  tgt_owed := invoice_balance(NEW.target_invoice_id);
  IF NEW.amount > tgt_owed THEN
    RAISE EXCEPTION 'Applying % exceeds what the target invoice still owes (%)', NEW.amount, greatest(tgt_owed, 0);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_credit_application_guard BEFORE INSERT OR UPDATE OR DELETE ON credit_application FOR EACH ROW EXECUTE FUNCTION guard_credit_application();

-- ---------------------------------------------------------------------------
-- Refunds
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_customer_refund() RETURNS trigger AS $$
DECLARE
  src record;
  available numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on customer_refund is not permitted -- void it instead';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN
      RAISE EXCEPTION 'A refund is created as a draft';
    END IF;
    RETURN NEW;
  END IF;

  -- UPDATE: what never changes, then the allowed transitions.
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.customer_id <> OLD.customer_id OR NEW.currency <> OLD.currency
     OR NEW.source_payment_id IS DISTINCT FROM OLD.source_payment_id OR NEW.source_invoice_id IS DISTINCT FROM OLD.source_invoice_id
     OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A refund''s customer, branch, currency and source never change';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void refund cannot be changed';
  END IF;
  IF OLD.status = 'recorded' THEN
    IF NEW.status <> 'void'
       OR (to_jsonb(NEW) - 'status' - 'voided_at' - 'voided_by' - 'void_reason' - 'updated_at')
          <> (to_jsonb(OLD) - 'status' - 'voided_at' - 'voided_by' - 'void_reason' - 'updated_at') THEN
      RAISE EXCEPTION 'A recorded refund can only be voided';
    END IF;
    RETURN NEW;
  END IF;

  -- OLD.status = 'draft'
  IF NEW.status = 'recorded' THEN
    IF NEW.source_payment_id IS NOT NULL THEN
      SELECT * INTO src FROM customer_payment WHERE id = NEW.source_payment_id AND org_id = NEW.org_id FOR UPDATE;
      IF src.status <> 'recorded' THEN
        RAISE EXCEPTION 'A refund can''t be paid out of a void payment';
      END IF;
      available := payment_unallocated(NEW.source_payment_id);
    ELSE
      SELECT * INTO src FROM invoice WHERE id = NEW.source_invoice_id AND org_id = NEW.org_id FOR UPDATE;
      IF src.status <> 'issued' THEN
        RAISE EXCEPTION 'A refund can only be paid out of an issued invoice''s credit balance';
      END IF;
      available := -invoice_balance(NEW.source_invoice_id);
    END IF;
    IF src.customer_id <> NEW.customer_id OR src.branch_id <> NEW.branch_id OR src.currency <> NEW.currency THEN
      RAISE EXCEPTION 'A refund must match its source''s customer, branch and currency';
    END IF;
    IF NEW.amount > available THEN
      RAISE EXCEPTION 'Refunding % exceeds what is available to refund (%)', NEW.amount, greatest(available, 0);
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_customer_refund_guard BEFORE INSERT OR UPDATE OR DELETE ON customer_refund FOR EACH ROW EXECUTE FUNCTION guard_customer_refund();

-- ---------------------------------------------------------------------------
-- Approvals: refunds can be gated like purchase orders and credit notes.
-- ---------------------------------------------------------------------------
ALTER TABLE "approval_policy" DROP CONSTRAINT "approval_policy_entity_type_known";
ALTER TABLE "approval_policy" ADD CONSTRAINT "approval_policy_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake', 'customer_refund'));
ALTER TABLE "approval_request" DROP CONSTRAINT "approval_request_entity_type_known";
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake', 'customer_refund'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON credit_application TO mops_runtime;
    GRANT UPDATE (status, reversed_at, reversed_by, reverse_reason) ON credit_application TO mops_runtime;
    GRANT SELECT, INSERT ON customer_refund TO mops_runtime;
    GRANT UPDATE (status, refund_number, amount, method, refunded_on, reference, notes, recorded_at, recorded_by, voided_at, voided_by, void_reason, updated_at) ON customer_refund TO mops_runtime;
  END IF;
END
$$;
