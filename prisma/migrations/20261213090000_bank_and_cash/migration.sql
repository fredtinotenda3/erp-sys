-- Bank and cash management (core, industry-agnostic).
--
--  - bank_account: a bank or cash account the organization holds, in ONE currency, carried on ONE asset
--    ledger account (its own, or the system Bank / Cash account). Receipts, refunds and supplier payments
--    may name the bank account the money moved through; they then post to its ledger account (otherwise to
--    the system Cash / Bank account by payment method, as before).
--  - bank_entry: money in or out that no other document records (bank charges, interest, owner funding,
--    petty-cash top-ups) and transfers between two bank accounts of the same currency. Gap-free BE-000001,
--    posted to the ledger, voided by reversal.
--  - bank_statement / bank_statement_line: imported statements. opening + sum(lines) = closing (checked at
--    import). A statement line is unique per bank account by fingerprint, so a re-imported file can't
--    duplicate lines. Lines are immutable except their reconciliation status.
--  - bank_match: a statement line matched to one or more ledger lines on the bank account's ledger account,
--    for exactly the line's amount. A ledger line is matched at most once (live matches). Undone matches stay
--    on record (unmatched_at). Nothing changes once the statement is reconciled.

CREATE TYPE "BankAccountKind" AS ENUM ('bank', 'cash');
CREATE TYPE "BankEntryKind" AS ENUM ('receipt', 'payment', 'transfer');
CREATE TYPE "BankStatementLineStatus" AS ENUM ('unmatched', 'matched', 'excluded');

CREATE TABLE "bank_account" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "kind" "BankAccountKind" NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "ledger_account_id" UUID NOT NULL,
    "bank_name" TEXT,
    "account_reference" TEXT,
    "branch_id" UUID,
    -- Ledger lines dated before this are treated as already cleared (history before reconciliation began).
    "reconcile_from" DATE,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "bank_account_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_account_name_present" CHECK (length(btrim("name")) BETWEEN 1 AND 100)
);
CREATE UNIQUE INDEX "bank_account_org_id_id_key" ON "bank_account"("org_id", "id");
CREATE UNIQUE INDEX "bank_account_org_id_name_key" ON "bank_account"("org_id", "name");
-- One bank account per ledger account: the ledger account's balance IS the account's book balance.
CREATE UNIQUE INDEX "bank_account_org_id_ledger_account_id_key" ON "bank_account"("org_id", "ledger_account_id");
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_org_id_ledger_account_id_fkey" FOREIGN KEY ("org_id", "ledger_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_account" ADD CONSTRAINT "bank_account_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_bank_account_change() RETURNS trigger AS $$
DECLARE
  la record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on bank_account is not permitted -- deactivate it instead';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.org_id <> OLD.org_id OR NEW.currency <> OLD.currency OR NEW.ledger_account_id <> OLD.ledger_account_id OR NEW.kind <> OLD.kind) THEN
    RAISE EXCEPTION 'A bank account''s organization, kind, currency and ledger account never change';
  END IF;
  SELECT type, system_key INTO la FROM ledger_account WHERE id = NEW.ledger_account_id;
  IF la.type <> 'asset' OR la.system_key IN ('accounts_receivable', 'accounts_payable', 'tax_input', 'tax_output') THEN
    RAISE EXCEPTION 'A bank account is carried on an asset account that is not a control or tax account';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_bank_account_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_account FOR EACH ROW EXECUTE FUNCTION guard_bank_account_change();

-- Payments name the bank account they moved through (optional; same currency; fixed once committed).
ALTER TABLE "customer_payment" ADD COLUMN "bank_account_id" UUID;
ALTER TABLE "customer_refund" ADD COLUMN "bank_account_id" UUID;
ALTER TABLE "supplier_payment" ADD COLUMN "bank_account_id" UUID;
ALTER TABLE "customer_payment" ADD CONSTRAINT "customer_payment_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "customer_refund" ADD CONSTRAINT "customer_refund_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "supplier_payment" ADD CONSTRAINT "supplier_payment_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION assert_payment_bank_account() RETURNS trigger AS $$
DECLARE
  ba record;
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.bank_account_id IS DISTINCT FROM OLD.bank_account_id AND OLD.status::text <> 'draft' THEN
    RAISE EXCEPTION 'The bank account of a committed payment never changes';
  END IF;
  IF NEW.bank_account_id IS NULL OR (TG_OP = 'UPDATE' AND NEW.bank_account_id IS NOT DISTINCT FROM OLD.bank_account_id) THEN
    RETURN NEW;
  END IF;
  SELECT currency, is_active INTO ba FROM bank_account WHERE id = NEW.bank_account_id;
  IF ba.currency <> NEW.currency THEN
    RAISE EXCEPTION 'The bank account is in %, the payment in % -- no implicit conversion', ba.currency, NEW.currency;
  END IF;
  IF NOT ba.is_active THEN
    RAISE EXCEPTION 'The bank account is inactive';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_customer_payment_bank_account BEFORE INSERT OR UPDATE ON customer_payment FOR EACH ROW EXECUTE FUNCTION assert_payment_bank_account();
