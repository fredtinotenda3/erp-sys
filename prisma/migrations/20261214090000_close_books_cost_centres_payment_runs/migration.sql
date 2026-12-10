-- Closing Priority 1 (core, industry-agnostic): period locking and year-end close, cost centres, payment runs.
--
--  - ledger_lock: append-only history of "the books are closed through <date>". The latest row is the lock.
--    No journal entry (automatic or manual) may be dated on or before it -- enforced here, so every document
--    that would post into a closed period is refused in its own transaction. Moving the lock back is an
--    explicit, attributed row with a reason.
--  - fiscal_year_close: one closing entry per year and currency (journal source 'year_end'): income and
--    expense balances for the calendar year move to Retained earnings, dated 31 December. Reopening posts its
--    reversal (source event 'reopen') and needs the lock moved back first.
--  - cost_centre: an organization's departments / cost centres (code, name, optional branch). Optional on
--    journal lines, bill lines, bank entries and manual journals; budgets can be scoped to one. Ledger reports
--    filter by it. One dimension only.
--  - supplier_payment_run (RUN-00001): choose open bills of one currency, approve, execute. Execution writes
--    ordinary supplier payments (one per supplier, allocated to its bills) through the existing service, so
--    approvals, ledger posting and bank accounts all apply; each line records the payment it produced.

-- ---------------------------------------------------------------------------
-- Period lock and year-end close
-- ---------------------------------------------------------------------------
CREATE TABLE "ledger_lock" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "closed_through" DATE,
    "reason" TEXT NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT clock_timestamp(),
    CONSTRAINT "ledger_lock_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ledger_lock_reason" CHECK (length(btrim("reason")) BETWEEN 3 AND 500)
);
CREATE INDEX "ledger_lock_org_idx" ON "ledger_lock"("org_id", "created_at" DESC);
ALTER TABLE "ledger_lock" ADD CONSTRAINT "ledger_lock_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER ledger_lock_append_only BEFORE UPDATE OR DELETE ON "ledger_lock" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

CREATE OR REPLACE FUNCTION ledger_closed_through(p_org uuid) RETURNS date AS $$
  SELECT closed_through FROM ledger_lock WHERE org_id = p_org ORDER BY created_at DESC, id DESC LIMIT 1
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION assert_period_open() RETURNS trigger AS $$
DECLARE
  locked date;
BEGIN
  locked := ledger_closed_through(NEW.org_id);
  IF locked IS NOT NULL AND NEW.entry_date <= locked THEN
    RAISE EXCEPTION 'The books are closed through % -- this would post on %', to_char(locked, 'YYYY-MM-DD'), to_char(NEW.entry_date, 'YYYY-MM-DD')
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER journal_entry_period_open BEFORE INSERT ON "journal_entry" FOR EACH ROW EXECUTE FUNCTION assert_period_open();

ALTER TABLE "journal_entry" DROP CONSTRAINT "journal_entry_source_known";
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_source_known" CHECK ("source_type" IN (
  'manual', 'invoice', 'credit_note', 'customer_payment', 'customer_refund', 'supplier_invoice', 'debit_note', 'supplier_payment',
  'bank_entry', 'fixed_asset', 'depreciation', 'year_end'));

