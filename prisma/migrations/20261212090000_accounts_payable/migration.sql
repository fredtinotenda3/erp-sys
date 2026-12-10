-- Accounts Payable (core, industry-agnostic). Mirrors Receivables.
--
-- Tables: supplier_invoice (a "bill"), supplier_invoice_line, debit_note, debit_note_line,
-- supplier_payment, supplier_payment_allocation.
--
-- Rules the database enforces (the services check them first, under their own locks):
--   1. A bill is draft -> posted (gap-free BILL-000001, invoice + due date) -> void. A posted bill and
--      its lines never change; nothing is deleted. Void is refused while live payment allocations or
--      non-void debit notes exist.
--   2. The supplier's own invoice number is required and unique per supplier among non-void bills
--      (duplicate-bill guard). Opening-balance bills (data import) follow the same rule.
--   3. Line arithmetic is verified (assert_line_amounts_v2, one tax per line), currency = the bill's.
--   4. A line taken from a purchase order: the PO is the bill's, same supplier and currency, the item is
--      the PO line's, and billed quantity on non-void bills never exceeds the quantity ACCEPTED at goods
--      receipt (two-way match on quantity; the price is the supplier's and may differ from the PO's).
--   5. A debit note credits quantities of one POSTED bill's lines at that line's price or lower, with the
--      line's own discount and tax; per bill line, non-void debit notes never exceed the line total.
--   6. A supplier payment is draft -> recorded (gap-free PAY-000001) -> void; recorded amounts never
--      change. Allocations are append-only: recorded payment, posted bill, same supplier / branch /
--      currency, never more than the payment has unallocated or the bill still owes.
--   7. One balance definition (supplier_invoice_balance): total - issued debit notes - allocations from
--      recorded payments. Negative = the supplier owes us (over-debited).

CREATE TYPE "SupplierInvoiceStatus" AS ENUM ('draft', 'posted', 'void');
CREATE TYPE "DebitNoteStatus" AS ENUM ('draft', 'issued', 'void');
CREATE TYPE "SupplierPaymentStatus" AS ENUM ('draft', 'recorded', 'void');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "supplier_invoice" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "bill_number" TEXT,
    "supplier_id" UUID NOT NULL,
    "purchase_order_id" UUID,
    "supplier_reference" TEXT NOT NULL,
    "is_opening_balance" BOOLEAN NOT NULL DEFAULT false,
    "status" "SupplierInvoiceStatus" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL,
    "prices_include_tax" BOOLEAN NOT NULL DEFAULT false,
    "invoice_date" DATE,
    "due_date" DATE,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "posted_at" TIMESTAMP(3),
    "posted_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_invoice_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_invoice_post_fields" CHECK (
      ("bill_number" IS NULL) = ("posted_at" IS NULL)
      AND ("bill_number" IS NULL OR ("invoice_date" IS NOT NULL AND "due_date" IS NOT NULL))
    ),
    CONSTRAINT "supplier_invoice_posted_has_number" CHECK ("status" <> 'posted' OR "bill_number" IS NOT NULL),
    CONSTRAINT "supplier_invoice_draft_has_no_number" CHECK ("status" <> 'draft' OR "bill_number" IS NULL),
    CONSTRAINT "supplier_invoice_due_not_before_invoice" CHECK ("due_date" IS NULL OR "invoice_date" IS NULL OR "due_date" >= "invoice_date"),
    CONSTRAINT "supplier_invoice_void_fields" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL)),
    CONSTRAINT "supplier_invoice_number_format" CHECK ("bill_number" IS NULL OR "bill_number" ~ '^BILL-[0-9]{6,}$'),
    CONSTRAINT "supplier_invoice_reference_present" CHECK (length(btrim("supplier_reference")) BETWEEN 1 AND 100),
    CONSTRAINT "supplier_invoice_opening_has_no_po" CHECK (NOT "is_opening_balance" OR "purchase_order_id" IS NULL)
);