CREATE TRIGGER trg_customer_refund_bank_account BEFORE INSERT OR UPDATE ON customer_refund FOR EACH ROW EXECUTE FUNCTION assert_payment_bank_account();
CREATE TRIGGER trg_supplier_payment_bank_account BEFORE INSERT OR UPDATE ON supplier_payment FOR EACH ROW EXECUTE FUNCTION assert_payment_bank_account();

-- ---------------------------------------------------------------------------
-- Bank entries
-- ---------------------------------------------------------------------------
CREATE TABLE "bank_entry" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "entry_number" TEXT NOT NULL,
    "kind" "BankEntryKind" NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "to_bank_account_id" UUID,
    "counter_account_id" UUID,
    "entry_date" DATE NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    "status" TEXT NOT NULL DEFAULT 'posted',
    "client_request_id" UUID NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "voided_at" TIMESTAMP(3),
    "voided_by" UUID,
    "void_reason" TEXT,
    CONSTRAINT "bank_entry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_entry_amount_positive" CHECK ("amount" > 0),
    CONSTRAINT "bank_entry_number_format" CHECK ("entry_number" ~ '^BE-[0-9]{6,}$'),
    CONSTRAINT "bank_entry_status_known" CHECK ("status" IN ('posted', 'void')),
    CONSTRAINT "bank_entry_void_fields" CHECK (("status" = 'void') = ("voided_at" IS NOT NULL) AND ("status" = 'void') = ("void_reason" IS NOT NULL)),
    CONSTRAINT "bank_entry_shape" CHECK (
      ("kind" = 'transfer' AND "to_bank_account_id" IS NOT NULL AND "counter_account_id" IS NULL AND "to_bank_account_id" <> "bank_account_id")
      OR ("kind" <> 'transfer' AND "to_bank_account_id" IS NULL AND "counter_account_id" IS NOT NULL)),
    CONSTRAINT "bank_entry_description_present" CHECK (length(btrim("description")) BETWEEN 3 AND 300)
);
CREATE UNIQUE INDEX "bank_entry_org_id_id_key" ON "bank_entry"("org_id", "id");
CREATE UNIQUE INDEX "bank_entry_org_id_entry_number_key" ON "bank_entry"("org_id", "entry_number");
CREATE UNIQUE INDEX "bank_entry_org_id_client_request_id_key" ON "bank_entry"("org_id", "client_request_id");
CREATE INDEX "bank_entry_org_id_bank_account_id_idx" ON "bank_entry"("org_id", "bank_account_id");
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_org_id_to_bank_account_id_fkey" FOREIGN KEY ("org_id", "to_bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_org_id_counter_account_id_fkey" FOREIGN KEY ("org_id", "counter_account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_entry" ADD CONSTRAINT "bank_entry_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_bank_entry_change() RETURNS trigger AS $$
DECLARE
  a record;
  b record;
  c record;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on bank_entry is not permitted -- void it instead';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.status = 'void' OR NEW.status <> 'void' OR NEW.amount <> OLD.amount OR NEW.entry_date <> OLD.entry_date OR NEW.kind <> OLD.kind
       OR NEW.bank_account_id <> OLD.bank_account_id OR NEW.to_bank_account_id IS DISTINCT FROM OLD.to_bank_account_id
       OR NEW.counter_account_id IS DISTINCT FROM OLD.counter_account_id OR NEW.currency <> OLD.currency OR NEW.description <> OLD.description THEN
      RAISE EXCEPTION 'A bank entry can only be voided';
    END IF;
    RETURN NEW;
  END IF;
  SELECT currency INTO a FROM bank_account WHERE id = NEW.bank_account_id;
  IF a.currency <> NEW.currency THEN
    RAISE EXCEPTION 'A bank entry is in its bank account''s currency';
  END IF;
  IF NEW.to_bank_account_id IS NOT NULL THEN
    SELECT currency INTO b FROM bank_account WHERE id = NEW.to_bank_account_id;
    IF b.currency <> NEW.currency THEN
      RAISE EXCEPTION 'A transfer is between two bank accounts of the same currency -- no implicit conversion';
    END IF;
  END IF;
  IF NEW.counter_account_id IS NOT NULL THEN
    SELECT system_key INTO c FROM ledger_account WHERE id = NEW.counter_account_id;
    IF c.system_key IN ('accounts_receivable', 'accounts_payable') THEN
      RAISE EXCEPTION 'A bank entry can''t post to a control account -- record a customer or supplier payment instead';
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_bank_entry_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_entry FOR EACH ROW EXECUTE FUNCTION guard_bank_entry_change();

