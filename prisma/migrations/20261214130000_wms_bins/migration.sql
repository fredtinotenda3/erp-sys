-- Warehouse bins (locations) and a bin sub-ledger. See docs/WAREHOUSE_BINS.md.
--
-- stock_balance / stock_movement (stock-core) stay the single truth of how much of an item a warehouse holds.
-- Bins say WHERE inside the warehouse it sits: bin_movement is an append-only sub-ledger of putaway / move /
-- pick between locations of one warehouse. It never changes warehouse totals. Quantity not yet put away is
-- "unbinned" (on hand - binned), and binned > on hand is shown as a discrepancy, never silently corrected.

CREATE TABLE "warehouse_location" (
  "id"           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "org_id"       UUID NOT NULL,
  "warehouse_id" UUID NOT NULL,
  "code"         TEXT NOT NULL CHECK (code ~ '^[A-Za-z0-9][A-Za-z0-9._/-]{0,39}$'),
  "name"         TEXT,
  "kind"         TEXT NOT NULL DEFAULT 'storage' CHECK (kind IN ('receiving', 'storage', 'picking', 'shipping', 'quarantine')),
  "is_active"    BOOLEAN NOT NULL DEFAULT true,
  "created_by"   UUID,
  "created_at"   TIMESTAMPTZ NOT NULL DEFAULT now(),
  "updated_at"   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "warehouse_location_org_id_id_key" UNIQUE ("org_id", "id"),
  CONSTRAINT "warehouse_location_warehouse_fkey" FOREIGN KEY ("org_id", "warehouse_id") REFERENCES "warehouse"("org_id", "id")
);
-- Codes are unique per organisation so a scanned label identifies one location without naming the warehouse.
CREATE UNIQUE INDEX "warehouse_location_code_key" ON "warehouse_location" ("org_id", upper("code"));
CREATE INDEX "warehouse_location_warehouse_idx" ON "warehouse_location" ("warehouse_id");

CREATE TABLE "bin_movement" (
  "id"                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  "org_id"            UUID NOT NULL,
  "warehouse_id"      UUID NOT NULL,
  "item_id"           UUID NOT NULL,
  "lot_id"            UUID,
  "from_location_id"  UUID,
  "to_location_id"    UUID,
  "quantity"          DECIMAL(14,4) NOT NULL CHECK (quantity > 0),
  "kind"              TEXT NOT NULL CHECK (kind IN ('putaway', 'move', 'pick', 'unbin')),
  "reference"         TEXT,
  "created_by"        UUID,
  "client_request_id" UUID,
  "created_at"        TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT "bin_movement_org_id_id_key" UNIQUE ("org_id", "id"),
  CONSTRAINT "bin_movement_client_request_key" UNIQUE ("org_id", "client_request_id"),
  CONSTRAINT "bin_movement_warehouse_fkey" FOREIGN KEY ("org_id", "warehouse_id") REFERENCES "warehouse"("org_id", "id"),
  CONSTRAINT "bin_movement_item_fkey" FOREIGN KEY ("org_id", "item_id") REFERENCES "item"("org_id", "id"),
  CONSTRAINT "bin_movement_lot_fkey" FOREIGN KEY ("org_id", "lot_id") REFERENCES "material_lot"("org_id", "id"),
  CONSTRAINT "bin_movement_from_fkey" FOREIGN KEY ("org_id", "from_location_id") REFERENCES "warehouse_location"("org_id", "id"),
  CONSTRAINT "bin_movement_to_fkey" FOREIGN KEY ("org_id", "to_location_id") REFERENCES "warehouse_location"("org_id", "id"),
  CONSTRAINT "bin_movement_shape" CHECK (
    (kind = 'putaway' AND from_location_id IS NULL AND to_location_id IS NOT NULL) OR
    (kind = 'move' AND from_location_id IS NOT NULL AND to_location_id IS NOT NULL AND from_location_id <> to_location_id) OR
    (kind IN ('pick', 'unbin') AND from_location_id IS NOT NULL AND to_location_id IS NULL))
);
CREATE INDEX "bin_movement_balance_idx" ON "bin_movement" ("warehouse_id", "item_id");
CREATE INDEX "bin_movement_from_idx" ON "bin_movement" ("from_location_id");
CREATE INDEX "bin_movement_to_idx" ON "bin_movement" ("to_location_id");

-- Locations named on a movement belong to its warehouse; a lot belongs to its item and warehouse.
CREATE OR REPLACE FUNCTION bin_movement_consistent() RETURNS trigger AS $$
DECLARE w UUID;
BEGIN
  IF NEW.from_location_id IS NOT NULL THEN
    SELECT warehouse_id INTO w FROM warehouse_location WHERE id = NEW.from_location_id;
    IF w IS DISTINCT FROM NEW.warehouse_id THEN RAISE EXCEPTION 'The source location is not in this warehouse'; END IF;
  END IF;
  IF NEW.to_location_id IS NOT NULL THEN
    SELECT warehouse_id INTO w FROM warehouse_location WHERE id = NEW.to_location_id AND is_active;
    IF w IS DISTINCT FROM NEW.warehouse_id THEN RAISE EXCEPTION 'The destination location is not an active location of this warehouse'; END IF;
  END IF;
  IF NEW.lot_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM material_lot WHERE id = NEW.lot_id AND item_id = NEW.item_id AND warehouse_id = NEW.warehouse_id) THEN
    RAISE EXCEPTION 'The lot is not this item''s lot in this warehouse';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER bin_movement_consistent BEFORE INSERT ON "bin_movement" FOR EACH ROW EXECUTE FUNCTION bin_movement_consistent();
CREATE TRIGGER bin_movement_append_only BEFORE UPDATE OR DELETE ON "bin_movement" FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

-- A location's warehouse never changes (its history would move with it).
CREATE OR REPLACE FUNCTION warehouse_location_guard() RETURNS trigger AS $$
BEGIN
  IF NEW.warehouse_id <> OLD.warehouse_id OR NEW.org_id <> OLD.org_id THEN RAISE EXCEPTION 'A location can''t move to another warehouse'; END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER warehouse_location_guard BEFORE UPDATE ON "warehouse_location" FOR EACH ROW EXECUTE FUNCTION warehouse_location_guard();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON warehouse_location TO mops_runtime;
    GRANT UPDATE (name, kind, is_active, updated_at) ON warehouse_location TO mops_runtime;
    GRANT SELECT, INSERT ON bin_movement TO mops_runtime;
  END IF;
END $$;
