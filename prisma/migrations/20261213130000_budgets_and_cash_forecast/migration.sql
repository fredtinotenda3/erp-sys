-- Budgets (P&L, by account and month) and planned cash items for the cash-flow forecast.
--
--  - budget: one per name; a calendar fiscal year, ONE currency, optionally one branch. draft -> approved
--    (locked) -> superseded when a newer version of the same year/currency/branch is approved. A new
--    version starts as a copy. Lines: income or expense account x month (1-12) x amount, positive = the
--    expected income or expense. Lines change only while the budget is a draft.
--    Actual-versus-budget compares with posted ledger activity in the same currency (and branch).
--  - cash_forecast_item: money expected in or out that no document carries yet (payroll, rent, a loan
--    repayment, a tax payment): amount, currency, first date, recurrence none / weekly / monthly, optional
--    end date. A plan, so editable; deactivated rather than deleted.

CREATE TABLE "budget" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "fiscal_year" INTEGER NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "branch_id" UUID,
    "version" INTEGER NOT NULL DEFAULT 1,
    "copied_from_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "notes" TEXT,
    "approved_by" UUID,
    "approved_at" TIMESTAMP(3),
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "budget_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "budget_year" CHECK ("fiscal_year" BETWEEN 2000 AND 2200),
    CONSTRAINT "budget_status_known" CHECK ("status" IN ('draft', 'approved', 'superseded')),
    CONSTRAINT "budget_approval_fields" CHECK (("status" = 'draft') = ("approved_at" IS NULL)),
    CONSTRAINT "budget_name_present" CHECK (length(btrim("name")) BETWEEN 1 AND 120)
);
CREATE UNIQUE INDEX "budget_org_id_id_key" ON "budget"("org_id", "id");
CREATE UNIQUE INDEX "budget_org_id_client_request_id_key" ON "budget"("org_id", "client_request_id");
-- At most one approved budget per year / currency / branch (NULL branch = organization-wide).
CREATE UNIQUE INDEX "budget_one_approved_key" ON "budget"("org_id", "fiscal_year", "currency", COALESCE("branch_id", '00000000-0000-0000-0000-000000000000'::uuid)) WHERE "status" = 'approved';
ALTER TABLE "budget" ADD CONSTRAINT "budget_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "budget" ADD CONSTRAINT "budget_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "budget" ADD CONSTRAINT "budget_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "budget" ADD CONSTRAINT "budget_copied_from_fkey" FOREIGN KEY ("org_id", "copied_from_id") REFERENCES "budget"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_budget_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.status <> 'draft' THEN RAISE EXCEPTION 'Only a draft budget can be deleted'; END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'draft' THEN RAISE EXCEPTION 'A budget starts as a draft'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.fiscal_year <> OLD.fiscal_year OR NEW.currency <> OLD.currency OR NEW.branch_id IS DISTINCT FROM OLD.branch_id OR NEW.version <> OLD.version THEN
    RAISE EXCEPTION 'A budget''s year, currency, branch and version are fixed';
  END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status = 'draft' AND NEW.status = 'approved') OR (OLD.status = 'approved' AND NEW.status = 'superseded')) THEN
    RAISE EXCEPTION 'A budget can''t go from % to %', OLD.status, NEW.status;
  END IF;
  IF OLD.status <> 'draft' AND (NEW.name <> OLD.name OR NEW.notes IS DISTINCT FROM OLD.notes) THEN
    RAISE EXCEPTION 'An approved budget is locked: copy it to a new version';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER budget_guard BEFORE INSERT OR UPDATE OR DELETE ON "budget"
  FOR EACH ROW EXECUTE FUNCTION guard_budget_change();

CREATE TABLE "budget_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "budget_id" UUID NOT NULL,
    "account_id" UUID NOT NULL,
    "month" SMALLINT NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    CONSTRAINT "budget_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "budget_line_month" CHECK ("month" BETWEEN 1 AND 12),
    CONSTRAINT "budget_line_amount" CHECK ("amount" >= 0)
);
CREATE UNIQUE INDEX "budget_line_budget_account_month_key" ON "budget_line"("budget_id", "account_id", "month");
ALTER TABLE "budget_line" ADD CONSTRAINT "budget_line_budget_fkey" FOREIGN KEY ("org_id", "budget_id") REFERENCES "budget"("org_id", "id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "budget_line" ADD CONSTRAINT "budget_line_account_fkey" FOREIGN KEY ("org_id", "account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_budget_line_change() RETURNS trigger AS $$
DECLARE
  s text;
  t text;
BEGIN
  SELECT status INTO s FROM budget WHERE id = COALESCE(NEW.budget_id, OLD.budget_id);
  -- A cascaded delete of a draft budget arrives with the parent already gone.
  IF s IS NOT NULL AND s <> 'draft' THEN
    RAISE EXCEPTION 'An approved budget is locked: copy it to a new version';
  END IF;
  IF TG_OP <> 'DELETE' THEN
    SELECT type::text INTO t FROM ledger_account WHERE id = NEW.account_id;
    IF t NOT IN ('income', 'expense') THEN
      RAISE EXCEPTION 'Budgets cover income and expense accounts';
    END IF;
  END IF;
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER budget_line_guard BEFORE INSERT OR UPDATE OR DELETE ON "budget_line"
  FOR EACH ROW EXECUTE FUNCTION guard_budget_line_change();

CREATE TABLE "cash_forecast_item" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "direction" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "first_date" DATE NOT NULL,
    "recurrence" TEXT NOT NULL DEFAULT 'none',
    "end_date" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "cash_forecast_item_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "cash_forecast_item_direction" CHECK ("direction" IN ('in', 'out')),
    CONSTRAINT "cash_forecast_item_recurrence" CHECK ("recurrence" IN ('none', 'weekly', 'monthly')),
    CONSTRAINT "cash_forecast_item_amount" CHECK ("amount" > 0),
    CONSTRAINT "cash_forecast_item_dates" CHECK ("end_date" IS NULL OR ("recurrence" <> 'none' AND "end_date" >= "first_date")),
    CONSTRAINT "cash_forecast_item_description" CHECK (length(btrim("description")) BETWEEN 3 AND 200)
);
CREATE INDEX "cash_forecast_item_org_idx" ON "cash_forecast_item"("org_id", "currency");
ALTER TABLE "cash_forecast_item" ADD CONSTRAINT "cash_forecast_item_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "cash_forecast_item" ADD CONSTRAINT "cash_forecast_item_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT, DELETE ON budget TO mops_runtime;
    GRANT UPDATE (name, notes, status, approved_by, approved_at, updated_at) ON budget TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON budget_line TO mops_runtime;
    GRANT UPDATE (amount) ON budget_line TO mops_runtime;
    GRANT SELECT, INSERT ON cash_forecast_item TO mops_runtime;
    GRANT UPDATE (description, amount, first_date, recurrence, end_date, is_active, updated_at) ON cash_forecast_item TO mops_runtime;
  END IF;
END $$;