CREATE TABLE "supplier_invoice_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "supplier_invoice_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "purchase_order_line_id" UUID,
    "item_id" UUID,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "uom" TEXT,
    "unit_price" DECIMAL(14,4) NOT NULL,
    "gross_amount" DECIMAL(14,4) NOT NULL,
    "discount_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "discount_amount" DECIMAL(14,4) NOT NULL,
    "net_amount" DECIMAL(14,4) NOT NULL,
    "tax_rate_id" UUID,
    "tax_code" TEXT,
    "tax_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "tax_amount" DECIMAL(14,4) NOT NULL,
    "line_total" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "price_includes_tax" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "supplier_invoice_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_invoice_line_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "supplier_invoice_line_price_nonnegative" CHECK ("unit_price" >= 0),
    CONSTRAINT "supplier_invoice_line_no_positive" CHECK ("line_no" > 0),
    CONSTRAINT "supplier_invoice_line_discount_range" CHECK ("discount_percent" >= 0 AND "discount_percent" <= 100),
    CONSTRAINT "supplier_invoice_line_tax_named" CHECK (("tax_rate_id" IS NULL) = ("tax_code" IS NULL) AND ("tax_rate_id" IS NOT NULL OR "tax_percent" = 0)),
    CONSTRAINT "supplier_invoice_line_description_present" CHECK (length(btrim("description")) BETWEEN 1 AND 500)
);

CREATE TABLE "debit_note" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "debit_note_number" TEXT,
    "supplier_invoice_id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "status" "DebitNoteStatus" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL,
    "issue_date" DATE,
    "reason" TEXT NOT NULL,
    "supplier_reference" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "issued_at" TIMESTAMP(3),
    "issued_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "debit_note_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "debit_note_issue_fields" CHECK (("debit_note_number" IS NULL) = ("issued_at" IS NULL) AND ("debit_note_number" IS NULL) = ("issue_date" IS NULL)),
    CONSTRAINT "debit_note_issued_has_number" CHECK ("status" <> 'issued' OR "debit_note_number" IS NOT NULL),
    CONSTRAINT "debit_note_draft_has_no_number" CHECK ("status" <> 'draft' OR "debit_note_number" IS NULL),
    CONSTRAINT "debit_note_void_fields" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL)),
    CONSTRAINT "debit_note_number_format" CHECK ("debit_note_number" IS NULL OR "debit_note_number" ~ '^DN-[0-9]{6,}$'),
    CONSTRAINT "debit_note_reason_present" CHECK (length(btrim("reason")) BETWEEN 5 AND 500)
);

CREATE TABLE "debit_note_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "debit_note_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "supplier_invoice_line_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "unit_price" DECIMAL(14,4) NOT NULL,
    "gross_amount" DECIMAL(14,4) NOT NULL,
    "discount_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "discount_amount" DECIMAL(14,4) NOT NULL,
    "net_amount" DECIMAL(14,4) NOT NULL,
    "tax_rate_id" UUID,
    "tax_code" TEXT,
    "tax_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
    "tax_amount" DECIMAL(14,4) NOT NULL,
    "line_total" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "price_includes_tax" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "debit_note_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "debit_note_line_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "debit_note_line_price_nonnegative" CHECK ("unit_price" >= 0),
    CONSTRAINT "debit_note_line_no_positive" CHECK ("line_no" > 0)
);

CREATE TABLE "supplier_payment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "payment_number" TEXT,
    "supplier_id" UUID NOT NULL,
    "status" "SupplierPaymentStatus" NOT NULL DEFAULT 'draft',
    "paid_on" DATE,
    "amount" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "recorded_at" TIMESTAMP(3),
    "recorded_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "supplier_payment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "supplier_payment_record_fields" CHECK (("payment_number" IS NULL) = ("recorded_at" IS NULL) AND ("payment_number" IS NULL) = ("paid_on" IS NULL)),
    CONSTRAINT "supplier_payment_recorded_has_number" CHECK ("status" <> 'recorded' OR "payment_number" IS NOT NULL),
    CONSTRAINT "supplier_payment_draft_has_no_number" CHECK ("status" <> 'draft' OR "payment_number" IS NULL),
    CONSTRAINT "supplier_payment_void_fields" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL)),
    CONSTRAINT "supplier_payment_number_format" CHECK ("payment_number" IS NULL OR "payment_number" ~ '^PAY-[0-9]{6,}$')
);

