-- Stable line order for purchase and sales orders.
--
-- Both tables had no sequence column, and every read ordered lines by their
-- random UUID, so a document's lines appeared in an arbitrary order that could
-- differ from the order they were entered in. Documents (and the invoices
-- built from sales orders) must list lines in a stable, meaningful order.
--
-- Additive: the column is added nullable, backfilled deterministically for
-- existing rows (by id, the order they were previously displayed in), then
-- made NOT NULL. New rows get 1..n from the service in entry order.
ALTER TABLE purchase_order_line ADD COLUMN line_no INTEGER;
UPDATE purchase_order_line l SET line_no = r.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY po_id ORDER BY id) AS rn FROM purchase_order_line) r
 WHERE r.id = l.id;
ALTER TABLE purchase_order_line ALTER COLUMN line_no SET NOT NULL;
ALTER TABLE purchase_order_line ADD CONSTRAINT purchase_order_line_line_no_positive CHECK (line_no > 0);
CREATE UNIQUE INDEX "purchase_order_line_po_id_line_no_key" ON purchase_order_line (po_id, line_no);

ALTER TABLE sales_order_line ADD COLUMN line_no INTEGER;
UPDATE sales_order_line l SET line_no = r.rn
  FROM (SELECT id, row_number() OVER (PARTITION BY sales_order_id ORDER BY id) AS rn FROM sales_order_line) r
 WHERE r.id = l.id;
ALTER TABLE sales_order_line ALTER COLUMN line_no SET NOT NULL;
ALTER TABLE sales_order_line ADD CONSTRAINT sales_order_line_line_no_positive CHECK (line_no > 0);
CREATE UNIQUE INDEX "sales_order_line_sales_order_id_line_no_key" ON sales_order_line (sales_order_id, line_no);
