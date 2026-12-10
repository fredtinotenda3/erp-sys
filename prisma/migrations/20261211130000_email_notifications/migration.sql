-- Email notifications (core): a transactional outbox.
--
-- Every in-app notification for a user who wants email (app_user.email_notifications, default on)
-- queues one email_outbox row IN THE SAME TRANSACTION as the event, so an email is never sent for
-- something that rolled back, and never lost for something that committed. A dispatcher
-- (POST /api/v1/internal/email/dispatch, run by cron) claims due rows with FOR UPDATE SKIP LOCKED,
-- sends them over SMTP, and records the outcome; failures retry with backoff, then stop as
-- 'failed'. Address, subject and body never change once queued.

ALTER TABLE "app_user" ADD COLUMN "email_notifications" BOOLEAN NOT NULL DEFAULT true;

CREATE TYPE "EmailOutboxStatus" AS ENUM ('pending', 'sending', 'sent', 'failed');

CREATE TABLE "email_outbox" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "notification_id" UUID,
    "to_address" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "body" TEXT NOT NULL,
    "status" "EmailOutboxStatus" NOT NULL DEFAULT 'pending',
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "next_attempt_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claimed_at" TIMESTAMP(3),
    "sent_at" TIMESTAMP(3),
    "last_error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "email_outbox_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "email_outbox_subject_one_line" CHECK ("subject" !~ '[\r\n]' AND length("subject") <= 200),
    CONSTRAINT "email_outbox_attempts_range" CHECK ("attempts" >= 0 AND "attempts" <= 20),
    CONSTRAINT "email_outbox_sent_at" CHECK (("status" = 'sent') = ("sent_at" IS NOT NULL))
);
CREATE INDEX "email_outbox_due_idx" ON "email_outbox"("status", "next_attempt_at");
CREATE INDEX "email_outbox_org_id_created_at_idx" ON "email_outbox"("org_id", "created_at");
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_user_fkey" FOREIGN KEY ("org_id", "user_id") REFERENCES "app_user"("org_id", "id") ON DELETE RESTRICT;
ALTER TABLE "email_outbox" ADD CONSTRAINT "email_outbox_notification_fkey" FOREIGN KEY ("notification_id") REFERENCES "notification"("id") ON DELETE SET NULL;

CREATE OR REPLACE FUNCTION guard_email_outbox() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on email_outbox is not permitted';
  END IF;
  IF NEW.to_address <> OLD.to_address OR NEW.subject <> OLD.subject OR NEW.body <> OLD.body
     OR NEW.org_id <> OLD.org_id OR NEW.user_id <> OLD.user_id OR NEW.created_at <> OLD.created_at THEN
    RAISE EXCEPTION 'A queued email''s recipient and content never change';
  END IF;
  IF OLD.status IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'A % email is final', OLD.status;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_email_outbox_guard BEFORE UPDATE OR DELETE ON email_outbox FOR EACH ROW EXECUTE FUNCTION guard_email_outbox();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON email_outbox TO mops_runtime;
    GRANT UPDATE (status, attempts, next_attempt_at, claimed_at, sent_at, last_error) ON email_outbox TO mops_runtime;
  END IF;
END
$$;