-- ---------------------------------------------------------------------------
-- Statements and reconciliation
-- ---------------------------------------------------------------------------
CREATE TABLE "bank_statement" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "period_start" DATE NOT NULL,
    "period_end" DATE NOT NULL,
    "opening_balance" DECIMAL(14,4) NOT NULL,
    "closing_balance" DECIMAL(14,4) NOT NULL,
    "file_name" TEXT,
    "client_request_id" UUID NOT NULL,
    "reconciled_at" TIMESTAMP(3),
    "reconciled_by" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "bank_statement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_statement_period" CHECK ("period_end" >= "period_start")
);
CREATE UNIQUE INDEX "bank_statement_org_id_id_key" ON "bank_statement"("org_id", "id");
CREATE UNIQUE INDEX "bank_statement_org_id_client_request_id_key" ON "bank_statement"("org_id", "client_request_id");
CREATE INDEX "bank_statement_bank_account_id_period_end_idx" ON "bank_statement"("bank_account_id", "period_end");
ALTER TABLE "bank_statement" ADD CONSTRAINT "bank_statement_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "bank_statement_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "statement_id" UUID NOT NULL,
    "bank_account_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "txn_date" DATE NOT NULL,
    "description" TEXT NOT NULL,
    "reference" TEXT,
    "amount" DECIMAL(14,4) NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" "BankStatementLineStatus" NOT NULL DEFAULT 'unmatched',
    "exclude_reason" TEXT,
    "updated_at" TIMESTAMP(3) NOT NULL,
    CONSTRAINT "bank_statement_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_statement_line_amount_nonzero" CHECK ("amount" <> 0),
    CONSTRAINT "bank_statement_line_excluded_reason" CHECK (("status" = 'excluded') = ("exclude_reason" IS NOT NULL))
);
CREATE UNIQUE INDEX "bank_statement_line_org_id_id_key" ON "bank_statement_line"("org_id", "id");
CREATE UNIQUE INDEX "bank_statement_line_statement_id_line_no_key" ON "bank_statement_line"("statement_id", "line_no");
-- The same bank transaction can't be imported twice into one bank account.
CREATE UNIQUE INDEX "bank_statement_line_bank_account_id_fingerprint_key" ON "bank_statement_line"("bank_account_id", "fingerprint");
ALTER TABLE "bank_statement_line" ADD CONSTRAINT "bank_statement_line_org_id_statement_id_fkey" FOREIGN KEY ("org_id", "statement_id") REFERENCES "bank_statement"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_statement_line" ADD CONSTRAINT "bank_statement_line_org_id_bank_account_id_fkey" FOREIGN KEY ("org_id", "bank_account_id") REFERENCES "bank_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "bank_match" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "statement_line_id" UUID NOT NULL,
    "journal_line_id" UUID NOT NULL,
    "amount" DECIMAL(14,4) NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "unmatched_at" TIMESTAMP(3),
    "unmatched_by" UUID,
    CONSTRAINT "bank_match_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "bank_match_amount_nonzero" CHECK ("amount" <> 0)
);
CREATE UNIQUE INDEX "bank_match_org_id_id_key" ON "bank_match"("org_id", "id");
-- A ledger line is cleared by at most one live match.
CREATE UNIQUE INDEX "bank_match_journal_line_live_key" ON "bank_match"("journal_line_id") WHERE "unmatched_at" IS NULL;
CREATE INDEX "bank_match_statement_line_id_idx" ON "bank_match"("statement_line_id");
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_org_id_statement_line_id_fkey" FOREIGN KEY ("org_id", "statement_line_id") REFERENCES "bank_statement_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "bank_match" ADD CONSTRAINT "bank_match_org_id_journal_line_id_fkey" FOREIGN KEY ("org_id", "journal_line_id") REFERENCES "journal_line"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Statement header: only the reconciled stamp may be set, once; nothing is deleted.
CREATE OR REPLACE FUNCTION guard_bank_statement_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on bank_statement is not permitted';
  END IF;
  IF OLD.reconciled_at IS NOT NULL THEN
    RAISE EXCEPTION 'A reconciled statement can''t change';
  END IF;
  IF NEW.bank_account_id <> OLD.bank_account_id OR NEW.period_start <> OLD.period_start OR NEW.period_end <> OLD.period_end
     OR NEW.opening_balance <> OLD.opening_balance OR NEW.closing_balance <> OLD.closing_balance THEN
    RAISE EXCEPTION 'A statement''s account, period and balances never change';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_bank_statement_guard BEFORE UPDATE OR DELETE ON bank_statement FOR EACH ROW EXECUTE FUNCTION guard_bank_statement_change();

