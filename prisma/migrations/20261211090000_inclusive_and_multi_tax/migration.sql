-- Tax-inclusive prices and more than one tax per line (core, industry-agnostic).
--
-- 1. An invoice is either tax-EXCLUSIVE (prices exclude tax: the historic behaviour) or tax-INCLUSIVE
--    (prices already include tax). Chosen when the draft is created (default from the organization)
--    and never changed afterwards; every line and every credit-note line copies it.
-- 2. A line may carry any number of taxes. Each is a child row snapshotting the rate it was charged at
--    (invoice_line_tax / credit_note_line_tax); the line keeps the aggregates (tax_percent = sum of
--    percents, tax_amount = sum of amounts) so existing reads keep working. tax_rate_id/tax_code on the
--    line are set only when the line has exactly one tax (tax_code holds "A+B" for several).
--
-- Arithmetic (d = the currency's minor units, every step rounded half-up):
--   EXCLUSIVE  gross = round(q x p); discount = round(gross x d%); net = gross - discount;
--              tax_i = round(net x t_i%); tax = sum(tax_i); total = net + tax
--   INCLUSIVE  gross = round(q x p) (includes tax); discount = round(gross x d%); total = gross - discount;
--              net = round(total x 100 / (100 + sum t_i)); tax = total - net;
--              tax_i = round(net x t_i%) for every tax but the last; the last takes the remainder,
--              so the taxes add up to exactly total - net.
-- With one exclusive tax this is the formula used so far, so existing lines stay valid unchanged.
--
-- Row triggers check gross/discount/net/total when a line is written; a DEFERRED constraint trigger
-- checks the tax split at commit, once the line's tax rows exist.

ALTER TABLE "organization" ADD COLUMN "prices_include_tax_default" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invoice" ADD COLUMN "prices_include_tax" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invoice_line" ADD COLUMN "price_includes_tax" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "credit_note_line" ADD COLUMN "price_includes_tax" BOOLEAN NOT NULL DEFAULT false;

-- Several taxes leave tax_rate_id empty but still have a percent; only the pairing rule remains.
ALTER TABLE "invoice_line" DROP CONSTRAINT "invoice_line_tax_snapshot";
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_tax_snapshot" CHECK ("tax_rate_id" IS NULL OR "tax_code" IS NOT NULL);
ALTER TABLE "invoice_line" DROP CONSTRAINT IF EXISTS "invoice_line_tax_percent_range";
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_tax_percent_range" CHECK ("tax_percent" >= 0 AND "tax_percent" <= 300);

CREATE OR REPLACE FUNCTION guard_invoice_tax_mode() RETURNS trigger AS $$
BEGIN
  IF NEW.prices_include_tax <> OLD.prices_include_tax THEN
    RAISE EXCEPTION 'Whether an invoice''s prices include tax is fixed when it is created';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_tax_mode BEFORE UPDATE ON invoice FOR EACH ROW EXECUTE FUNCTION guard_invoice_tax_mode();

-- ---------------------------------------------------------------------------
-- Line-level arithmetic, mode-aware (the tax split is checked at commit).
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_line_amounts_v2(
  p_quantity numeric, p_unit_price numeric, p_discount_percent numeric,
  p_gross numeric, p_discount numeric, p_net numeric,
  p_tax_percent numeric, p_tax numeric, p_total numeric, p_decimals integer, p_inclusive boolean
) RETURNS void AS $$
DECLARE
  g numeric := round(p_quantity * p_unit_price, p_decimals);
  dsc numeric := round(g * p_discount_percent / 100, p_decimals);
  n numeric;
  tot numeric;
BEGIN
  IF p_inclusive THEN
    tot := g - dsc;
    n := round(tot * 100 / (100 + p_tax_percent), p_decimals);
    IF p_gross <> g OR p_discount <> dsc OR p_total <> tot OR p_net <> n OR p_tax <> tot - n THEN
      RAISE EXCEPTION 'Line amounts are inconsistent: expected gross %, discount %, total %, net %, tax % (tax-inclusive, % decimals)', g, dsc, tot, n, tot - n, p_decimals;
    END IF;
  ELSE
    n := g - dsc;
    IF p_gross <> g OR p_discount <> dsc OR p_net <> n OR p_total <> n + p_tax OR p_tax < 0 THEN
      RAISE EXCEPTION 'Line amounts are inconsistent: expected gross %, discount %, net %, total = net + tax (% decimals)', g, dsc, n, p_decimals;
    END IF;
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Verifies a line's tax rows against its aggregates and the split rule. p_kind: 'invoice' | 'credit'.
CREATE OR REPLACE FUNCTION assert_line_taxes(p_kind text, p_line_id uuid) RETURNS void AS $$
DECLARE
  ln record;
  dec integer;
  cnt integer;
  sum_pct numeric;
  sum_amt numeric;
  r record;
  last_seq integer;
BEGIN
  IF p_kind = 'invoice' THEN
    SELECT id, net_amount, tax_percent, tax_amount, price_includes_tax, currency, tax_code, tax_rate_id INTO ln FROM invoice_line WHERE id = p_line_id;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT count(*), COALESCE(sum(tax_percent), 0), COALESCE(sum(tax_amount), 0), max(seq)
      INTO cnt, sum_pct, sum_amt, last_seq FROM invoice_line_tax WHERE invoice_line_id = p_line_id;
  ELSE
    SELECT id, net_amount, tax_percent, tax_amount, price_includes_tax, currency, tax_code, NULL::uuid AS tax_rate_id, invoice_line_id INTO ln FROM credit_note_line WHERE id = p_line_id;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT count(*), COALESCE(sum(tax_percent), 0), COALESCE(sum(tax_amount), 0), max(seq)
      INTO cnt, sum_pct, sum_amt, last_seq FROM credit_note_line_tax WHERE credit_note_line_id = p_line_id;
    -- A credit line carries exactly the invoice line's taxes.
    IF EXISTS (
      (SELECT seq, tax_rate_id, tax_percent FROM credit_note_line_tax WHERE credit_note_line_id = p_line_id
        EXCEPT SELECT seq, tax_rate_id, tax_percent FROM invoice_line_tax WHERE invoice_line_id = ln.invoice_line_id)
      UNION ALL
      (SELECT seq, tax_rate_id, tax_percent FROM invoice_line_tax WHERE invoice_line_id = ln.invoice_line_id
        EXCEPT SELECT seq, tax_rate_id, tax_percent FROM credit_note_line_tax WHERE credit_note_line_id = p_line_id)
    ) THEN
      RAISE EXCEPTION 'A credit line must carry the invoice line''s own taxes';
    END IF;
  END IF;

  IF sum_pct <> ln.tax_percent OR sum_amt <> ln.tax_amount THEN
    RAISE EXCEPTION 'Line taxes don''t add up: % percent / % on the line, % percent / % in its tax rows', ln.tax_percent, ln.tax_amount, sum_pct, sum_amt;
  END IF;
  -- The line's own tax code (and, on an invoice line, its single tax_rate_id) must describe its tax rows:
  -- none -> no code; one -> that tax's code (and id); several -> codes joined with '+' in order, no id.
  IF ln.tax_code IS DISTINCT FROM (
       SELECT string_agg(tax_code, '+' ORDER BY seq) FROM (
         SELECT seq, tax_code FROM invoice_line_tax WHERE p_kind = 'invoice' AND invoice_line_id = p_line_id
         UNION ALL
         SELECT seq, tax_code FROM credit_note_line_tax WHERE p_kind = 'credit' AND credit_note_line_id = p_line_id) x)
  THEN
    RAISE EXCEPTION 'Line tax code % does not match its tax rows', ln.tax_code;
  END IF;
  IF p_kind = 'invoice' AND ln.tax_rate_id IS DISTINCT FROM (
       CASE WHEN cnt = 1 THEN (SELECT tax_rate_id FROM invoice_line_tax WHERE invoice_line_id = p_line_id) END) THEN
    RAISE EXCEPTION 'An invoice line names a single tax rate only when it carries exactly that one tax';
  END IF;

  SELECT decimals INTO dec FROM currency WHERE code = ln.currency;
  dec := COALESCE(dec, 2);
  FOR r IN
    SELECT seq, tax_percent, tax_amount FROM invoice_line_tax WHERE p_kind = 'invoice' AND invoice_line_id = p_line_id
    UNION ALL
    SELECT seq, tax_percent, tax_amount FROM credit_note_line_tax WHERE p_kind = 'credit' AND credit_note_line_id = p_line_id
  LOOP
    IF r.tax_amount < 0 THEN
      RAISE EXCEPTION 'A line tax can''t be negative';
    END IF;
    -- Inclusive: the last tax takes the rounding remainder (already covered by the sum check).
    IF (NOT ln.price_includes_tax OR r.seq <> last_seq) AND r.tax_amount <> round(ln.net_amount * r.tax_percent / 100, dec) THEN
      RAISE EXCEPTION 'Line tax % is inconsistent: expected % on net %', r.seq, round(ln.net_amount * r.tax_percent / 100, dec), ln.net_amount;
    END IF;
  END LOOP;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- Tax rows
-- ---------------------------------------------------------------------------
CREATE TABLE "invoice_line_tax" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "invoice_line_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "tax_rate_id" UUID NOT NULL,
    "tax_code" TEXT NOT NULL,
    "tax_percent" DECIMAL(7,4) NOT NULL,
    "tax_amount" DECIMAL(14,4) NOT NULL,
    CONSTRAINT "invoice_line_tax_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "invoice_line_tax_seq_positive" CHECK ("seq" > 0)
);
CREATE UNIQUE INDEX "invoice_line_tax_line_seq_key" ON "invoice_line_tax"("invoice_line_id", "seq");
CREATE UNIQUE INDEX "invoice_line_tax_line_rate_key" ON "invoice_line_tax"("invoice_line_id", "tax_rate_id");
ALTER TABLE "invoice_line_tax" ADD CONSTRAINT "invoice_line_tax_line_fkey" FOREIGN KEY ("invoice_line_id") REFERENCES "invoice_line"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "invoice_line_tax" ADD CONSTRAINT "invoice_line_tax_org_rate_fkey" FOREIGN KEY ("org_id", "tax_rate_id") REFERENCES "tax_rate"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "credit_note_line_tax" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "credit_note_line_id" UUID NOT NULL,
    "seq" INTEGER NOT NULL,
    "tax_rate_id" UUID NOT NULL,
    "tax_code" TEXT NOT NULL,
    "tax_percent" DECIMAL(7,4) NOT NULL,
    "tax_amount" DECIMAL(14,4) NOT NULL,
    CONSTRAINT "credit_note_line_tax_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "credit_note_line_tax_seq_positive" CHECK ("seq" > 0)
);
CREATE UNIQUE INDEX "credit_note_line_tax_line_seq_key" ON "credit_note_line_tax"("credit_note_line_id", "seq");
ALTER TABLE "credit_note_line_tax" ADD CONSTRAINT "credit_note_line_tax_line_fkey" FOREIGN KEY ("credit_note_line_id") REFERENCES "credit_note_line"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "credit_note_line_tax" ADD CONSTRAINT "credit_note_line_tax_org_rate_fkey" FOREIGN KEY ("org_id", "tax_rate_id") REFERENCES "tax_rate"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Backfill: every existing taxed line gets its single tax row (before the guards exist,
-- because most of these lines belong to issued documents).
INSERT INTO "invoice_line_tax" ("org_id", "invoice_line_id", "seq", "tax_rate_id", "tax_code", "tax_percent", "tax_amount")
SELECT "org_id", "id", 1, "tax_rate_id", "tax_code", "tax_percent", "tax_amount" FROM "invoice_line" WHERE "tax_rate_id" IS NOT NULL;
INSERT INTO "credit_note_line_tax" ("org_id", "credit_note_line_id", "seq", "tax_rate_id", "tax_code", "tax_percent", "tax_amount")
SELECT cl."org_id", cl."id", 1, il."tax_rate_id", il."tax_code", il."tax_percent", cl."tax_amount"
  FROM "credit_note_line" cl JOIN "invoice_line" il ON il."id" = cl."invoice_line_id"
 WHERE il."tax_rate_id" IS NOT NULL;

