-- Tax rates and line discounts on invoices (core, industry-agnostic).
--
-- Line arithmetic, frozen at creation and verified here (shared by every
-- commercial document line via assert_line_amounts):
--   gross    = round(quantity x unit_price, d)
--   discount = round(gross x discount_percent / 100, d)
--   net      = gross - discount
--   tax      = round(net x tax_percent / 100, d)
--   total    = net + tax                     (line_total -- what the customer owes for the line)
-- d = the currency's minor units. Prices are tax-EXCLUSIVE. Tax is computed and
-- rounded per line; the document's tax is the sum of its lines.
--
-- A tax rate's code and percentage never change once created (a new VAT rate is
-- a new row; the old one is deactivated), so every historical line keeps citing
-- exactly the rate it was charged at. Lines also snapshot code and percent.
--
-- Existing invoice lines are backfilled as "no discount, no tax", which is what
-- they were: line_total already equals round(quantity x unit_price).

-- ---------------------------------------------------------------------------
-- tax_rate
-- ---------------------------------------------------------------------------
CREATE TABLE "tax_rate" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "code" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "rate_percent" DECIMAL(7,4) NOT NULL,
    "is_default" BOOLEAN NOT NULL DEFAULT false,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "tax_rate_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "tax_rate_percent_range" CHECK ("rate_percent" >= 0 AND "rate_percent" <= 100),
    CONSTRAINT "tax_rate_code_format" CHECK ("code" ~ '^[A-Z0-9][A-Z0-9_-]{0,19}$'),
    CONSTRAINT "tax_rate_default_is_active" CHECK (NOT "is_default" OR "is_active")
);
CREATE UNIQUE INDEX "tax_rate_org_id_code_key" ON "tax_rate"("org_id", "code");
CREATE UNIQUE INDEX "tax_rate_org_id_id_key" ON "tax_rate"("org_id", "id");
-- At most one default rate per organization (not expressible in Prisma).
CREATE UNIQUE INDEX "tax_rate_one_default_per_org" ON "tax_rate"("org_id") WHERE "is_default";
ALTER TABLE "tax_rate" ADD CONSTRAINT "tax_rate_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_tax_rate_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on tax_rate is not permitted -- deactivate it instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.code <> OLD.code OR NEW.rate_percent <> OLD.rate_percent THEN
    RAISE EXCEPTION 'A tax rate''s code and percentage never change -- create a new rate and deactivate this one';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_tax_rate_guard
  BEFORE UPDATE OR DELETE ON tax_rate
  FOR EACH ROW EXECUTE FUNCTION guard_tax_rate_change();

-- ---------------------------------------------------------------------------
-- invoice_line: discount and tax columns (additive, backfilled)
-- ---------------------------------------------------------------------------
ALTER TABLE "invoice_line"
  ADD COLUMN "gross_amount" DECIMAL(14,4),
  ADD COLUMN "discount_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
  ADD COLUMN "discount_amount" DECIMAL(14,4) NOT NULL DEFAULT 0,
  ADD COLUMN "net_amount" DECIMAL(14,4),
  ADD COLUMN "tax_rate_id" UUID,
  ADD COLUMN "tax_code" TEXT,
  ADD COLUMN "tax_percent" DECIMAL(7,4) NOT NULL DEFAULT 0,
  ADD COLUMN "tax_amount" DECIMAL(14,4) NOT NULL DEFAULT 0;

-- Backfill runs while lines are protected by trg_invoice_line_guard (UPDATE is refused there),
-- so disable it for this one statement only.
ALTER TABLE "invoice_line" DISABLE TRIGGER trg_invoice_line_guard;
UPDATE "invoice_line" SET "gross_amount" = "line_total", "net_amount" = "line_total";
ALTER TABLE "invoice_line" ENABLE TRIGGER trg_invoice_line_guard;

ALTER TABLE "invoice_line" ALTER COLUMN "gross_amount" SET NOT NULL, ALTER COLUMN "net_amount" SET NOT NULL;
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_discount_percent_range" CHECK ("discount_percent" >= 0 AND "discount_percent" <= 100);
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_tax_percent_range" CHECK ("tax_percent" >= 0 AND "tax_percent" <= 100);
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_tax_snapshot" CHECK (("tax_rate_id" IS NULL) = ("tax_code" IS NULL) AND ("tax_rate_id" IS NOT NULL OR "tax_percent" = 0));
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_org_id_tax_rate_id_fkey" FOREIGN KEY ("org_id", "tax_rate_id") REFERENCES "tax_rate"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- ---------------------------------------------------------------------------
-- Shared line arithmetic check
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION assert_line_amounts(
  p_quantity numeric, p_unit_price numeric, p_discount_percent numeric,
  p_gross numeric, p_discount numeric, p_net numeric,
  p_tax_percent numeric, p_tax numeric, p_total numeric, p_decimals integer
) RETURNS void AS $$
DECLARE
  g numeric := round(p_quantity * p_unit_price, p_decimals);
  dsc numeric := round(g * p_discount_percent / 100, p_decimals);
  n numeric := g - dsc;
  t numeric := round(n * p_tax_percent / 100, p_decimals);
BEGIN
  IF p_gross <> g OR p_discount <> dsc OR p_net <> n OR p_tax <> t OR p_total <> n + t THEN
    RAISE EXCEPTION 'Line amounts are inconsistent: expected gross %, discount %, net %, tax %, total % (rounded to % decimals)', g, dsc, n, t, n + t, p_decimals;
  END IF;
END;
$$ LANGUAGE plpgsql IMMUTABLE;

-- Same rate the line cites, same organization, same snapshot.
CREATE OR REPLACE FUNCTION assert_tax_snapshot(p_org uuid, p_tax_rate_id uuid, p_tax_code text, p_tax_percent numeric) RETURNS void AS $$
DECLARE
  r record;
BEGIN
  IF p_tax_rate_id IS NULL THEN
    RETURN;
  END IF;
  SELECT code, rate_percent INTO r FROM tax_rate WHERE id = p_tax_rate_id AND org_id = p_org;
  IF NOT FOUND OR r.code <> p_tax_code OR r.rate_percent <> p_tax_percent THEN
    RAISE EXCEPTION 'Line tax snapshot does not match tax rate % (code %, rate % percent)', p_tax_rate_id, r.code, r.rate_percent;
  END IF;
END;
$$ LANGUAGE plpgsql;

-- ---------------------------------------------------------------------------
-- Replace the invoice-line guard: same lifecycle and billing rules as before,
-- with the full discount/tax arithmetic instead of quantity x price only.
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
  PERFORM assert_line_amounts(NEW.quantity, NEW.unit_price, NEW.discount_percent, NEW.gross_amount, NEW.discount_amount,
                              NEW.net_amount, NEW.tax_percent, NEW.tax_amount, NEW.line_total, COALESCE(dec, 2));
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

-- ---------------------------------------------------------------------------
-- Runtime grants (guarded). code and rate_percent are deliberately not updatable.
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON tax_rate TO mops_runtime;
    GRANT UPDATE (name, is_default, is_active, updated_at) ON tax_rate TO mops_runtime;
  END IF;
END
$$;