-- Statement lines: only status/exclude_reason change, never on a reconciled statement.
CREATE OR REPLACE FUNCTION guard_bank_statement_line_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on bank_statement_line is not permitted';
  END IF;
  IF NEW.txn_date <> OLD.txn_date OR NEW.amount <> OLD.amount OR NEW.description <> OLD.description OR NEW.reference IS DISTINCT FROM OLD.reference
     OR NEW.fingerprint <> OLD.fingerprint OR NEW.statement_id <> OLD.statement_id OR NEW.bank_account_id <> OLD.bank_account_id THEN
    RAISE EXCEPTION 'A statement line is what the bank reported; only its reconciliation status changes';
  END IF;
  IF (SELECT reconciled_at FROM bank_statement WHERE id = OLD.statement_id) IS NOT NULL THEN
    RAISE EXCEPTION 'A reconciled statement can''t change';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_bank_statement_line_guard BEFORE UPDATE OR DELETE ON bank_statement_line FOR EACH ROW EXECUTE FUNCTION guard_bank_statement_line_change();

-- Matches: the ledger line is on the statement line's bank account's ledger account; only undone, once.
CREATE OR REPLACE FUNCTION guard_bank_match_change() RETURNS trigger AS $$
DECLARE
  ok boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on bank_match is not permitted -- undo the match instead';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.unmatched_at IS NOT NULL OR NEW.unmatched_at IS NULL OR NEW.statement_line_id <> OLD.statement_line_id
       OR NEW.journal_line_id <> OLD.journal_line_id OR NEW.amount <> OLD.amount THEN
      RAISE EXCEPTION 'A match can only be undone, once';
    END IF;
    IF (SELECT s.reconciled_at FROM bank_statement s JOIN bank_statement_line l ON l.statement_id = s.id WHERE l.id = OLD.statement_line_id) IS NOT NULL THEN
      RAISE EXCEPTION 'A reconciled statement can''t change';
    END IF;
    RETURN NEW;
  END IF;
  SELECT (jl.account_id = ba.ledger_account_id AND je.currency = ba.currency AND NEW.amount = jl.debit - jl.credit) INTO ok
    FROM bank_statement_line sl
    JOIN bank_account ba ON ba.id = sl.bank_account_id
    JOIN journal_line jl ON jl.id = NEW.journal_line_id
    JOIN journal_entry je ON je.id = jl.journal_entry_id
   WHERE sl.id = NEW.statement_line_id;
  IF ok IS NOT TRUE THEN
    RAISE EXCEPTION 'A statement line can only be matched to ledger lines of its own bank account, for their full amount';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_bank_match_guard BEFORE INSERT OR UPDATE OR DELETE ON bank_match FOR EACH ROW EXECUTE FUNCTION guard_bank_match_change();

-- Journals: bank entries post with their own source type.
ALTER TABLE "journal_entry" DROP CONSTRAINT "journal_entry_source_known";
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_source_known" CHECK ("source_type" IN (
  'manual', 'invoice', 'credit_note', 'customer_payment', 'customer_refund', 'supplier_invoice', 'debit_note', 'supplier_payment',
  'bank_entry', 'fixed_asset', 'depreciation'));

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON bank_account TO mops_runtime;
    GRANT UPDATE (name, bank_name, account_reference, branch_id, reconcile_from, is_active, updated_at) ON bank_account TO mops_runtime;
    GRANT UPDATE (bank_account_id) ON customer_refund TO mops_runtime;
    GRANT UPDATE (bank_account_id) ON supplier_payment TO mops_runtime;
    GRANT SELECT, INSERT ON bank_entry TO mops_runtime;
    GRANT UPDATE (status, voided_at, voided_by, void_reason) ON bank_entry TO mops_runtime;
    GRANT SELECT, INSERT ON bank_statement TO mops_runtime;
    GRANT UPDATE (reconciled_at, reconciled_by) ON bank_statement TO mops_runtime;
    GRANT SELECT, INSERT ON bank_statement_line TO mops_runtime;
    GRANT UPDATE (status, exclude_reason, updated_at) ON bank_statement_line TO mops_runtime;
    GRANT SELECT, INSERT ON bank_match TO mops_runtime;
    GRANT UPDATE (unmatched_at, unmatched_by) ON bank_match TO mops_runtime;
  END IF;
END
$$;