CREATE TABLE "supplier_payment_allocation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "supplier_invoice_id" UUID NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "client_request_id" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "supplier_payment_allocation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_allocation_amount_positive" CHECK ("amount" > 0)
);

-- ---------------------------------------------------------------------------
-- Indexes
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "supplier_invoice_org_id_id_key" ON "supplier_invoice"("org_id", "id");
CREATE UNIQUE INDEX "supplier_invoice_org_id_bill_number_key" ON "supplier_invoice"("org_id", "bill_number");
CREATE UNIQUE INDEX "supplier_invoice_org_id_client_request_id_key" ON "supplier_invoice"("org_id", "client_request_id");
CREATE INDEX "supplier_invoice_org_id_supplier_id_idx" ON "supplier_invoice"("org_id", "supplier_id");
CREATE INDEX "supplier_invoice_org_id_purchase_order_id_idx" ON "supplier_invoice"("org_id", "purchase_order_id");
-- Rule 2: one live bill per supplier invoice number (case-insensitive, trimmed).
CREATE UNIQUE INDEX "supplier_invoice_supplier_reference_live_key"
  ON "supplier_invoice"("org_id", "supplier_id", lower(btrim("supplier_reference"))) WHERE "status" <> 'void';

CREATE UNIQUE INDEX "supplier_invoice_line_org_id_id_key" ON "supplier_invoice_line"("org_id", "id");
CREATE UNIQUE INDEX "supplier_invoice_line_supplier_invoice_id_line_no_key" ON "supplier_invoice_line"("supplier_invoice_id", "line_no");
CREATE INDEX "supplier_invoice_line_purchase_order_line_id_idx" ON "supplier_invoice_line"("purchase_order_line_id");

CREATE UNIQUE INDEX "debit_note_org_id_id_key" ON "debit_note"("org_id", "id");
CREATE UNIQUE INDEX "debit_note_org_id_debit_note_number_key" ON "debit_note"("org_id", "debit_note_number");
CREATE UNIQUE INDEX "debit_note_org_id_client_request_id_key" ON "debit_note"("org_id", "client_request_id");
CREATE INDEX "debit_note_org_id_supplier_invoice_id_idx" ON "debit_note"("org_id", "supplier_invoice_id");

CREATE UNIQUE INDEX "debit_note_line_org_id_id_key" ON "debit_note_line"("org_id", "id");
CREATE UNIQUE INDEX "debit_note_line_debit_note_id_line_no_key" ON "debit_note_line"("debit_note_id", "line_no");
CREATE INDEX "debit_note_line_supplier_invoice_line_id_idx" ON "debit_note_line"("supplier_invoice_line_id");

CREATE UNIQUE INDEX "supplier_payment_org_id_id_key" ON "supplier_payment"("org_id", "id");
CREATE UNIQUE INDEX "supplier_payment_org_id_payment_number_key" ON "supplier_payment"("org_id", "payment_number");
CREATE UNIQUE INDEX "supplier_payment_org_id_client_request_id_key" ON "supplier_payment"("org_id", "client_request_id");
CREATE INDEX "supplier_payment_org_id_supplier_id_idx" ON "supplier_payment"("org_id", "supplier_id");

CREATE UNIQUE INDEX "supplier_payment_allocation_org_id_id_key" ON "supplier_payment_allocation"("org_id", "id");
CREATE UNIQUE INDEX "supplier_payment_allocation_org_id_client_request_id_key" ON "supplier_payment_allocation"("org_id", "client_request_id");
CREATE INDEX "supplier_payment_allocation_payment_id_idx" ON "supplier_payment_allocation"("payment_id");
CREATE INDEX "supplier_payment_allocation_supplier_invoice_id_idx" ON "supplier_payment_allocation"("supplier_invoice_id");

