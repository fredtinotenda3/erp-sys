-- Fix: column-level UPDATE grants that were narrower than what the
-- application actually writes. Additive and idempotent (GRANT is a no-op
-- when already held); no schema change.
--
-- Found by running the backend suite against a local database where
-- mops_runtime genuinely is least-privilege (docs/TESTING.md): against a
-- database where the runtime URL uses the owner role, these statements
-- succeed and the defect is invisible, but in a correctly configured
-- production every edit below fails with 42501 "permission denied".
--
--  1. Prisma's @updatedAt sets updated_at on every UPDATE. Five tables were
--     granted column-scoped UPDATE without it, so every edit to a mould,
--     corrective action, or plastics attribute/spec/process record failed.
--  2. closeDowntime (machine-service.ts) appends the closing notes to
--     machine_downtime_record.reason, which was not in that table's grant.
--
-- Deliberately still column-scoped: no table here gains UPDATE on its
-- identity, org, branch, or lineage columns.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'mops_runtime') THEN
    GRANT UPDATE (updated_at) ON mould TO mops_runtime;
    GRANT UPDATE (updated_at) ON corrective_action TO mops_runtime;
    GRANT UPDATE (updated_at) ON plastics_material_attributes TO mops_runtime;
    GRANT UPDATE (updated_at) ON plastics_product_spec TO mops_runtime;
    GRANT UPDATE (updated_at) ON plastics_process_detail TO mops_runtime;
    GRANT UPDATE (reason) ON machine_downtime_record TO mops_runtime;
  END IF;
END
$$;