CREATE TABLE "fiscal_year_close" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "fiscal_year" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'closed',
    "net_income" DECIMAL(14,4) NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "reopened_by" UUID,
    "reopened_at" TIMESTAMP(3),
    "reopen_reason" TEXT,
    CONSTRAINT "fiscal_year_close_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fiscal_year_close_status" CHECK ("status" IN ('closed', 'reopened')),
    CONSTRAINT "fiscal_year_close_reopen_fields" CHECK (("status" = 'reopened') = ("reopened_at" IS NOT NULL) AND ("status" = 'reopened') = ("reopen_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "fiscal_year_close_org_id_id_key" ON "fiscal_year_close"("org_id", "id");
CREATE UNIQUE INDEX "fiscal_year_close_one_closed_key" ON "fiscal_year_close"("org_id", "fiscal_year", "currency") WHERE "status" = 'closed';
ALTER TABLE "fiscal_year_close" ADD CONSTRAINT "fiscal_year_close_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fiscal_year_close" ADD CONSTRAINT "fiscal_year_close_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_fiscal_year_close() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on fiscal_year_close is not permitted'; END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.fiscal_year <> OLD.fiscal_year OR NEW.currency <> OLD.currency OR NEW.net_income <> OLD.net_income
     OR NOT (OLD.status = 'closed' AND NEW.status = 'reopened') THEN
    RAISE EXCEPTION 'A year-end close can only be reopened, once';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER fiscal_year_close_guard BEFORE UPDATE OR DELETE ON "fiscal_year_close" FOR EACH ROW EXECUTE FUNCTION guard_fiscal_year_close();

-- ---------------------------------------------------------------------------
-- Cost centres
-- ---------------------------------------------------------------------------
CREATE TABLE "cost_centre" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "branch_id" UUID,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "cost_centre_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cost_centre_code_format" CHECK ("code" ~ '^[A-Za-z0-9][A-Za-z0-9.\-]{0,19}$'),
    CONSTRAINT "cost_centre_name_present" CHECK (length(btrim("name")) BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX "cost_centre_org_id_id_key" ON "cost_centre"("org_id", "id");
CREATE UNIQUE INDEX "cost_centre_org_id_code_key" ON "cost_centre"("org_id", lower("code"));
ALTER TABLE "cost_centre" ADD CONSTRAINT "cost_centre_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cost_centre" ADD CONSTRAINT "cost_centre_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER cost_centre_no_delete BEFORE DELETE ON "cost_centre" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

ALTER TABLE "journal_line" ADD COLUMN "cost_centre_id" UUID;
ALTER TABLE "journal_line" ADD CONSTRAINT "journal_line_cost_centre_fkey" FOREIGN KEY ("org_id", "cost_centre_id") REFERENCES "cost_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE INDEX "journal_line_cost_centre_idx" ON "journal_line"("cost_centre_id") WHERE "cost_centre_id" IS NOT NULL;
ALTER TABLE "supplier_invoice_line" ADD COLUMN "cost_centre_id" UUID;
ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_cost_centre_fkey" FOREIGN KEY ("org_id", "cost_centre_id") REFERENCES "cost_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_entry" ADD COLUMN "cost_centre_id" UUID;
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_cost_centre_fkey" FOREIGN KEY ("org_id", "cost_centre_id") REFERENCES "cost_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "budget" ADD COLUMN "cost_centre_id" UUID;
ALTER TABLE "budget" ADD CONSTRAINT "budget_cost_centre_fkey" FOREIGN KEY ("org_id", "cost_centre_id") REFERENCES "cost_centre"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
DROP INDEX "budget_one_approved_key";
CREATE UNIQUE INDEX "budget_one_approved_key" ON "budget"("org_id", "fiscal_year", "currency",
  COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid), COALESCE("cost_centre_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "status" = 'approved';
CREATE OR REPLACE FUNCTION guard_budget_cost_centre() RETURNS trigger AS $$
BEGIN
  IF NEW.cost_centre_id IS DISTINCT FROM OLD.cost_centre_id THEN RAISE EXCEPTION 'A budget''s cost centre is fixed'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER budget_cost_centre_fixed BEFORE UPDATE ON "budget" FOR EACH ROW EXECUTE FUNCTION guard_budget_cost_centre();

-- ---------------------------------------------------------------------------
-- Payment runs
-- ---------------------------------------------------------------------------
CREATE TABLE "supplier_payment_run" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "run_number" TEXT NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "bank_account_id" UUID,
    "method" TEXT NOT NULL,
    "pay_date" DATE NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "notes" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "approved_by" UUID,
    "approved_at" TIMESTAMP(3),
    "executed_at" TIMESTAMP(3),
    "cancelled_reason" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "supplier_payment_run_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_run_number_format" CHECK ("run_number" ~ '^RUN-[0-9]{5,}$'),
    CONSTRAINT "supplier_payment_run_status" CHECK ("status" IN ('draft', 'approved', 'executed', 'cancelled')),
    CONSTRAINT "supplier_payment_run_approval" CHECK (("status" IN ('approved', 'executed')) <= ("approved_at" IS NOT NULL)),
    CONSTRAINT "supplier_payment_run_cancel" CHECK (("status" = 'cancelled') = ("cancelled_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "supplier_payment_run_org_id_id_key" ON "supplier_payment_run"("org_id", "id");
CREATE UNIQUE INDEX "supplier_payment_run_org_id_run_number_key" ON "supplier_payment_run"("org_id", "run_number");
CREATE UNIQUE INDEX "supplier_payment_run_org_id_client_request_id_key" ON "supplier_payment_run"("org_id", "client_request_id");
ALTER TABLE "supplier_payment_run" ADD CONSTRAINT "supplier_payment_run_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run" ADD CONSTRAINT "supplier_payment_run_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run" ADD CONSTRAINT "supplier_payment_run_bank_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run" ADD CONSTRAINT "supplier_payment_run_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_payment_run() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'DELETE on supplier_payment_run is not permitted -- cancel it'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A payment run starts as a draft'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status = 'draft' AND NEW.status IN ('approved', 'cancelled')) OR (OLD.status = 'approved' AND NEW.status IN ('executed', 'cancelled', 'draft'))) THEN
    RAISE EXCEPTION 'A payment run can''t go from % to %', OLD.status, NEW.status;
  END IF;
  IF NEW.status = 'approved' AND OLD.status = 'draft' AND NEW.approved_by IS NOT DISTINCT FROM NEW.created_by THEN
    RAISE EXCEPTION 'The person who prepared a payment run can''t approve it';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER supplier_payment_run_guard BEFORE INSERT OR UPDATE OR DELETE ON "supplier_payment_run" FOR EACH ROW EXECUTE FUNCTION guard_payment_run();

CREATE TABLE "supplier_payment_run_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "run_id" UUID NOT NULL,
    "supplier_invoice_id" UUID NOT NULL,
    "supplier_id" UUID NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "supplier_payment_id" UUID,
    "outcome" TEXT,
    CONSTRAINT "supplier_payment_run_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "supplier_payment_run_line_amount" CHECK ("amount" > 0)
);
CREATE UNIQUE INDEX "supplier_payment_run_line_bill_key" ON "supplier_payment_run_line"("run_id", "supplier_invoice_id");
ALTER TABLE "supplier_payment_run_line" ADD CONSTRAINT "supplier_payment_run_line_run_fkey" FOREIGN KEY ("org_id", "run_id") REFERENCES "supplier_payment_run"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run_line" ADD CONSTRAINT "supplier_payment_run_line_bill_fkey" FOREIGN KEY ("org_id", "supplier_invoice_id") REFERENCES "supplier_invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run_line" ADD CONSTRAINT "supplier_payment_run_line_supplier_fkey" FOREIGN KEY ("org_id", "supplier_id") REFERENCES "supplier"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment_run_line" ADD CONSTRAINT "supplier_payment_run_line_payment_fkey" FOREIGN KEY ("org_id", "supplier_payment_id") REFERENCES "supplier_payment"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE OR REPLACE FUNCTION guard_payment_run_line() RETURNS trigger AS $$
DECLARE
  s text;
BEGIN
  SELECT status INTO s FROM supplier_payment_run WHERE id = COALESCE(NEW.run_id, OLD.run_id);
  IF TG_OP = 'UPDATE' THEN
    IF NEW.run_id <> OLD.run_id OR NEW.supplier_invoice_id <> OLD.supplier_invoice_id OR NEW.amount <> OLD.amount OR NEW.supplier_id <> OLD.supplier_id THEN
      RAISE EXCEPTION 'A payment-run line''s bill and amount are fixed';
    END IF;
    IF OLD.supplier_payment_id IS NOT NULL AND NEW.supplier_payment_id IS DISTINCT FROM OLD.supplier_payment_id THEN
      RAISE EXCEPTION 'A payment-run line keeps the payment it produced';
    END IF;
    RETURN NEW;
  END IF;
  IF s IS DISTINCT FROM 'draft' THEN RAISE EXCEPTION 'Lines change only while the payment run is a draft'; END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER supplier_payment_run_line_guard BEFORE INSERT OR UPDATE OR DELETE ON "supplier_payment_run_line" FOR EACH ROW EXECUTE FUNCTION guard_payment_run_line();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON ledger_lock TO mops_runtime;
    GRANT SELECT, INSERT ON fiscal_year_close TO mops_runtime;
    GRANT UPDATE (status, reopened_by, reopened_at, reopen_reason) ON fiscal_year_close TO mops_runtime;
    GRANT SELECT, INSERT ON cost_centre TO mops_runtime;
    GRANT UPDATE (code, name, branch_id, is_active, updated_at) ON cost_centre TO mops_runtime;
    GRANT UPDATE (cost_centre_id) ON supplier_invoice_line TO mops_runtime;
    GRANT SELECT, INSERT ON supplier_payment_run TO mops_runtime;
    GRANT UPDATE (status, notes, bank_account_id, method, pay_date, approved_by, approved_at, executed_at, cancelled_reason, updated_at) ON supplier_payment_run TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON supplier_payment_run_line TO mops_runtime;
    GRANT UPDATE (supplier_payment_id, outcome) ON supplier_payment_run_line TO mops_runtime;
  END IF;
END $$;