-- ---------------------------------------------------------------------------
-- Foreign keys (composite (org_id, x): cross-tenant references are constraint violations)
-- ---------------------------------------------------------------------------
ALTER TABLE "supplier_invoice" ADD CONSTRAINT "supplier_invoice_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice" ADD CONSTRAINT "supplier_invoice_org_id_supplier_id_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice" ADD CONSTRAINT "supplier_invoice_org_id_purchase_order_id_fkey" FOREIGN KEY ("org_id", "purchase_order_id") REFERENCES "purchase_order"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice" ADD CONSTRAINT "supplier_invoice_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_org_id_supplier_invoice_id_fkey" FOREIGN KEY ("org_id", "supplier_invoice_id") REFERENCES "supplier_invoice"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_org_id_purchase_order_line_id_fkey" FOREIGN KEY ("org_id", "purchase_order_line_id") REFERENCES "purchase_order_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_org_id_item_id_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_org_id_tax_rate_id_fkey" FOREIGN KEY ("org_id", "tax_rate_id") REFERENCES "tax_rate"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "debit_note" ADD CONSTRAINT "debit_note_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "debit_note" ADD CONSTRAINT "debit_note_org_id_supplier_invoice_id_fkey" FOREIGN KEY ("org_id", "supplier_invoice_id") REFERENCES "supplier_invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "debit_note" ADD CONSTRAINT "debit_note_org_id_supplier_id_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "debit_note" ADD CONSTRAINT "debit_note_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "debit_note_line" ADD CONSTRAINT "debit_note_line_org_id_debit_note_id_fkey" FOREIGN KEY ("org_id", "debit_note_id") REFERENCES "debit_note"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "debit_note_line" ADD CONSTRAINT "debit_note_line_org_id_supplier_invoice_line_id_fkey" FOREIGN KEY ("org_id", "supplier_invoice_line_id") REFERENCES "supplier_invoice_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_org_id_supplier_id_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "supplier_payment_allocation" ADD CONSTRAINT "supplier_payment_allocation_org_id_payment_id_fkey" FOREIGN KEY ("org_id", "payment_id") REFERENCES "supplier_payment"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_allocation" ADD CONSTRAINT "supplier_payment_allocation_org_id_supplier_invoice_id_fkey" FOREIGN KEY ("org_id", "supplier_invoice_id") REFERENCES "supplier_invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Balances (rule 7). STABLE SQL so services, lists and the aging report share one definition.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION supplier_invoice_balance(p_id uuid) RETURNS numeric AS $$
  SELECT COALESCE((SELECT sum(line_total) FROM supplier_invoice_line WHERE supplier_invoice_id = p_id), 0)
       - COALESCE((SELECT sum(l.line_total) FROM debit_note_line l JOIN debit_note n ON n.id = l.debit_note_id
                    WHERE n.supplier_invoice_id = p_id AND n.status = 'issued'), 0)
       - COALESCE((SELECT sum(a.amount) FROM supplier_payment_allocation a JOIN supplier_payment p ON p.id = a.payment_id
                    WHERE a.supplier_invoice_id = p_id AND p.status = 'recorded'), 0)
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION supplier_payment_unallocated(p_id uuid) RETURNS numeric AS $$
  SELECT p.amount - COALESCE((SELECT sum(a.amount) FROM supplier_payment_allocation a WHERE a.payment_id = p.id), 0)
    FROM supplier_payment p WHERE p.id = p_id
$$ LANGUAGE sql STABLE;

