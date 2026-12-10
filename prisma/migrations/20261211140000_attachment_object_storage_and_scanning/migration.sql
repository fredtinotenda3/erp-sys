-- Attachments in S3-compatible object storage, and a virus-scanning hook (core).
--
-- storage_backend says where a file's bytes live: 'postgres' (attachment_blob, the original store)
-- or 's3' (object key storage_key in the configured bucket). New uploads go to the backend the
-- deployment configures; existing rows keep working wherever they are, and can be moved from
-- postgres to s3 once (the blob row is then deleted -- only after the move is recorded).
-- scan_status: 'not_scanned' (no scanner configured), 'clean', 'infected', 'error' (scanner
-- unreachable). Infected uploads are refused and never stored; a later rescan may mark an existing
-- file infected, after which it can't be downloaded. Everything else about an attachment still
-- never changes.

ALTER TABLE "attachment" ADD COLUMN "storage_backend" TEXT NOT NULL DEFAULT 'postgres';
ALTER TABLE "attachment" ADD COLUMN "storage_key" TEXT;
ALTER TABLE "attachment" ADD COLUMN "scan_status" TEXT NOT NULL DEFAULT 'not_scanned';
ALTER TABLE "attachment" ADD COLUMN "scan_engine" TEXT;
ALTER TABLE "attachment" ADD COLUMN "scan_signature" TEXT;
ALTER TABLE "attachment" ADD COLUMN "scanned_at" TIMESTAMP(3);
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_storage_backend_known" CHECK ("storage_backend" IN ('postgres', 's3'));
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_storage_key_when_s3" CHECK (("storage_backend" = 's3') = ("storage_key" IS NOT NULL));
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_scan_status_known" CHECK ("scan_status" IN ('not_scanned', 'clean', 'infected', 'error'));
ALTER TABLE "attachment" ADD CONSTRAINT "attachment_scan_fields" CHECK (
  ("scan_status" = 'not_scanned') = ("scanned_at" IS NULL) AND ("scan_status" = 'infected') = ("scan_signature" IS NOT NULL));
CREATE INDEX "attachment_scan_status_idx" ON "attachment"("scan_status") WHERE "scan_status" IN ('not_scanned', 'error');
CREATE INDEX "attachment_postgres_backend_idx" ON "attachment"("created_at") WHERE "storage_backend" = 'postgres';

CREATE OR REPLACE FUNCTION guard_attachment_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on attachment is not permitted -- remove it (soft delete) instead';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.entity_type <> OLD.entity_type OR NEW.entity_id <> OLD.entity_id OR NEW.file_name <> OLD.file_name
     OR NEW.content_type <> OLD.content_type OR NEW.size_bytes <> OLD.size_bytes OR NEW.sha256 <> OLD.sha256
     OR NEW.description IS DISTINCT FROM OLD.description OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by THEN
    RAISE EXCEPTION 'An attachment never changes; only its removal is recorded';
  END IF;
  -- Storage: postgres -> s3 once; an object key never changes.
  IF NEW.storage_backend <> OLD.storage_backend AND NOT (OLD.storage_backend = 'postgres' AND NEW.storage_backend = 's3') THEN
    RAISE EXCEPTION 'An attachment can only move from database storage to object storage';
  END IF;
  IF OLD.storage_key IS NOT NULL AND NEW.storage_key IS DISTINCT FROM OLD.storage_key THEN
    RAISE EXCEPTION 'An attachment''s object key never changes';
  END IF;
  -- Scan results: only an unscanned (or scanner-error) file gets a new verdict.
  IF (NEW.scan_status, NEW.scan_engine, NEW.scan_signature, NEW.scanned_at) IS DISTINCT FROM (OLD.scan_status, OLD.scan_engine, OLD.scan_signature, OLD.scanned_at)
     AND OLD.scan_status NOT IN ('not_scanned', 'error') THEN
    RAISE EXCEPTION 'A % attachment''s scan verdict is final', OLD.scan_status;
  END IF;
  IF OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.delete_reason IS DISTINCT FROM OLD.delete_reason) THEN
    RAISE EXCEPTION 'A removed attachment cannot be changed';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- A blob may be deleted only once its attachment lives in object storage.
DROP TRIGGER trg_attachment_blob_immutable ON attachment_blob;
CREATE OR REPLACE FUNCTION guard_attachment_blob() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'An attachment''s bytes never change';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM attachment WHERE id = OLD.attachment_id AND storage_backend = 's3') THEN
    RAISE EXCEPTION 'An attachment''s bytes can only be deleted after they have moved to object storage';
  END IF;
  RETURN OLD;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_attachment_blob_guard BEFORE UPDATE OR DELETE ON attachment_blob FOR EACH ROW EXECUTE FUNCTION guard_attachment_blob();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT UPDATE (storage_backend, storage_key, scan_status, scan_engine, scan_signature, scanned_at) ON attachment TO mops_runtime;
    GRANT DELETE ON attachment_blob TO mops_runtime;
  END IF;
END
$$;
