-- In-app notifications and simple approvals (core, industry-agnostic).
--
-- approval_policy: per organization and gated action (purchase_order confirm, credit_note issue,
-- stocktake post), optionally only at or above an amount in a currency.
-- approval_request: pending -> approved | rejected | cancelled, decided once. Enforced here:
-- at most one pending request per record; the decider is never the requester (segregation of
-- duties holds even if a service is wrong); nothing is deleted.

CREATE TABLE "notification" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "type" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "body" TEXT,
    "link" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "read_at" TIMESTAMP(3),

    CONSTRAINT "notification_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "notification_link_relative" CHECK ("link" IS NULL OR "link" ~ '^/[^/]')
);
CREATE INDEX "notification_org_id_user_id_read_at_idx" ON "notification"("org_id", "user_id", "read_at");
ALTER TABLE "notification" ADD CONSTRAINT "notification_org_id_user_id_fkey" FOREIGN KEY ("org_id", "user_id") REFERENCES "app_user"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TYPE "ApprovalStatus" AS ENUM ('pending', 'approved', 'rejected', 'cancelled');

CREATE TABLE "approval_policy" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "is_active" BOOLEAN NOT NULL DEFAULT true,
    "min_amount" DECIMAL(14,4),
    "currency" CHAR(3),
    "created_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "approval_policy_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "approval_policy_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake')),
    CONSTRAINT "approval_policy_threshold_pair" CHECK (("min_amount" IS NULL) = ("currency" IS NULL) AND ("min_amount" IS NULL OR "min_amount" >= 0)),
    CONSTRAINT "approval_policy_stocktake_no_amount" CHECK ("entity_type" <> 'stocktake' OR "min_amount" IS NULL)
);
CREATE UNIQUE INDEX "approval_policy_org_id_entity_type_key" ON "approval_policy"("org_id", "entity_type");
ALTER TABLE "approval_policy" ADD CONSTRAINT "approval_policy_currency_fkey" FOREIGN KEY ("currency") REFERENCES "currency"("code") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE TABLE "approval_request" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "branch_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "status" "ApprovalStatus" NOT NULL DEFAULT 'pending',
    "amount" DECIMAL(14,4),
    "currency" CHAR(3),
    "summary" TEXT NOT NULL,
    "requested_by" UUID NOT NULL,
    "requested_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "decided_by" UUID,
    "decided_at" TIMESTAMP(3),
    "decision_note" TEXT,

    CONSTRAINT "approval_request_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "approval_request_entity_type_known" CHECK ("entity_type" IN ('purchase_order', 'credit_note', 'stocktake')),
    CONSTRAINT "approval_request_decided_consistency" CHECK (("status" = 'pending') = ("decided_at" IS NULL)),
    CONSTRAINT "approval_request_not_self_approved" CHECK ("status" NOT IN ('approved', 'rejected') OR ("decided_by" IS NOT NULL AND "decided_by" <> "requested_by"))
);
CREATE UNIQUE INDEX "approval_request_org_id_id_key" ON "approval_request"("org_id", "id");
CREATE INDEX "approval_request_org_id_entity_type_entity_id_idx" ON "approval_request"("org_id", "entity_type", "entity_id");
CREATE INDEX "approval_request_org_id_status_idx" ON "approval_request"("org_id", "status");
CREATE UNIQUE INDEX "approval_request_one_pending" ON "approval_request"("org_id", "entity_type", "entity_id") WHERE "status" = 'pending';
ALTER TABLE "approval_request" ADD CONSTRAINT "approval_request_org_id_branch_id_fkey" FOREIGN KEY ("org_id", "branch_id") REFERENCES "branch"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_approval_request_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on approval_request is not permitted';
  END IF;
  IF OLD.status <> 'pending' THEN
    RAISE EXCEPTION 'A decided approval request cannot be changed';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.branch_id <> OLD.branch_id OR NEW.entity_type <> OLD.entity_type OR NEW.entity_id <> OLD.entity_id
     OR NEW.amount IS DISTINCT FROM OLD.amount OR NEW.currency IS DISTINCT FROM OLD.currency OR NEW.summary <> OLD.summary
     OR NEW.requested_by <> OLD.requested_by OR NEW.requested_at <> OLD.requested_at THEN
    RAISE EXCEPTION 'Deciding an approval request may only set its decision';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_approval_request_guard BEFORE UPDATE OR DELETE ON approval_request FOR EACH ROW EXECUTE FUNCTION guard_approval_request_change();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON notification TO mops_runtime;
    GRANT UPDATE (read_at) ON notification TO mops_runtime;
    GRANT SELECT, INSERT ON approval_policy TO mops_runtime;
    GRANT UPDATE (is_active, min_amount, currency, updated_at) ON approval_policy TO mops_runtime;
    GRANT SELECT, INSERT ON approval_request TO mops_runtime;
    GRANT UPDATE (status, decided_by, decided_at, decision_note) ON approval_request TO mops_runtime;
  END IF;
END
$$;
