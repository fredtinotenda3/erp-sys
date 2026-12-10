-- Credit notes that bring goods back into stock (core).
--
-- A credit-note line may be marked "returned to stock". When the credit note is ISSUED, the line's
-- quantity goes back into the finished-goods batches it was dispatched from (latest dispatch first),
-- in those batches' warehouses, at the unit cost the goods left at -- one customer_return stock
-- movement + one customer_return batch movement per batch, recorded in credit_note_return.
-- Voiding an issued credit note takes the same quantities out again (an adjustment, refused if the
-- goods have since been used: the ledger never goes negative).
--
-- Enum values are added with plain ADD VALUE: nothing in this file inserts them, and checks compare
-- ::text so no new value is "used" in the transaction that adds it.

ALTER TYPE "MovementType" ADD VALUE IF NOT EXISTS 'customer_return';
ALTER TYPE "FgBatchMovementType" ADD VALUE IF NOT EXISTS 'customer_return';
ALTER TYPE "ReferenceType" ADD VALUE IF NOT EXISTS 'credit_note';

ALTER TABLE "fg_batch_movement" DROP CONSTRAINT "fg_batch_movement_sign";
ALTER TABLE "fg_batch_movement" ADD CONSTRAINT "fg_batch_movement_sign" CHECK (
  ("type"::text IN ('transfer_out', 'dispatch') AND "quantity" < 0) OR
  ("type"::text = 'customer_return' AND "quantity" > 0) OR
  ("type"::text = 'adjustment' AND "quantity" <> 0)
);

ALTER TABLE "credit_note_line" ADD COLUMN "return_to_stock" BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE "credit_note_return" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "credit_note_id" UUID NOT NULL,
    "credit_note_line_id" UUID NOT NULL,
    "dispatch_batch_allocation_id" UUID NOT NULL,
    "batch_id" UUID NOT NULL,
    "warehouse_id" UUID NOT NULL,
    "quantity" DECIMAL(14,4) NOT NULL,
    "unit_cost" DECIMAL(14,4) NOT NULL,
    "currency" CHAR(3) NOT NULL,
    "stock_movement_id" UUID NOT NULL,
    "fg_batch_movement_id" UUID NOT NULL,
    -- Set once, when the credit note is voided and the goods are taken back out.
    "reversal_movement_id" UUID,
    "reversal_fg_batch_movement_id" UUID,
    "reversed_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "credit_note_return_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "credit_note_return_qty_positive" CHECK ("quantity" > 0),
    CONSTRAINT "credit_note_return_reversal_complete" CHECK (
      ("reversal_movement_id" IS NULL) = ("reversed_at" IS NULL) AND ("reversal_movement_id" IS NULL) = ("reversal_fg_batch_movement_id" IS NULL))
);
CREATE INDEX "credit_note_return_credit_note_idx" ON "credit_note_return"("credit_note_id");
CREATE INDEX "credit_note_return_allocation_idx" ON "credit_note_return"("dispatch_batch_allocation_id");
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_org_fkey" FOREIGN KEY ("org_id") REFERENCES "organization"("id") ON DELETE RESTRICT;
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_cn_fkey" FOREIGN KEY ("org_id", "credit_note_id") REFERENCES "credit_note"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_line_fkey" FOREIGN KEY ("org_id", "credit_note_line_id") REFERENCES "credit_note_line"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_alloc_fkey" FOREIGN KEY ("dispatch_batch_allocation_id") REFERENCES "dispatch_batch_allocation"("id") ON DELETE RESTRICT;
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_movement_fkey" FOREIGN KEY ("stock_movement_id") REFERENCES "stock_movement"("id") ON DELETE RESTRICT;
ALTER TABLE "credit_note_return" ADD CONSTRAINT "credit_note_return_reversal_fkey" FOREIGN KEY ("reversal_movement_id") REFERENCES "stock_movement"("id") ON DELETE RESTRICT;

-- Append-only except the one-time reversal; never more back than was dispatched from an allocation.
CREATE OR REPLACE FUNCTION guard_credit_note_return() RETURNS trigger AS $$
DECLARE
  alloc_qty numeric;
  already numeric;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on credit_note_return is not permitted';
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.reversal_movement_id IS NOT NULL
       OR (to_jsonb(NEW) - 'reversal_movement_id' - 'reversal_fg_batch_movement_id' - 'reversed_at')
          <> (to_jsonb(OLD) - 'reversal_movement_id' - 'reversal_fg_batch_movement_id' - 'reversed_at') THEN
      RAISE EXCEPTION 'A credit-note return can only be reversed, once';
    END IF;
    RETURN NEW;
  END IF;
  -- Serialise returns against one allocation. An advisory lock, not FOR UPDATE: the runtime role has
  -- (correctly) no UPDATE privilege on dispatch_batch_allocation.
  PERFORM pg_advisory_xact_lock(hashtext('credit_note_return:' || NEW.dispatch_batch_allocation_id::text));
  SELECT quantity INTO alloc_qty FROM dispatch_batch_allocation WHERE id = NEW.dispatch_batch_allocation_id;
  SELECT COALESCE(sum(quantity), 0) INTO already FROM credit_note_return
   WHERE dispatch_batch_allocation_id = NEW.dispatch_batch_allocation_id AND reversal_movement_id IS NULL;
  IF already + NEW.quantity > alloc_qty THEN
    RAISE EXCEPTION 'Returning % more would exceed the % dispatched from that batch (% already returned)', NEW.quantity, alloc_qty, already;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_credit_note_return_guard BEFORE INSERT OR UPDATE OR DELETE ON credit_note_return FOR EACH ROW EXECUTE FUNCTION guard_credit_note_return();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON credit_note_return TO mops_runtime;
    GRANT UPDATE (reversal_movement_id, reversal_fg_batch_movement_id, reversed_at) ON credit_note_return TO mops_runtime;
  END IF;
END
$$;
