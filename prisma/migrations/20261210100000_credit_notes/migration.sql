-- Credit notes against issued invoices (core, industry-agnostic).
--
-- Enforced here so no service bug can produce a wrong receivable:
--   1. A credit note line credits part of ONE line of the credit note's own invoice, at that
--      line's unit price or lower (price correction), with that line's discount % and frozen tax
--      code/% -- and the same frozen arithmetic as invoices (assert_line_amounts).
--   2. Per invoice line, credited totals on non-void credit notes never exceed the line's total;
--      a single credit line never credits more than the invoiced quantity.
--   3. Lines change only while the credit note is a draft; never updated.
--   4. draft -> issued (CN- number, gap-free, assigned at issue) -> void. Issued and void credit
--      notes never otherwise change; nothing is deleted. Only an ISSUED invoice can be credited.
--   5. An invoice with any non-void credit note can't be voided (guard_invoice_change, replaced).
--   6. Payment allocations may not exceed (invoice total - issued credits)
--      (assert_payment_allocation_valid, replaced).
-- Effect on what is owed: outstanding = total - issued credits - payments. Crediting a paid
-- invoice leaves the customer in credit (reported as such; refunds are out of scope).

CREATE TYPE "CreditNoteStatus" AS ENUM ('draft', 'issued', 'void');

CREATE TABLE "credit_note" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "credit_note_number" TEXT,
    "invoice_id" UUID NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" "CreditNoteStatus" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL,
    "reason" TEXT NOT NULL,
    "issue_date" DATE,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "issued_at" TIMESTAMP(3),
    "issued_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "credit_note_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "credit_note_issue_fields_consistency" CHECK (
      ("credit_note_number" IS NULL) = ("issued_at" IS NULL) AND ("credit_note_number" IS NULL) = ("issue_date" IS NULL)
    ),
    CONSTRAINT "credit_note_issued_has_number" CHECK ("status" <> 'issued' OR "credit_note_number" IS NOT NULL),
    CONSTRAINT "credit_note_draft_has_no_number" CHECK ("status" <> 'draft' OR "credit_note_number" IS NULL),
    CONSTRAINT "credit_note_void_fields_consistency" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL)),
    CONSTRAINT "credit_note_number_format" CHECK ("credit_note_number" IS NULL OR "credit_note_number" ~ '^CN-[0-9]{6,}$'),
    CONSTRAINT "credit_note_reason_present" CHECK (length(btrim("reason")) >= 5)
);

CREATE TABLE "credit_note_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "credit_note_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "uom" TEXT NOT NULL,
    "unit_price" DECIMAL(14,4) NOT NULL,
    "gross_amount" DECIMAL(14,4) NOT NULL,
    "discount_percent" DECIMAL(7,4) NOT NULL,
    "discount_amount" DECIMAL(14,4) NOT NULL,
    "net_amount" DECIMAL(14,4) NOT NULL,
    "tax_code" TEXT,
    "tax_percent" DECIMAL(7,4) NOT NULL,
    "tax_amount" DECIMAL(14,4) NOT NULL,
    "line_total" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,

    CONSTRAINT "credit_note_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "credit_note_line_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "credit_note_line_price_nonnegative" CHECK ("unit_price" >= 0),
    CONSTRAINT "credit_note_line_line_no_positive" CHECK ("line_no" > 0)
);