-- ---------------------------------------------------------------------------
-- Rule 1 (+ 2): bill header lifecycle.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_supplier_invoice_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on supplier_invoice is not permitted -- void it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.supplier_id <> OLD.supplier_id
     OR NEW.purchase_order_id IS DISTINCT FROM OLD.purchase_order_id OR NEW.currency <> OLD.currency
     OR NEW.prices_include_tax <> OLD.prices_include_tax OR NEW.is_opening_balance <> OLD.is_opening_balance
     OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A bill''s organization, branch, supplier, purchase order, currency, tax mode and request id never change';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void bill cannot be changed';
  END IF;
  IF OLD.status = 'posted' THEN
    IF NEW.status <> 'void' THEN
      RAISE EXCEPTION 'A posted bill cannot be changed; void it with a reason instead';
    END IF;
    IF NEW.bill_number IS DISTINCT FROM OLD.bill_number OR NEW.invoice_date IS DISTINCT FROM OLD.invoice_date
       OR NEW.due_date IS DISTINCT FROM OLD.due_date OR NEW.posted_at IS DISTINCT FROM OLD.posted_at
       OR NEW.posted_by IS DISTINCT FROM OLD.posted_by OR NEW.notes IS DISTINCT FROM OLD.notes
       OR NEW.supplier_reference <> OLD.supplier_reference OR NEW.created_by IS DISTINCT FROM OLD.created_by THEN
      RAISE EXCEPTION 'Voiding a posted bill may only set its void fields';
    END IF;
    IF EXISTS (SELECT 1 FROM supplier_payment_allocation a JOIN supplier_payment p ON p.id = a.payment_id
                WHERE a.supplier_invoice_id = OLD.id AND p.status = 'recorded') THEN
      RAISE EXCEPTION 'This bill has payments allocated to it; void those payments before voiding the bill';
    END IF;
    IF EXISTS (SELECT 1 FROM debit_note WHERE supplier_invoice_id = OLD.id AND status <> 'void') THEN
      RAISE EXCEPTION 'This bill has debit notes; void them before voiding the bill';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_invoice_guard BEFORE UPDATE OR DELETE ON supplier_invoice FOR EACH ROW EXECUTE FUNCTION guard_supplier_invoice_change();

-- Shared check for single-tax lines (bill + debit note): the frozen arithmetic, and the tax itself.
CREATE OR REPLACE FUNCTION assert_single_tax_line(
  p_quantity numeric, p_unit_price numeric, p_discount_percent numeric, p_gross numeric, p_discount numeric,
  p_net numeric, p_tax_percent numeric, p_tax numeric, p_total numeric, p_currency char(3), p_inclusive boolean
) RETURNS void AS $$
DECLARE
  dec integer;
BEGIN
  SELECT decimals INTO dec FROM currency WHERE code = p_currency;
  dec := COALESCE(dec, 2);
  PERFORM assert_line_amounts_v2(p_quantity, p_unit_price, p_discount_percent, p_gross, p_discount, p_net, p_tax_percent, p_tax, p_total, dec, p_inclusive);
  IF NOT p_inclusive AND p_tax <> round(p_net * p_tax_percent / 100, dec) THEN
    RAISE EXCEPTION 'Line tax % is inconsistent: expected % on net %', p_tax, round(p_net * p_tax_percent / 100, dec), p_net;
  END IF;
  IF p_tax < 0 THEN
    RAISE EXCEPTION 'A line tax can''t be negative';
  END IF;
END;
$$ LANGUAGE plpgsql;

