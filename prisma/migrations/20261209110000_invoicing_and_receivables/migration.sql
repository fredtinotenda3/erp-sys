-- Invoicing and Accounts Receivable (core, industry-agnostic).
--
-- Tables: invoice, invoice_line, customer_payment, payment_allocation.
-- Design rules are restated in prisma/schema.prisma above the Invoice model
-- and in src/server/modules/receivables/*. This migration enforces the ones a
-- database can enforce, so a service bug cannot produce a wrong ledger:
--
--   1. An issued or void invoice never changes (except issued -> void), and
--      neither do its lines. Nothing is ever deleted.
--   2. line_total = round(quantity x unit_price, currency decimals), and the
--      line's currency is the invoice's currency.
--   3. Invoiced quantity per sales-order line (draft + issued invoices) never
--      exceeds the quantity dispatched on that line.
--   4. A payment changes only recorded -> void, and is never deleted.
--   5. Allocations are append-only, same customer/branch/currency on both
--      sides, issued invoices and recorded payments only, and never
--      over-allocate the payment or the invoice.
--   6. An invoice with live (non-void-payment) allocations cannot be voided.
--
-- Concurrency: the checks in 3 and 5 lock the parent rows (sales_order,
-- customer_payment, invoice) FOR UPDATE before summing, so two concurrent
-- writers are serialised by the database itself, not only by the service's
-- advisory locks.

-- ---------------------------------------------------------------------------
-- Enums
-- ---------------------------------------------------------------------------
CREATE TYPE "InvoiceStatus" AS ENUM ('draft', 'issued', 'void');
CREATE TYPE "CustomerPaymentStatus" AS ENUM ('recorded', 'void');
CREATE TYPE "PaymentMethod" AS ENUM ('cash', 'bank_transfer', 'mobile_money', 'card', 'cheque', 'other');

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
CREATE TABLE "invoice" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "invoice_number" TEXT,
    "customer_id" UUID NOT NULL,
    "sales_order_id" UUID NOT NULL,
    "status" "InvoiceStatus" NOT NULL DEFAULT 'draft',
    "currency" CHAR(3) NOT NULL,
    "issue_date" DATE,
    "due_date" DATE,
    "customer_reference" TEXT,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "issued_at" TIMESTAMP(3),
    "issued_by" UUID,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "invoice_pkey" PRIMARY KEY ("id"),
    -- A number, issue date, due date and issued_at exist exactly when the
    -- invoice has been issued (an issued invoice that was later voided keeps
    -- them; a voided draft never had them).
    CONSTRAINT "invoice_issue_fields_consistency" CHECK (
      ("invoice_number" IS NULL) = ("issued_at" IS NULL)
      AND ("invoice_number" IS NULL) = ("issue_date" IS NULL)
      AND ("invoice_number" IS NULL) = ("due_date" IS NULL)
    ),
    CONSTRAINT "invoice_issued_has_number" CHECK ("status" <> 'issued' OR "invoice_number" IS NOT NULL),
    CONSTRAINT "invoice_draft_has_no_number" CHECK ("status" <> 'draft' OR "invoice_number" IS NULL),
    CONSTRAINT "invoice_due_not_before_issue" CHECK ("due_date" IS NULL OR "due_date" >= "issue_date"),
    CONSTRAINT "invoice_void_fields_consistency" CHECK (
      ("status" = 'void') = ("voided_at" IS NOT NULL)
      AND ("status" = 'void') = ("void_reason" IS NOT NULL)
    ),
    CONSTRAINT "invoice_number_format" CHECK ("invoice_number" IS NULL OR "invoice_number" ~ '^INV-[0-9]{6,}$')
);

CREATE TABLE "invoice_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "sales_order_line_id" UUID NOT NULL,
    "item_id" UUID NOT NULL,
    "description" TEXT NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "uom" TEXT NOT NULL,
    "unit_price" DECIMAL(14,4) NOT NULL,
    "line_total" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,

    CONSTRAINT "invoice_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_line_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "invoice_line_price_nonnegative" CHECK ("unit_price" >= 0),
    CONSTRAINT "invoice_line_line_no_positive" CHECK ("line_no" > 0)
);

CREATE TABLE "customer_payment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "payment_number" TEXT NOT NULL,
    "customer_id" UUID NOT NULL,
    "status" "CustomerPaymentStatus" NOT NULL DEFAULT 'recorded',
    "received_on" DATE NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "method" "PaymentMethod" NOT NULL,
    "reference" TEXT,
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,

    CONSTRAINT "customer_payment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "customer_payment_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "customer_payment_void_fields_consistency" CHECK (
      ("status" = 'void') = ("voided_at" IS NOT NULL)
      AND ("status" = 'void') = ("void_reason" IS NOT NULL)
    ),
    CONSTRAINT "customer_payment_number_format" CHECK ("payment_number" ~ '^RCPT-[0-9]{6,}$')
);

CREATE TABLE "payment_allocation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "payment_id" UUID NOT NULL,
    "invoice_id" UUID NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "client_request_id" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "payment_allocation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "payment_allocation_amount_positive" CHECK ("amount" > 0)
);

-- ---------------------------------------------------------------------------
-- Indexes (Prisma naming, so `prisma migrate diff` sees no drift)
-- ---------------------------------------------------------------------------
CREATE UNIQUE INDEX "invoice_org_id_invoice_number_key" ON "invoice"("org_id", "invoice_number");
CREATE UNIQUE INDEX "invoice_org_id_id_key" ON "invoice"("org_id", "id");
CREATE UNIQUE INDEX "invoice_org_id_client_request_id_key" ON "invoice"("org_id", "client_request_id");
CREATE INDEX "invoice_org_id_customer_id_idx" ON "invoice"("org_id", "customer_id");
CREATE INDEX "invoice_org_id_sales_order_id_idx" ON "invoice"("org_id", "sales_order_id");

CREATE UNIQUE INDEX "invoice_line_org_id_id_key" ON "invoice_line"("org_id", "id");
CREATE UNIQUE INDEX "invoice_line_invoice_id_line_no_key" ON "invoice_line"("invoice_id", "line_no");
CREATE INDEX "invoice_line_sales_order_line_id_idx" ON "invoice_line"("sales_order_line_id");

CREATE UNIQUE INDEX "customer_payment_org_id_payment_number_key" ON "customer_payment"("org_id", "payment_number");
CREATE UNIQUE INDEX "customer_payment_org_id_id_key" ON "customer_payment"("org_id", "id");
CREATE UNIQUE INDEX "customer_payment_org_id_client_request_id_key" ON "customer_payment"("org_id", "client_request_id");
CREATE INDEX "customer_payment_org_id_customer_id_idx" ON "customer_payment"("org_id", "customer_id");

CREATE UNIQUE INDEX "payment_allocation_org_id_id_key" ON "payment_allocation"("org_id", "id");
CREATE UNIQUE INDEX "payment_allocation_org_id_client_request_id_key" ON "payment_allocation"("org_id", "client_request_id");
CREATE INDEX "payment_allocation_payment_id_idx" ON "payment_allocation"("payment_id");
CREATE INDEX "payment_allocation_invoice_id_idx" ON "payment_allocation"("invoice_id");

-- ---------------------------------------------------------------------------
-- Foreign keys -- composite (org_id, x) so a cross-tenant reference is a
-- constraint violation, same convention as every relationship in this schema.
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_org_id_customer_id_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_org_id_sales_order_id_fkey" FOREIGN KEY ("org_id", "sales_order_id") REFERENCES "sales_order"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_org_id_invoice_id_fkey" FOREIGN KEY ("org_id", "invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_org_id_sales_order_line_id_fkey" FOREIGN KEY ("org_id", "sales_order_line_id") REFERENCES "sales_order_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_org_id_item_id_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "customer_payment" ADD CONSTRAINT "customer_payment_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_payment" ADD CONSTRAINT "customer_payment_org_id_customer_id_fkey" FOREIGN KEY ("org_id", "customer_id") REFERENCES "customer"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_org_id_payment_id_fkey" FOREIGN KEY ("org_id", "payment_id") REFERENCES "customer_payment"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payment_allocation" ADD CONSTRAINT "payment_allocation_org_id_invoice_id_fkey" FOREIGN KEY ("org_id", "invoice_id") REFERENCES "invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Currency columns reference the global currency table (as every other money column does).
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_payment" ADD CONSTRAINT "customer_payment_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Rule 1 + 6: invoice header lifecycle. Never deleted. Draft is editable;
-- issued may only become void (and only if no live allocation exists); void
-- is final. Identity columns never change.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_invoice_change() RETURNS trigger AS $$
DECLARE
  live_allocations integer;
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
    -- Only the void stamp (and updated_at) may differ.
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
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_invoice_guard
  BEFORE UPDATE OR DELETE ON invoice
  FOR EACH ROW EXECUTE FUNCTION guard_invoice_change();

-- ---------------------------------------------------------------------------
-- Rules 1, 2, 3: invoice lines. Lines are inserted or removed only while the
-- invoice is a draft, and never updated. On insert, the line's currency and
-- frozen total are checked, and the per-sales-order-line billing bound is
-- re-checked with the sales order row locked.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION guard_invoice_line_change() RETURNS trigger AS $$
DECLARE
  inv record;
  dec integer;
  so_line record;
  dispatched numeric;
  invoiced numeric;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE on invoice_line is not permitted -- replace the draft''s lines instead';
  END IF;

  SELECT status, currency, sales_order_id INTO inv FROM invoice WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id);
  -- A line deleted by the invoice's own cascade has no parent left to check.
  IF NOT FOUND THEN
    RETURN COALESCE(NEW, OLD);
  END IF;
  IF inv.status <> 'draft' THEN
    RAISE EXCEPTION 'Lines of an % invoice cannot be changed', inv.status;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;

  IF NEW.currency <> inv.currency THEN
    RAISE EXCEPTION 'Invoice line currency % does not match the invoice currency %', NEW.currency, inv.currency;
  END IF;
  SELECT decimals INTO dec FROM currency WHERE code = NEW.currency;
  IF NEW.line_total <> round(NEW.quantity * NEW.unit_price, COALESCE(dec, 2)) THEN
    RAISE EXCEPTION 'Invoice line total % is not quantity x unit price rounded to % decimals', NEW.line_total, COALESCE(dec, 2);
  END IF;

  SELECT l.sales_order_id, l.quantity INTO so_line FROM sales_order_line l WHERE l.id = NEW.sales_order_line_id;
  IF so_line.sales_order_id <> inv.sales_order_id THEN
    RAISE EXCEPTION 'Invoice line refers to a sales order line of a different order';
  END IF;
  -- Serialise every invoicer of this order before summing.
  PERFORM 1 FROM sales_order WHERE id = inv.sales_order_id FOR UPDATE;
  SELECT COALESCE(sum(quantity), 0) INTO dispatched FROM dispatch_line WHERE sales_order_line_id = NEW.sales_order_line_id;
  SELECT COALESCE(sum(il.quantity), 0) INTO invoiced
    FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id
   WHERE il.sales_order_line_id = NEW.sales_order_line_id AND i.status <> 'void';
  IF invoiced + NEW.quantity > dispatched THEN
    RAISE EXCEPTION 'Invoicing % more would exceed the dispatched quantity (% dispatched, % already invoiced)', NEW.quantity, dispatched, invoiced;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_invoice_line_guard
  BEFORE INSERT OR UPDATE OR DELETE ON invoice_line
  FOR EACH ROW EXECUTE FUNCTION guard_invoice_line_change();

-- ---------------------------------------------------------------------------
-- Rule 4: payments change only recorded -> void, never deleted, and only the
-- void stamp may be written.
-- ---------------------------------------------------------------------------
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
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_customer_payment_guard
  BEFORE UPDATE OR DELETE ON customer_payment
  FOR EACH ROW EXECUTE FUNCTION guard_customer_payment_change();

-- ---------------------------------------------------------------------------
-- Rule 5: allocations. Append-only, and validated against both sides with
-- both parent rows locked.
-- ---------------------------------------------------------------------------
CREATE TRIGGER trg_payment_allocation_immutable
  BEFORE UPDATE OR DELETE ON payment_allocation
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE OR REPLACE FUNCTION assert_payment_allocation_valid() RETURNS trigger AS $$
DECLARE
  pay record;
  inv record;
  allocated_from_payment numeric;
  invoice_total numeric;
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
  SELECT COALESCE(sum(a.amount), 0) INTO paid_on_invoice
    FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
   WHERE a.invoice_id = NEW.invoice_id AND p.status = 'recorded';
  IF paid_on_invoice + NEW.amount > invoice_total THEN
    RAISE EXCEPTION 'Allocation exceeds the invoice''s outstanding amount (% of % already paid)', paid_on_invoice, invoice_total;
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_payment_allocation_valid
  BEFORE INSERT ON payment_allocation
  FOR EACH ROW EXECUTE FUNCTION assert_payment_allocation_valid();

-- ---------------------------------------------------------------------------
-- Runtime grants -- guarded exactly like every prior migration. Column-scoped
-- UPDATE, and it INCLUDES updated_at on invoice (Prisma's @updatedAt writes it
-- on every update -- see 20261209090000_fix_runtime_update_grants for the bug
-- that omitting it caused elsewhere). No DELETE on any of these except
-- invoice_line (draft line replacement, trigger-guarded).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON invoice TO mops_runtime;
    GRANT UPDATE (status, issue_date, due_date, invoice_number, customer_reference, notes, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON invoice TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON invoice_line TO mops_runtime;
    GRANT SELECT, INSERT ON customer_payment TO mops_runtime;
    GRANT UPDATE (status, voided_at, voided_by, void_reason) ON customer_payment TO mops_runtime;
    GRANT SELECT, INSERT ON payment_allocation TO mops_runtime;
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Reconciliation checks (periodic job / tests; expected result: zero rows).
--
-- Invoiced never exceeds dispatched, per sales-order line:
--   SELECT l.id FROM sales_order_line l
--    WHERE (SELECT COALESCE(sum(il.quantity),0) FROM invoice_line il JOIN invoice i ON i.id = il.invoice_id
--            WHERE il.sales_order_line_id = l.id AND i.status <> 'void')
--        > (SELECT COALESCE(sum(d.quantity),0) FROM dispatch_line d WHERE d.sales_order_line_id = l.id);
--
-- No invoice is over-paid, no payment over-allocated (live payments only):
--   SELECT i.id FROM invoice i
--    WHERE (SELECT COALESCE(sum(a.amount),0) FROM payment_allocation a JOIN customer_payment p ON p.id = a.payment_id
--            WHERE a.invoice_id = i.id AND p.status = 'recorded')
--        > (SELECT COALESCE(sum(line_total),0) FROM invoice_line WHERE invoice_id = i.id);
-- ---------------------------------------------------------------------------