-- Tax rows change only while their document is a draft, and never in place.
CREATE OR REPLACE FUNCTION guard_line_tax_change() RETURNS trigger AS $$
DECLARE
  st text;
  rate record;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'UPDATE on % is not permitted', TG_TABLE_NAME;
  END IF;
  IF TG_TABLE_NAME = 'invoice_line_tax' THEN
    SELECT i.status::text INTO st FROM invoice_line l JOIN invoice i ON i.id = l.invoice_id WHERE l.id = COALESCE(NEW.invoice_line_id, OLD.invoice_line_id);
  ELSE
    SELECT c.status::text INTO st FROM credit_note_line l JOIN credit_note c ON c.id = l.credit_note_id WHERE l.id = COALESCE(NEW.credit_note_line_id, OLD.credit_note_line_id);
  END IF;
  IF st IS NULL THEN
    RETURN COALESCE(NEW, OLD); -- parent line is being deleted (cascade)
  END IF;
  IF st <> 'draft' THEN
    RAISE EXCEPTION 'Taxes of a % document cannot be changed', st;
  END IF;
  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  SELECT code, rate_percent INTO rate FROM tax_rate WHERE id = NEW.tax_rate_id AND org_id = NEW.org_id;
  IF NOT FOUND OR rate.code <> NEW.tax_code OR rate.rate_percent <> NEW.tax_percent THEN
    RAISE EXCEPTION 'Line tax snapshot does not match tax rate %', NEW.tax_rate_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_line_tax_guard BEFORE INSERT OR UPDATE OR DELETE ON invoice_line_tax FOR EACH ROW EXECUTE FUNCTION guard_line_tax_change();