-- Rules 3 + 4: bill lines.
CREATE OR REPLACE FUNCTION guard_supplier_invoice_line_change() RETURNS trigger AS $$
DECLARE
  bill record;
  pol record;
  accepted numeric;
  billed numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE on supplier_invoice_line is not permitted -- replace the draft''s lines instead';
  END IF;
  SELECT status, currency, prices_include_tax, purchase_order_id, supplier_id, is_opening_balance INTO bill
    FROM supplier_invoice WHERE id = COALESCE(NEW.supplier_invoice_id, OLD.supplier_invoice_id);
  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF bill.status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of a % bill cannot be changed', bill.status;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.currency <> bill.currency THEN
    RAISE EXCEPTION 'Bill line currency % does not match the bill currency %', NEW.currency, bill.currency;
  END IF;
  IF NEW.price_includes_tax <> bill.prices_include_tax THEN
    RAISE EXCEPTION 'A bill line follows its bill''s tax mode';
  END IF;
  PERFORM assert_single_tax_line(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                                 NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, NEW.currency, NEW.price_includes_tax);

  IF NEW.purchase_order_line_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT l.po_id, l.item_id, l.currency INTO pol FROM purchase_order_line l WHERE l.id = NEW.purchase_order_line_id;
  IF bill.purchase_order_id IS NULL OR pol.po_id <> bill.purchase_order_id THEN
    RAISE EXCEPTION 'Bill line refers to a purchase order line of a different order';
  END IF;
  IF NEW.item_id IS DISTINCT FROM pol.item_id THEN
    RAISE EXCEPTION 'A bill line taken from a purchase order bills that line''s item';
  END IF;
  -- Serialise every biller of this order before summing.
  PERFORM pg_advisory_xact_lock(hashtext('bill_po:' || bill.purchase_order_id::text));
  SELECT COALESCE(sum(accepted_qty), 0) INTO accepted FROM goods_receipt_line WHERE po_line_id = NEW.purchase_order_line_id;
  SELECT COALESCE(sum(l.quantity), 0) INTO billed
    FROM supplier_invoice_line l JOIN supplier_invoice b ON b.id = l.supplier_invoice_id
   WHERE l.purchase_order_line_id = NEW.purchase_order_line_id AND b.status <> 'void';
  IF billed + NEW.quantity > accepted THEN
    RAISE EXCEPTION 'Billing % more would exceed the quantity accepted at goods receipt (% accepted, % already billed)', NEW.quantity, accepted, billed;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_invoice_line_guard BEFORE INSERT OR UPDATE OR DELETE ON supplier_invoice_line FOR EACH ROW EXECUTE FUNCTION guard_supplier_invoice_line_change();

-- Header consistency with the PO (checked on insert; the identity never changes afterwards).
CREATE OR REPLACE FUNCTION assert_supplier_invoice_header() RETURNS trigger AS $$
DECLARE
  po record;
BEGIN
  IF NEW.purchase_order_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT supplier_id, currency, branch_id INTO po FROM purchase_order WHERE id = NEW.purchase_order_id;
  IF po.supplier_id <> NEW.supplier_id OR po.currency <> NEW.currency OR po.branch_id <> NEW.branch_id THEN
    RAISE EXCEPTION 'A bill against a purchase order has that order''s supplier, currency and branch';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_invoice_header BEFORE INSERT ON supplier_invoice FOR EACH ROW EXECUTE FUNCTION assert_supplier_invoice_header();

-- ---------------------------------------------------------------------------
-- Rule 5: debit notes.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_debit_note_change() RETURNS trigger AS $$
DECLARE
  bill record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on debit_note is not permitted -- void it instead';
  END IF;
  IF TG_OP = 'INSERT' THEN
    SELECT status, supplier_id, branch_id, currency INTO bill FROM supplier_invoice WHERE id = NEW.supplier_invoice_id;
    IF bill.status <> 'posted' THEN
      RAISE EXCEPTION 'Only a posted bill can be debited';
    END IF;
    IF bill.supplier_id <> NEW.supplier_id OR bill.branch_id <> NEW.branch_id OR bill.currency <> NEW.currency THEN
      RAISE EXCEPTION 'A debit note has its bill''s supplier, branch and currency';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.supplier_id <> OLD.supplier_id
     OR NEW.supplier_invoice_id <> OLD.supplier_invoice_id OR NEW.currency <> OLD.currency OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A debit note''s organization, branch, supplier, bill, currency and request id never change';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void debit note cannot be changed';
  END IF;
  IF OLD.status = 'issued' THEN
    IF NEW.status <> 'void' OR NEW.debit_note_number IS DISTINCT FROM OLD.debit_note_number OR NEW.issue_date IS DISTINCT FROM OLD.issue_date
       OR NEW.reason <> OLD.reason OR NEW.supplier_reference IS DISTINCT FROM OLD.supplier_reference OR NEW.issued_at IS DISTINCT FROM OLD.issued_at THEN
      RAISE EXCEPTION 'An issued debit note cannot be changed; void it with a reason instead';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_debit_note_guard BEFORE INSERT OR UPDATE OR DELETE ON debit_note FOR EACH ROW EXECUTE FUNCTION guard_debit_note_change();

