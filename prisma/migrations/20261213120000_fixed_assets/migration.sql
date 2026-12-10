-- Fixed assets (core, industry-agnostic): a register, straight-line monthly depreciation, disposal.
--
--  - Four more system accounts: fixed_assets (1500, asset), accumulated_depreciation (1510, asset -- a
--    contra account, credit balance), depreciation_expense (6500, expense), asset_disposal (6510, expense:
--    the loss, or as a credit the gain, on disposal). They are created on first use like the others.
--  - fixed_asset: gap-free FA-00001. Cost and salvage in ONE currency; useful life in months; method
--    straight_line or none (land). Acquisition source:
--      bill    -- capitalised from a posted supplier bill. credit_account_id is the account the bill
--                 debited (usually Purchases): the acquisition journal moves the cost, Dr asset account,
--                 Cr that account. When the bill already debited the asset account itself, there is
--                 nothing to move and no journal is posted;
--      opening -- an asset owned before Operis: Dr asset (cost), Cr accumulated depreciation (depreciation
--                 already charged), Cr Opening balance equity (the net book value);
--      other   -- Dr asset, Cr the account named (e.g. a bank account's ledger account, a loan).
--    Optional link to a machine. Never deleted; the money fields never change once posted.
--  - fixed_asset_depreciation: one row per asset per month (unique), each posted as its own journal entry
--    dated the month end; append-only. Monthly charge = (cost - salvage) / life, rounded to the currency's
--    decimals; the last charge takes the remainder, so total depreciation is exactly cost - salvage
--    (including any opening accumulated depreciation).
--  - Disposal: Dr accumulated depreciation, Dr proceeds account (if any), Cr asset; the difference to
--    asset_disposal. Depreciation is charged up to the month BEFORE disposal; none from the disposal month on.

ALTER TABLE "ledger_account" DROP CONSTRAINT "ledger_account_system_key_known";
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_system_key_known" CHECK ("system_key" IS NULL OR "system_key" IN (
  'cash', 'bank', 'accounts_receivable', 'tax_input', 'accounts_payable', 'tax_output',
  'opening_balance_equity', 'retained_earnings', 'sales_revenue', 'purchases',
  'fixed_assets', 'accumulated_depreciation', 'depreciation_expense', 'asset_disposal'));