CREATE TRIGGER trg_credit_note_line_tax_guard BEFORE INSERT OR UPDATE OR DELETE ON credit_note_line_tax FOR EACH ROW EXECUTE FUNCTION guard_line_tax_change();

-- Deferred: check the split at commit, after a line and its tax rows are all written.
CREATE OR REPLACE FUNCTION verify_line_taxes_deferred() RETURNS trigger AS $$
BEGIN
  IF TG_TABLE_NAME = 'invoice_line' THEN
    PERFORM assert_line_taxes('invoice', NEW.id);
  ELSIF TG_TABLE_NAME = 'credit_note_line' THEN
    PERFORM assert_line_taxes('credit', NEW.id);
  ELSIF TG_TABLE_NAME = 'invoice_line_tax' THEN
    PERFORM assert_line_taxes('invoice', COALESCE(NEW.invoice_line_id, OLD.invoice_line_id));
  ELSE
    PERFORM assert_line_taxes('credit', COALESCE(NEW.credit_note_line_id, OLD.credit_note_line_id));
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER trg_invoice_line_taxes_check AFTER INSERT ON invoice_line DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_line_taxes_deferred();
CREATE CONSTRAINT TRIGGER trg_credit_note_line_taxes_check AFTER INSERT ON credit_note_line DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_line_taxes_deferred();
CREATE CONSTRAINT TRIGGER trg_invoice_line_tax_rows_check AFTER INSERT OR DELETE ON invoice_line_tax DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_line_taxes_deferred();
CREATE CONSTRAINT TRIGGER trg_credit_note_line_tax_rows_check AFTER INSERT OR DELETE ON credit_note_line_tax DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION verify_line_taxes_deferred();