CREATE OR REPLACE FUNCTION guard_debit_note_line_change() RETURNS trigger AS $$
DECLARE
  dn record;
  bl record;
  debited numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE on debit_note_line is not permitted -- replace the draft''s lines instead';
  END IF;
  SELECT status, currency, supplier_invoice_id INTO dn FROM debit_note WHERE id = COALESCE(NEW.debit_note_id, OLD.debit_note_id);
  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF dn.status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of a % debit note cannot be changed', dn.status;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT * INTO bl FROM supplier_invoice_line WHERE id = NEW.supplier_invoice_line_id;
  IF bl.supplier_invoice_id <> dn.supplier_invoice_id THEN
    RAISE EXCEPTION 'A debit note line debits a line of its own bill';
  END IF;
  IF NEW.currency <> dn.currency OR NEW.price_includes_tax <> bl.price_includes_tax OR NEW.discount_percent <> bl.discount_percent
     OR NEW.tax_rate_id IS DISTINCT FROM bl.tax_rate_id OR NEW.tax_percent <> bl.tax_percent OR NEW.tax_code IS DISTINCT FROM bl.tax_code THEN
    RAISE EXCEPTION 'A debit note line carries its bill line''s currency, tax mode, discount and tax';
  END IF;
  IF NEW.unit_price > bl.unit_price THEN
    RAISE EXCEPTION 'A debit note can''t use a higher price than the bill line (% > %)', NEW.unit_price, bl.unit_price;
  END IF;
  PERFORM assert_single_tax_line(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                                 NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, NEW.currency, NEW.price_includes_tax);
  PERFORM pg_advisory_xact_lock(hashtext('debit_bill:' || dn.supplier_invoice_id::text));
  SELECT COALESCE(sum(l.line_total), 0) INTO debited
    FROM debit_note_line l JOIN debit_note n ON n.id = l.debit_note_id
   WHERE l.supplier_invoice_line_id = NEW.supplier_invoice_line_id AND n.status <> 'void';
  IF debited + NEW.line_total > bl.line_total THEN
    RAISE EXCEPTION 'Debiting % more would exceed bill line total % (% already debited)', NEW.line_total, bl.line_total, debited;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_debit_note_line_guard BEFORE INSERT OR UPDATE OR DELETE ON debit_note_line FOR EACH ROW EXECUTE FUNCTION guard_debit_note_line_change();

-- ---------------------------------------------------------------------------
-- Rule 6: supplier payments and allocations.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_supplier_payment_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on supplier_payment is not permitted -- void it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.supplier_id <> OLD.supplier_id
     OR NEW.currency <> OLD.currency OR NEW.client_request_id <> OLD.client_request_id THEN
    RAISE EXCEPTION 'A supplier payment''s organization, branch, supplier, currency and request id never change';
  END IF;
  IF OLD.status = 'void' THEN
    RAISE EXCEPTION 'A void supplier payment cannot be changed';
  END IF;
  IF OLD.status = 'recorded' THEN
    IF NEW.status <> 'void' OR NEW.payment_number IS DISTINCT FROM OLD.payment_number OR NEW.amount <> OLD.amount
       OR NEW.paid_on IS DISTINCT FROM OLD.paid_on OR NEW.method <> OLD.method OR NEW.reference IS DISTINCT FROM OLD.reference
       OR NEW.notes IS DISTINCT FROM OLD.notes OR NEW.recorded_at IS DISTINCT FROM OLD.recorded_at THEN
      RAISE EXCEPTION 'A recorded supplier payment can only be voided';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_payment_guard BEFORE UPDATE OR DELETE ON supplier_payment FOR EACH ROW EXECUTE FUNCTION guard_supplier_payment_change();