CREATE TABLE "fixed_asset" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID,
    "asset_number" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "description" TEXT,
    "machine_id" UUID,
    "acquisition_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "cost" DECIMAL(14,4) NOT NULL,
    "salvage_value" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "useful_life_months" INTEGER NOT NULL,
    "depreciation_method" TEXT NOT NULL,
    "depreciation_start" DATE NOT NULL,
    "opening_accumulated" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "asset_account_id" UUID NOT NULL,
    "accumulated_account_id" UUID NOT NULL,
    "expense_account_id" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "source_bill_id" UUID,
    "credit_account_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'active',
    "disposed_on" DATE,
    "disposal_proceeds" DECIMAL(14,4),
    "proceeds_account_id" UUID,
    "disposal_note" TEXT,
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "fixed_asset_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fixed_asset_number_format" CHECK ("asset_number" ~ '^FA-[0-9]{5,}$'),
    CONSTRAINT "fixed_asset_name_present" CHECK (length(btrim("name")) BETWEEN 1 AND 150 AND length(btrim("category")) BETWEEN 1 AND 80),
    CONSTRAINT "fixed_asset_amounts" CHECK ("cost" > 0 AND "salvage_value" >= 0 AND "salvage_value" < "cost" AND "opening_accumulated" >= 0 AND "opening_accumulated" <= "cost" - "salvage_value"),
    CONSTRAINT "fixed_asset_life" CHECK ("useful_life_months" BETWEEN 1 AND 1200),
    CONSTRAINT "fixed_asset_method_known" CHECK ("depreciation_method" IN ('straight_line', 'none')),
    CONSTRAINT "fixed_asset_start_month" CHECK (extract(day FROM "depreciation_start") = 1),
    CONSTRAINT "fixed_asset_source_shape" CHECK (
      ("source" = 'bill' AND "source_bill_id" IS NOT NULL AND "credit_account_id" IS NOT NULL AND "opening_accumulated" = 0)
      OR ("source" = 'opening' AND "source_bill_id" IS NULL AND "credit_account_id" IS NULL)
      OR ("source" = 'other' AND "source_bill_id" IS NULL AND "credit_account_id" IS NOT NULL AND "opening_accumulated" = 0)),
    CONSTRAINT "fixed_asset_status_known" CHECK ("status" IN ('active', 'disposed')),
    CONSTRAINT "fixed_asset_disposal_fields" CHECK (("status" = 'disposed') = ("disposed_on" IS NOT NULL)
      AND ("disposal_proceeds" IS NULL OR "disposal_proceeds" >= 0) AND (("disposal_proceeds" IS NOT NULL AND "disposal_proceeds" > 0) = ("proceeds_account_id" IS NOT NULL)))
);
CREATE UNIQUE INDEX "fixed_asset_org_id_id_key" ON "fixed_asset"("org_id", "id");
CREATE UNIQUE INDEX "fixed_asset_org_id_asset_number_key" ON "fixed_asset"("org_id", "asset_number");
CREATE UNIQUE INDEX "fixed_asset_org_id_client_request_id_key" ON "fixed_asset"("org_id", "client_request_id");
CREATE INDEX "fixed_asset_org_id_status_idx" ON "fixed_asset"("org_id", "status");
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_branch_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_machine_fkey" FOREIGN KEY ("org_id", "machine_id") REFERENCES "machine"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_asset_account_fkey" FOREIGN KEY ("org_id", "asset_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_accumulated_account_fkey" FOREIGN KEY ("org_id", "accumulated_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_expense_account_fkey" FOREIGN KEY ("org_id", "expense_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_credit_account_fkey" FOREIGN KEY ("org_id", "credit_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_proceeds_account_fkey" FOREIGN KEY ("org_id", "proceeds_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "fixed_asset" ADD CONSTRAINT "fixed_asset_source_bill_fkey" FOREIGN KEY ("org_id", "source_bill_id") REFERENCES "supplier_invoice"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_fixed_asset_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on fixed_asset is not permitted -- dispose of it instead';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'active' THEN RAISE EXCEPTION 'An asset is registered active'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.asset_number <> OLD.asset_number OR NEW.currency <> OLD.currency OR NEW.cost <> OLD.cost
     OR NEW.salvage_value <> OLD.salvage_value OR NEW.useful_life_months <> OLD.useful_life_months OR NEW.depreciation_method <> OLD.depreciation_method
     OR NEW.depreciation_start <> OLD.depreciation_start OR NEW.opening_accumulated <> OLD.opening_accumulated OR NEW.acquisition_date <> OLD.acquisition_date
     OR NEW.asset_account_id <> OLD.asset_account_id OR NEW.accumulated_account_id <> OLD.accumulated_account_id OR NEW.expense_account_id <> OLD.expense_account_id
     OR NEW.source <> OLD.source OR NEW.source_bill_id IS DISTINCT FROM OLD.source_bill_id OR NEW.credit_account_id IS DISTINCT FROM OLD.credit_account_id THEN
    RAISE EXCEPTION 'An asset''s cost, life, accounts and acquisition are fixed once registered';
  END IF;
  IF OLD.status = 'disposed' AND (NEW.status <> 'disposed' OR NEW.disposed_on <> OLD.disposed_on OR NEW.disposal_proceeds IS DISTINCT FROM OLD.disposal_proceeds OR NEW.proceeds_account_id IS DISTINCT FROM OLD.proceeds_account_id) THEN
    RAISE EXCEPTION 'A disposal is final';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER fixed_asset_guard BEFORE INSERT OR UPDATE OR DELETE ON "fixed_asset"
  FOR EACH ROW EXECUTE FUNCTION guard_fixed_asset_change();

CREATE TABLE "fixed_asset_depreciation" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "asset_id" UUID NOT NULL,
    "period" DATE NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "fixed_asset_depreciation_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "fixed_asset_depreciation_positive" CHECK ("amount" > 0),
    CONSTRAINT "fixed_asset_depreciation_month" CHECK (extract(day FROM "period") = 1)
);
CREATE UNIQUE INDEX "fixed_asset_depreciation_org_id_id_key" ON "fixed_asset_depreciation"("org_id", "id");
CREATE UNIQUE INDEX "fixed_asset_depreciation_asset_period_key" ON "fixed_asset_depreciation"("asset_id", "period");
ALTER TABLE "fixed_asset_depreciation" ADD CONSTRAINT "fixed_asset_depreciation_asset_fkey" FOREIGN KEY ("org_id", "asset_id") REFERENCES "fixed_asset"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- A charge needs a straight-line asset, a period from its start and before its disposal month, and
-- never takes total depreciation past cost - salvage.
CREATE OR REPLACE FUNCTION assert_depreciation() RETURNS trigger AS $$
DECLARE
  a record;
  done numeric;
BEGIN
  SELECT * INTO a FROM fixed_asset WHERE id = NEW.asset_id;
  IF a.depreciation_method <> 'straight_line' THEN RAISE EXCEPTION 'This asset is not depreciated'; END IF;
  IF NEW.period < a.depreciation_start THEN RAISE EXCEPTION 'Depreciation starts in %', to_char(a.depreciation_start, 'YYYY-MM'); END IF;
  IF a.status = 'disposed' AND NEW.period >= date_trunc('month', a.disposed_on)::date THEN RAISE EXCEPTION 'The asset was disposed of'; END IF;
  SELECT COALESCE(sum(amount), 0) INTO done FROM fixed_asset_depreciation WHERE asset_id = NEW.asset_id;
  IF a.opening_accumulated + done + NEW.amount > a.cost - a.salvage_value THEN
    RAISE EXCEPTION 'Depreciation would exceed cost less salvage value';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER fixed_asset_depreciation_assert BEFORE INSERT ON "fixed_asset_depreciation"
  FOR EACH ROW EXECUTE FUNCTION assert_depreciation();
CREATE TRIGGER fixed_asset_depreciation_append_only BEFORE UPDATE OR DELETE ON "fixed_asset_depreciation"
  FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON fixed_asset TO mops_runtime;
    GRANT UPDATE (name, category, description, branch_id, machine_id, status, disposed_on, disposal_proceeds, proceeds_account_id, disposal_note, updated_at) ON fixed_asset TO mops_runtime;
    GRANT SELECT, INSERT ON fixed_asset_depreciation TO mops_runtime;
  END IF;
END $$;
