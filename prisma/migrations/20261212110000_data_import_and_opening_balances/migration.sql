-- Data import (CSV) and opening balances (core, industry-agnostic).
--
-- 1. Opening-balance invoices: what customers owed when the organization started using the system.
--    An opening invoice has NO sales order and its single line has no order line and no item (it bills
--    no goods): a frozen amount, no tax. It is issued with the normal INV- numbering, ages, takes
--    payments, credit notes and refunds like any invoice, and posts Dr Accounts receivable /
--    Cr Opening balance equity. Created only by data import (never by hand).
-- 2. data_import: one immutable record per committed import (kind, rows, who, what was created),
--    keyed by the client request id so a retried upload never imports twice.

ALTER TABLE "invoice" ADD COLUMN "is_opening_balance" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "invoice" ALTER COLUMN "sales_order_id" DROP NOT NULL;
ALTER TABLE "invoice" ADD CONSTRAINT "invoice_opening_has_no_order" CHECK ("is_opening_balance" = ("sales_order_id" IS NULL));
ALTER TABLE "invoice_line" ALTER COLUMN "sales_order_line_id" DROP NOT NULL;
ALTER TABLE "invoice_line" ALTER COLUMN "item_id" DROP NOT NULL;
ALTER TABLE "invoice_line" ADD CONSTRAINT "invoice_line_goods_or_opening" CHECK (("sales_order_line_id" IS NULL) = ("item_id" IS NULL));

-- The order link and the opening flag never change (guard_invoice_change compares the order with <>,
-- which says nothing when one side is NULL).
CREATE OR REPLACE FUNCTION guard_invoice_opening_identity() RETURNS trigger AS $$
BEGIN
  IF NEW.sales_order_id IS DISTINCT FROM OLD.sales_order_id OR NEW.is_opening_balance <> OLD.is_opening_balance THEN
    RAISE EXCEPTION 'An invoice''s sales order and opening-balance flag never change';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_invoice_opening_identity BEFORE UPDATE ON invoice FOR EACH ROW EXECUTE FUNCTION guard_invoice_opening_identity();

-- Invoice lines: as before for goods lines; an opening invoice takes only opening lines (no order line,
-- no item, no tax, no discount) and a goods invoice only goods lines.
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

  SELECT status, currency, sales_order_id, prices_include_tax, is_opening_balance INTO inv FROM invoice WHERE id = COALESCE(NEW.invoice_id, OLD.invoice_id);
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

  IF inv.is_opening_balance THEN
    IF NEW.sales_order_line_id IS NOT NULL OR NEW.tax_rate_id IS NOT NULL OR NEW.tax_percent <> 0 OR NEW.discount_percent <> 0 THEN
      RAISE EXCEPTION 'An opening-balance invoice carries one untaxed amount, not goods';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.sales_order_line_id IS NULL THEN
    RAISE EXCEPTION 'An invoice line bills a shipped sales-order line';
  END IF;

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

CREATE TABLE "data_import" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "file_name" TEXT,
    "row_count" INTEGER NOT NULL,
    "client_request_id" UUID NOT NULL,
    "summary" JSONB NOT NULL,
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "data_import_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "data_import_kind_known" CHECK ("kind" IN ('items', 'customers', 'suppliers', 'opening_stock', 'opening_receivables', 'opening_payables')),
    CONSTRAINT "data_import_rows_positive" CHECK ("row_count" > 0)
);
CREATE UNIQUE INDEX "data_import_org_id_client_request_id_key" ON "data_import"("org_id", "client_request_id");
CREATE INDEX "data_import_org_id_created_at_idx" ON "data_import"("org_id", "created_at");
ALTER TABLE "data_import" ADD CONSTRAINT "data_import_org_id_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
CREATE TRIGGER trg_data_import_immutable BEFORE UPDATE OR DELETE ON data_import FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON data_import TO mops_runtime;
  END IF;
END
$$;
