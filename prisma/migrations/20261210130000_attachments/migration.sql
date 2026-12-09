-- Attachments: files (documents, drawings, certificates) on business records (core).
-- Metadata in attachment; bytes in attachment_blob (bytea, capped at 10 MiB) behind the
-- service's storage interface, so object storage can replace it later. The file inherits its
-- parent record's visibility (checked by the service). Bytes and metadata never change;
-- removal is a soft delete, stamped once; nothing is deleted.

CREATE TABLE "attachment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "org_id" UUID NOT NULL,
    "entity_type" TEXT NOT NULL,
    "entity_id" UUID NOT NULL,
    "file_name" TEXT NOT NULL,
    "content_type" TEXT NOT NULL,
    "size_bytes" INTEGER NOT NULL,
    "sha256" TEXT NOT NULL,
    "description" TEXT,
    "uploaded_by" UUID,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deleted_at" TIMESTAMP(3),
    "deleted_by" UUID,
    "delete_reason" TEXT,

    CONSTRAINT "attachment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "attachment_entity_type_known" CHECK ("entity_type" IN
      ('invoice', 'credit_note', 'sales_order', 'purchase_order', 'production_job', 'item', 'customer', 'supplier', 'stocktake')),
    CONSTRAINT "attachment_size_range" CHECK ("size_bytes" > 0 AND "size_bytes" <= 10485760),
    CONSTRAINT "attachment_sha256_format" CHECK ("sha256" ~ '^[0-9a-f]{64}$'),
    CONSTRAINT "attachment_file_name_length" CHECK (length("file_name") BETWEEN 1 AND 200),
    CONSTRAINT "attachment_deleted_consistency" CHECK (("deleted_at" IS NULL) = ("delete_reason" IS NULL))
);

CREATE TABLE "attachment_blob" (
    "attachment_id" UUID NOT NULL,
    "org_id" UUID NOT NULL,
    "data" BYTEA NOT NULL,

    CONSTRAINT "attachment_blob_pkey" PRIMARY KEY ("attachment_id"),
    CONSTRAINT "attachment_blob_size" CHECK (octet_length("data") <= 10485760)
);

CREATE UNIQUE INDEX "attachment_org_id_id_key" ON "attachment"("org_id", "id");
CREATE INDEX "attachment_org_id_entity_type_entity_id_idx" ON "attachment"("org_id", "entity_type", "entity_id");
CREATE UNIQUE INDEX "attachment_blob_org_id_attachment_id_key" ON "attachment_blob"("org_id", "attachment_id");
ALTER TABLE "attachment_blob" ADD CONSTRAINT "attachment_blob_org_id_attachment_id_fkey" FOREIGN KEY ("org_id", "attachment_id") REFERENCES "attachment"("org_id", "id") ON DELETE RESTRICT ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION guard_attachment_change() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'DELETE on attachment is not permitted -- remove it (soft delete) instead';
  END IF;
  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'A removed attachment cannot be changed';
  END IF;
  IF NEW.org_id <> OLD.org_id OR NEW.entity_type <> OLD.entity_type OR NEW.entity_id <> OLD.entity_id OR NEW.file_name <> OLD.file_name
     OR NEW.content_type <> OLD.content_type OR NEW.size_bytes <> OLD.size_bytes OR NEW.sha256 <> OLD.sha256
     OR NEW.description IS DISTINCT FROM OLD.description OR NEW.uploaded_by IS DISTINCT FROM OLD.uploaded_by THEN
    RAISE EXCEPTION 'An attachment never changes; only its removal is recorded';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_attachment_guard BEFORE UPDATE OR DELETE ON attachment FOR EACH ROW EXECUTE FUNCTION guard_attachment_change();
CREATE TRIGGER trg_attachment_blob_immutable BEFORE UPDATE OR DELETE ON attachment_blob FOR EACH ROW EXECUTE FUNCTION prevent_mutation();

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT SELECT, INSERT ON attachment TO mops_runtime;
    GRANT UPDATE (deleted_at, deleted_by, delete_reason) ON attachment TO mops_runtime;
    GRANT SELECT, INSERT ON attachment_blob TO mops_runtime;
  END IF;
END
$$;