CREATE TRIGGER trg_supplier_payment_allocation_immutable BEFORE UPDATE OR DELETE ON supplier_payment_allocation FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE OR REPLACE FUNCTION assert_supplier_payment_allocation_valid() RETURNS trigger AS $$
DECLARE
  pay record;
  bill record;
  unallocated numeric;
  owed numeric;
BEGIN
  SELECT * INTO pay FROM supplier_payment WHERE id = NEW.payment_id AND org_id = NEW.org_id FOR UPDATE;
  SELECT * INTO bill FROM supplier_invoice WHERE id = NEW.supplier_invoice_id AND org_id = NEW.org_id FOR UPDATE;
  IF pay.status <> 'recorded' THEN
    RAISE EXCEPTION 'Only a recorded supplier payment can be allocated (this one is %)', pay.status;
  END IF;
  IF bill.status <> 'posted' THEN
    RAISE EXCEPTION 'Supplier payments can only be allocated to posted bills (this one is %)', bill.status;
  END IF;
  IF pay.supplier_id <> bill.supplier_id OR pay.branch_id <> bill.branch_id THEN
    RAISE EXCEPTION 'Supplier payment and bill belong to different suppliers or branches';
  END IF;
  IF pay.currency <> bill.currency THEN
    RAISE EXCEPTION 'Supplier payment currency % does not match bill currency % -- no implicit conversion', pay.currency, bill.currency;
  END IF;
  unallocated := supplier_payment_unallocated(pay.id);
  IF NEW.amount > unallocated THEN
    RAISE EXCEPTION 'Allocation exceeds the supplier payment''s unallocated amount (% left)', unallocated;
  END IF;
  owed := supplier_invoice_balance(bill.id);
  IF NEW.amount > owed THEN
    RAISE EXCEPTION 'Allocation exceeds what the bill still owes (% outstanding)', owed;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_supplier_payment_allocation_valid BEFORE INSERT ON supplier_payment_allocation FOR EACH ROW EXECUTE FUNCTION assert_supplier_payment_allocation_valid();

-- ---------------------------------------------------------------------------
-- Approvals: posting a bill and recording a supplier payment can be gated.
-- ---------------------------------------------------------------------------
ALTER TABLE "approval_policy" DROP CONSTRAINT "approval_policy_entity_type_known";
ALTER TABLE "approval_policy" ADD CONSTRAINT "approval_policy_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake', 'customer_refund', 'supplier_invoice', 'supplier_payment'));
ALTER TABLE "approval_request" DROP CONSTRAINT "approval_request_entity_type_known";
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake', 'customer_refund', 'supplier_invoice', 'supplier_payment'));

-- ---------------------------------------------------------------------------
-- Runtime grants (guarded; column-scoped UPDATE incl. updated_at; DELETE only on draft lines).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON supplier_invoice TO mops_runtime;
    GRANT UPDATE (status, bill_number, supplier_reference, invoice_date, due_date, notes, posted_at, posted_by, voided_at, voided_by, void_reason, updated_at) ON supplier_invoice TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON supplier_invoice_line TO mops_runtime;
    GRANT SELECT, INSERT ON debit_note TO mops_runtime;
    GRANT UPDATE (status, debit_note_number, issue_date, reason, supplier_reference, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON debit_note TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON debit_note_line TO mops_runtime;
    GRANT SELECT, INSERT ON supplier_payment TO mops_runtime;
    GRANT UPDATE (status, payment_number, paid_on, amount, method, reference, notes, recorded_at, recorded_by, voided_at, voided_by, void_reason, updated_at) ON supplier_payment TO mops_runtime;
    GRANT SELECT, INSERT ON supplier_payment_allocation TO mops_runtime;
  END IF;
END
$$;