CREATE UNIQUE INDEX "credit_note_org_id_credit_note_number_key" ON "credit_note"("org_id", "credit_note_number");
CREATE UNIQUE INDEX "credit_note_org_id_id_key" ON "credit_note"("org_id", "id");
CREATE UNIQUE INDEX "credit_note_org_id_client_request_id_key" ON "credit_note"("org_id", "client_request_id");
CREATE INDEX "credit_note_org_id_invoice_id_idx" ON "credit_note"("org_id", "invoice_id");
CREATE UNIQUE INDEX "credit_note_line_org_id_id_key" ON "credit_note_line"("org_id", "id");
CREATE UNIQUE INDEX "credit_note_line_credit_note_id_line_no_key" ON "credit_note_line"("credit_note_id", "line_no");
CREATE INDEX "credit_note_line_invoice_line_id_idx" ON "credit_note_line"("invoice_line_id");

ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_org_id_invoice_id_fkey" FOREIGN KEY ("org_id", "invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_org_id_customer_id_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "credit_note" ADD CONSTRAINT "credit_note_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "credit_note_line" ADD CONSTRAINT "credit_note_line_org_id_credit_note_id_fkey" FOREIGN KEY ("org_id", "credit_note_id") REFERENCES "credit_note"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "credit_note_line" ADD CONSTRAINT "credit_note_line_org_id_invoice_line_id_fkey" FOREIGN KEY ("org_id", "invoice_line_id") REFERENCES "invoice_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Rule 4: credit note header lifecycle.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_credit_note_change() RETURNS trigger AS $$
DECLARE
  inv_status text;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on credit_note is not permitted -- void it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.invoice_id <> OLD.invoice_id
     OR NEW.customer_id <> OLD.customer_id OR NEW.currency <> OLD.currency OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A credit note''s organization, branch, invoice, customer, currency and request id never change';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void credit note cannot be changed';
  END IF;
  IF OLD.status = 'issued' THEN
    IF NEW.status <> 'void' OR NEW.credit_note_number IS DISTINCT FROM OLD.credit_note_number OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
       OR NEW.issued_at IS DISTINCT FROM OLD.issued_at OR NEW.reason <> OLD.reason THEN
      RAISE EXCEPTION 'An issued credit note cannot be changed; void it with a reason instead';
    END IF;
  END IF;
  IF NEW.status = 'issued' AND OLD.status = 'draft' THEN
    SELECT status INTO inv_status FROM invoice WHERE id = NEW.invoice_id FOR UPDATE;
    IF inv_status <> 'issued' THEN
      RAISE EXCEPTION 'Only an issued invoice can be credited (this one is %)', inv_status;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM credit_note_line WHERE credit_note_id = NEW.id) THEN
      RAISE EXCEPTION 'A credit note with no lines cannot be issued';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_note_guard
  BEFORE UPDATE OR DELETE ON credit_note
  FOR EACH ROW EXECUTE FUNCTION guard_credit_note_change();

-- ---------------------------------------------------------------------------
-- Rules 1-3: credit note lines.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_credit_note_line_change() RETURNS trigger AS $$
DECLARE
  cn record;
  il record;
  dec integer;
  already numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE on credit_note_line is not permitted -- replace the draft''s lines instead';
  END IF;
  SELECT status, currency, invoice_id INTO cn FROM credit_note WHERE id = COALESCE(NEW.credit_note_id, OLD.credit_note_id);
  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF cn.status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of an % credit note cannot be changed', cn.status;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  SELECT * INTO il FROM invoice_line WHERE id = NEW.invoice_line_id;
  IF il.invoice_id <> cn.invoice_id THEN
    RAISE EXCEPTION 'A credit note line must credit a line of the credit note''s own invoice';
  END IF;
  IF NEW.currency <> cn.currency OR NEW.currency <> il.currency THEN
    RAISE EXCEPTION 'Credit note line currency % does not match the credit note / invoice currency', NEW.currency;
  END IF;
  IF NEW.unit_price > il.unit_price THEN
    RAISE EXCEPTION 'A credit can''t be priced above the invoiced unit price (% > %)', NEW.unit_price, il.unit_price;
  END IF;
  IF NEW.quantity > il.quantity THEN
    RAISE EXCEPTION 'A credit line can''t credit more than the invoiced quantity (% > %)', NEW.quantity, il.quantity;
  END IF;
  IF NEW.discount_percent <> il.discount_percent OR NEW.tax_percent <> il.tax_percent OR NEW.tax_code IS DISTINCT FROM il.tax_code THEN
    RAISE EXCEPTION 'A credit line must use the invoice line''s own discount and tax';
  END IF;
  SELECT decimals INTO dec FROM currency WHERE code = NEW.currency;
  PERFORM assert_line_amounts(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                              NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, COALESCE(dec, 2));

  -- Serialise every creditor of this invoice before summing.
  PERFORM 1 FROM invoice WHERE id = cn.invoice_id FOR UPDATE;
  SELECT COALESCE(sum(l.line_total), 0) INTO already
    FROM credit_note_line l JOIN credit_note c ON c.id = l.credit_note_id
   WHERE l.invoice_line_id = NEW.invoice_line_id AND c.status <> 'void';
  IF already + NEW.line_total > il.line_total THEN
    RAISE EXCEPTION 'Crediting % more would exceed invoice line total % (% already credited)', NEW.line_total, il.line_total, already;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_credit_note_line_guard
  BEFORE INSERT OR UPDATE OR DELETE ON credit_note_line
  FOR EACH ROW EXECUTE FUNCTION guard_credit_note_line_change();

