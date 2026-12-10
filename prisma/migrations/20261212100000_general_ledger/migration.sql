-- General ledger foundation (core, industry-agnostic).
--
-- Model: one chart of accounts per organization (asset / liability / equity / income / expense);
-- double-entry journal entries, each in ONE currency (no implicit conversion -- reports are per
-- currency); every entry is balanced (sum debit = sum credit, at least two lines), append-only and
-- gap-free numbered (JE-000001). Corrections are reversing entries, never edits.
--
-- Automatic posting from receivables and payables: each document event (invoice issued, payment
-- recorded, bill posted, ... and their voids) posts exactly one entry, keyed by
-- (source_type, source_id, source_event) -- a retry or a backfill can never post twice.
-- Manual journals may not touch the AR/AP control accounts (those balances must stay equal to the
-- sub-ledgers), and each can be reversed once.
--
-- Inventory is NOT valued in the ledger automatically (periodic method): purchases are expensed to the
-- line's account (default Purchases) and stock on hand is adjusted by a manual journal from the stock
-- valuation report at period end. Documented in docs/GENERAL_LEDGER.md.

CREATE TYPE "LedgerAccountType" AS ENUM ('asset', 'liability', 'equity', 'income', 'expense');

CREATE TABLE "ledger_account" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "type" "LedgerAccountType" NOT NULL,
    -- Set only on the accounts the system posts to automatically; one per key per organization.
    "system_key" TEXT,
    "description" TEXT,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "ledger_account_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ledger_account_code_format" CHECK ("code" ~ '^[A-Za-z0-9][A-Za-z0-9.\-]{0,19}$'),
    CONSTRAINT "ledger_account_name_present" CHECK (length(btrim("name")) BETWEEN 1 AND 120),
    CONSTRAINT "ledger_account_system_key_known" CHECK ("system_key" IS NULL OR "system_key" IN (
      'cash', 'bank', 'accounts_receivable', 'tax_input', 'accounts_payable', 'tax_output',
      'opening_balance_equity', 'retained_earnings', 'sales_revenue', 'purchases')),
    CONSTRAINT "ledger_account_system_active" CHECK ("system_key" IS NULL OR "is_active")
);
CREATE UNIQUE INDEX "ledger_account_org_id_id_key" ON "ledger_account"("org_id", "id");
CREATE UNIQUE INDEX "ledger_account_org_id_code_key" ON "ledger_account"("org_id", "code");
CREATE UNIQUE INDEX "ledger_account_org_id_system_key_key" ON "ledger_account"("org_id", "system_key");
ALTER TABLE "ledger_account" ADD CONSTRAINT "ledger_account_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "journal_entry" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID,
    "entry_number" TEXT NOT NULL,
    "entry_date" DATE NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "source_type" TEXT NOT NULL,
    "source_id" UUID,
    "source_event" TEXT,
    "source_ref" TEXT,
    "reverses_entry_id" UUID,
    "memo" TEXT,
    "client_request_id" UUID,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "journal_entry_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_entry_number_format" CHECK ("entry_number" ~ '^JE-[0-9]{6,}$'),
    CONSTRAINT "journal_entry_source_known" CHECK ("source_type" IN (
      'manual', 'invoice', 'credit_note', 'customer_payment', 'customer_refund',
      'supplier_invoice', 'debit_note', 'supplier_payment')),
    CONSTRAINT "journal_entry_source_shape" CHECK (
      ("source_type" = 'manual' AND "source_id" IS NULL AND "source_event" IS NULL)
      OR ("source_type" <> 'manual' AND "source_id" IS NOT NULL AND "source_event" IS NOT NULL)),
    CONSTRAINT "journal_entry_not_self_reversal" CHECK ("reverses_entry_id" IS NULL OR "reverses_entry_id" <> "id")
);
CREATE UNIQUE INDEX "journal_entry_org_id_id_key" ON "journal_entry"("org_id", "id");
CREATE UNIQUE INDEX "journal_entry_org_id_entry_number_key" ON "journal_entry"("org_id", "entry_number");
CREATE UNIQUE INDEX "journal_entry_org_id_client_request_id_key" ON "journal_entry"("org_id", "client_request_id");
-- One entry per document event (idempotent automatic posting and backfill).
CREATE UNIQUE INDEX "journal_entry_source_event_key" ON "journal_entry"("org_id", "source_type", "source_id", "source_event");
-- An entry is reversed at most once.
CREATE UNIQUE INDEX "journal_entry_org_id_reverses_entry_id_key" ON "journal_entry"("org_id", "reverses_entry_id");
CREATE INDEX "journal_entry_org_id_entry_date_idx" ON "journal_entry"("org_id", "entry_date");
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_entry" ADD CONSTRAINT "journal_entry_org_id_reverses_entry_id_fkey" FOREIGN KEY ("org_id", "reverses_entry_id") REFERENCES "journal_entry"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "journal_line" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "journal_entry_id" UUID NOT NULL,
    "line_no" INTEGER NOT NULL,
    "account_id" UUID NOT NULL,
    "debit" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "credit" DECIMAL(14,4) NOT NULL DEFAULT 0,
    "memo" TEXT,

    CONSTRAINT "journal_line_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "journal_line_one_side" CHECK (("debit" > 0 AND "credit" = 0) OR ("credit" > 0 AND "debit" = 0)),
    CONSTRAINT "journal_line_no_positive" CHECK ("line_no" > 0)
);
CREATE UNIQUE INDEX "journal_line_org_id_id_key" ON "journal_line"("org_id", "id");
CREATE UNIQUE INDEX "journal_line_journal_entry_id_line_no_key" ON "journal_line"("journal_entry_id", "line_no");
CREATE INDEX "journal_line_account_id_idx" ON "journal_line"("account_id");
ALTER TABLE "journal_line" ADD CONSTRAINT "journal_line_org_id_journal_entry_id_fkey" FOREIGN KEY ("org_id", "journal_entry_id") REFERENCES "journal_entry"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "journal_line" ADD CONSTRAINT "journal_line_org_id_account_id_fkey" FOREIGN KEY ("org_id", "account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Bill lines name the account they debit (null = the Purchases system account).
ALTER TABLE "supplier_invoice_line" ADD COLUMN "account_id" UUID;
ALTER TABLE "supplier_invoice_line" ADD CONSTRAINT "supplier_invoice_line_org_id_account_id_fkey" FOREIGN KEY ("org_id", "account_id") REFERENCES "ledger_account"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Append-only journals.
-- ---------------------------------------------------------------------------
CREATE TRIGGER trg_journal_entry_immutable BEFORE UPDATE OR DELETE ON journal_entry FOR EACH ROW EXECUTE FUNCTION prevent_mutation();
CREATE TRIGGER trg_journal_line_immutable BEFORE UPDATE OR DELETE ON journal_line FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- Line-level checks on insert: the account is this organization's and active; amounts fit the
-- entry's currency; manual entries keep off the AR/AP control accounts.
CREATE OR REPLACE FUNCTION assert_journal_line_valid() RETURNS trigger AS $$
DECLARE
  je record;
  acct record;
  dec integer;
BEGIN
  SELECT org_id, currency, source_type INTO je FROM journal_entry WHERE id = NEW.journal_entry_id;
  SELECT org_id, is_active, system_key, code INTO acct FROM ledger_account WHERE id = NEW.account_id;
  IF acct.org_id <> NEW.org_id OR je.org_id <> NEW.org_id THEN
    RAISE EXCEPTION 'A journal line, its entry and its account belong to one organization';
  END IF;
  IF NOT acct.is_active THEN
    RAISE EXCEPTION 'Account % is inactive and can''t be posted to', acct.code;
  END IF;
  IF je.source_type = 'manual' AND acct.system_key IN ('accounts_receivable', 'accounts_payable') THEN
    RAISE EXCEPTION 'Manual journals can''t post to the control account % -- it must equal the sub-ledger', acct.code;
  END IF;
  SELECT decimals INTO dec FROM currency WHERE code = je.currency;
  IF NEW.debit <> round(NEW.debit, COALESCE(dec, 2)) OR NEW.credit <> round(NEW.credit, COALESCE(dec, 2)) THEN
    RAISE EXCEPTION 'Journal amounts must fit the currency''s % decimals', COALESCE(dec, 2);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_journal_line_valid BEFORE INSERT ON journal_line FOR EACH ROW EXECUTE FUNCTION assert_journal_line_valid();

-- Balance check at commit (deferred), for every entry touched: >= 2 lines, sum debit = sum credit.
CREATE OR REPLACE FUNCTION verify_journal_balanced() RETURNS trigger AS $$
DECLARE
  eid uuid;
  n integer;
  dr numeric;
  cr numeric;
BEGIN
  -- Two separate statements: plpgsql resolves every field a CASE names, and NEW has only one of them.
  IF TG_TABLE_NAME = 'journal_entry' THEN
    eid := NEW.id;
  ELSE
    eid := NEW.journal_entry_id;
  END IF;
  SELECT count(*), COALESCE(sum(debit), 0), COALESCE(sum(credit), 0) INTO n, dr, cr FROM journal_line WHERE journal_entry_id = eid;
  IF n < 2 THEN
    RAISE EXCEPTION 'Journal entry % needs at least two lines', eid;
  END IF;
  IF dr <> cr THEN
    RAISE EXCEPTION 'Journal entry % is not balanced (debits %, credits %)', eid, dr, cr;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_journal_entry_balanced AFTER INSERT ON journal_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_journal_balanced();
CREATE CONSTRAINT TRIGGER trg_journal_line_balanced AFTER INSERT ON journal_line DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_journal_balanced();

-- A reversal mirrors its original exactly (same currency, every line with debit and credit swapped).
CREATE OR REPLACE FUNCTION verify_journal_reversal() RETURNS trigger AS $$
BEGIN
  IF NEW.reverses_entry_id IS NULL THEN
    RETURN NULL;
  END IF;
  IF (SELECT currency FROM journal_entry WHERE id = NEW.reverses_entry_id) <> NEW.currency THEN
    RAISE EXCEPTION 'A reversal is in its original''s currency';
  END IF;
  IF EXISTS (
    (SELECT account_id, credit AS debit, debit AS credit FROM journal_line WHERE journal_entry_id = NEW.reverses_entry_id
      EXCEPT ALL SELECT account_id, debit, credit FROM journal_line WHERE journal_entry_id = NEW.id)
    UNION ALL
    (SELECT account_id, debit, credit FROM journal_line WHERE journal_entry_id = NEW.id
      EXCEPT ALL SELECT account_id, credit AS debit, debit AS credit FROM journal_line WHERE journal_entry_id = NEW.reverses_entry_id)
  ) THEN
    RAISE EXCEPTION 'A reversing entry must mirror its original line for line';
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_journal_entry_reversal AFTER INSERT ON journal_entry DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_journal_reversal();

-- Accounts: never deleted; a system account keeps its key and type and can't be deactivated; an
-- account that has postings keeps its type (its history would change meaning).
CREATE OR REPLACE FUNCTION guard_ledger_account_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on ledger_account is not permitted -- deactivate it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.system_key IS DISTINCT FROM OLD.system_key THEN
    RAISE EXCEPTION 'An account''s organization and system role never change';
  END IF;
  IF NEW.type <> OLD.type AND (OLD.system_key IS NOT NULL OR EXISTS (SELECT 1 FROM journal_line WHERE account_id = OLD.id)) THEN
    RAISE EXCEPTION 'The type of a system account or of an account with postings can''t change';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_ledger_account_guard BEFORE UPDATE OR DELETE ON ledger_account FOR EACH ROW EXECUTE FUNCTION guard_ledger_account_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON ledger_account TO mops_runtime;
    GRANT UPDATE (code, name, type, description, is_active, updated_at) ON ledger_account TO mops_runtime;
    GRANT SELECT, INSERT ON journal_entry TO mops_runtime;
    GRANT SELECT, INSERT ON journal_line TO mops_runtime;
  END IF;
END
$$;