-- ---------------------------------------------------------------------------
-- Line guards: unchanged rules, mode-aware arithmetic. The invoice line copies the invoice's mode;
-- a credit line copies its invoice line's.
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

  SELECT status, currency, sales_order_id, prices_include_tax INTO inv FROM invoice WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id);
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
  IF NEW.price_includes_tax <> inv.prices_include_tax THEN
    RAISE EXCEPTION 'Invoice line tax mode must match the invoice';
  END IF;
  SELECT decimals INTO dec FROM currency WHERE code = NEW.currency;
  PERFORM assert_line_amounts_v2(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                                 NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, COALESCE(dec, 2), NEW.price_includes_tax);
  PERFORM assert_tax_snapshot(NEW.org_id, NEW.tax_rate_id, NEW.tax_code, NEW.tax_percent);

  SELECT l.sales_order_id, l.quantity INTO so_line FROM sales_order_line l WHERE l.id = NEW.sales_order_line_id;
  IF so_line.sales_order_id <> inv.sales_order_id THEN
    RAISE EXCEPTION 'Invoice line refers to a sales order line of a different order';
  END IF;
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
  IF NEW.discount_percent <> il.discount_percent OR NEW.tax_percent <> il.tax_percent OR NEW.tax_code IS DISTINCT FROM il.tax_code
     OR NEW.price_includes_tax <> il.price_includes_tax THEN
    RAISE EXCEPTION 'A credit line must use the invoice line''s own discount and tax';
  END IF;
  SELECT decimals INTO dec FROM currency WHERE code = NEW.currency;
  PERFORM assert_line_amounts_v2(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                                 NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, COALESCE(dec, 2), NEW.price_includes_tax);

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

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT, DELETE ON invoice_line_tax TO mops_runtime;
    GRANT SELECT, INSERT, DELETE ON credit_note_line_tax TO mops_runtime;
    GRANT UPDATE (prices_include_tax_default, updated_at) ON organization TO mops_runtime;
  END IF;
END
$$;