-- ---------------------------------------------------------------------------
-- Rule 5: replace the invoice guard (all earlier rules kept verbatim, plus credit notes).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_invoice_change() RETURNS trigger AS $$
DECLARE
  live_allocations integer;
  live_credits integer;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on invoice is not permitted -- void it instead';
  END IF;

  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.customer_id <> OLD.customer_id
     OR NEW.sales_order_id <> OLD.sales_order_id OR NEW.currency <> OLD.currency
     OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'An invoice''s organization, branch, customer, sales order, currency and request id never change';
  END IF;

  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void invoice cannot be changed';
  END IF;

  IF OLD.status = 'issued' THEN
    IF NEW.status <> 'void' THEN
      RAISE EXCEPTION 'An issued invoice cannot be changed; void it with a reason instead';
    END IF;
    IF NEW.invoice_number IS DISTINCT FROM OLD.invoice_number OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
       OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.issued_at IS DISTINCT FROM OLD.issued_at
       OR NEW.issued_by IS DISTINCT FROM OLD.issued_by OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.customer_reference IS DISTINCT FROM OLD.customer_reference OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Voiding an issued invoice may only set its void fields';
    END IF;
  END IF;

  IF NEW.status = 'void' AND OLD.status <> 'void' THEN
    SELECT count(*) INTO live_allocations
      FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
     WHERE a.invoice_id = OLD.id AND p.status = 'recorded';
    IF live_allocations > 0 THEN
      RAISE EXCEPTION 'This invoice has payments allocated to it; void those payments before voiding the invoice';
    END IF;
    SELECT count(*) INTO live_credits FROM credit_note WHERE invoice_id = OLD.id AND status <> 'void';
    IF live_credits > 0 THEN
      RAISE EXCEPTION 'This invoice has credit notes; void them before voiding the invoice';
    END IF;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- Rule 6: replace the allocation check -- an invoice can be paid up to total - issued credits.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_payment_allocation_valid() RETURNS trigger AS $$
DECLARE
  pay record;
  inv record;
  allocated_from_payment numeric;
  invoice_total numeric;
  credited numeric;
  paid_on_invoice numeric;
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

  SELECT COALESCE(sum(amount), 0) INTO allocated_from_payment FROM payment_allocation WHERE payment_id = NEW.payment_id;
  IF allocated_from_payment + NEW.amount > pay.amount THEN
    RAISE EXCEPTION 'Allocation exceeds the payment''s unallocated amount (% of % already allocated)', allocated_from_payment, pay.amount;
  END IF;

  SELECT COALESCE(sum(line_total), 0) INTO invoice_total FROM invoice_line WHERE invoice_id = NEW.invoice_id;
  SELECT COALESCE(sum(l.line_total), 0) INTO credited
    FROM credit_note_line l JOIN credit_note c ON c.id = l.credit_note_id
   WHERE c.invoice_id = NEW.invoice_id AND c.status = 'issued';
  SELECT COALESCE(sum(a.amount), 0) INTO paid_on_invoice
    FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
   WHERE a.invoice_id = NEW.invoice_id AND p.status = 'recorded';
  IF paid_on_invoice + NEW.amount > invoice_total - credited THEN
    RAISE EXCEPTION 'Allocation exceeds the invoice''s outstanding amount (% of % already paid, % credited)', paid_on_invoice, invoice_total, credited;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON credit_note TO mops_runtime;
    GRANT UPDATE (status, credit_note_number, issue_date, reason, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON credit_note TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON credit_note_line TO mops_runtime;
  END IF;
END
$$;
