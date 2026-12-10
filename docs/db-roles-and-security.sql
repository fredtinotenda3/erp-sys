-- ============================================================================
-- Database roles and hardening — run in three stages, in order:
--   STAGE 1 (as a superuser)       — create the two roles, set DB ownership
--   STAGE 2 (as mops_migrator)     — run schema.sql (or, from Phase 1 onward,
--                                     `prisma migrate deploy`) to create all
--                                     schema objects, INCLUDING the
--                                     append-only immutability triggers —
--                                     see the note below, this changed.
--   STAGE 3 (as a superuser)       — grant mops_runtime exactly what it needs
--
-- Exact command sequence is in SETUP_COMMANDS.md. This file documents WHY,
-- and is also what you actually run for stages 1 and 3.
--
-- CHANGED 2026-10-07 (hardening pass — see docs/AUDIT_PHASE0_POSTSETUP.md's
-- "Hardening Addendum" for the full reasoning): the prevent_mutation()
-- function and its four append-only triggers (trg_stock_movement_immutable,
-- trg_audit_log_immutable, trg_exchange_rate_immutable,
-- trg_job_cost_actual_immutable) used to live in this file's old Stage 3,
-- bundled together with the GRANT statements below. They've moved to
-- prisma/migrations/20261007080000_harden_manual_constraints/migration.sql.
--
-- Why they moved: they're pure schema DDL (a function that unconditionally
-- raises on UPDATE/DELETE, and triggers wired to it) with no dependency on
-- any specific role name — they work correctly whether mops_runtime exists
-- yet or not, because they block mutation for EVERY role, including the
-- table owner. That makes them safe and appropriate to manage through the
-- versioned Prisma migration chain, same as any other schema object.
--
-- Why the GRANT statements below did NOT move: they target a specific role
-- name (mops_runtime) that this file itself is responsible for creating.
-- Baking `GRANT ... TO mops_runtime` into a Prisma migration would make
-- `prisma migrate deploy` fail outright on any database where Stage 1
-- hasn't run yet (the role wouldn't exist), and ties the schema-versioning
-- system to an operational/environment detail (the exact runtime role name)
-- that can legitimately differ across environments. Role creation and
-- role-targeted grants stay a manual, deliberate DBA step — see Section 4
-- of the Hardening Addendum for the fuller version of this argument,
-- including why role creation itself (CREATE ROLE) can never move into a
-- migration regardless: it requires a privilege (CREATEROLE, or superuser)
-- that mops_migrator is deliberately never granted.
--
-- NEON NOTE: this file's "run as the postgres superuser" instruction
-- assumes a local PostgreSQL install. On Neon there is no traditional
-- `postgres` superuser login exposed to you — run Stage 1 and Stage 3 as
-- your Neon project's default/owner role instead (the role shown in your
-- Neon console's Connection Details), which has the privileges needed to
-- create roles and grant on its own database. Confirm this empirically
-- rather than assuming it — see the Hardening Addendum's role-verification
-- query.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- STAGE 1 — roles and ownership (run as your Postgres/Neon superuser-
-- equivalent role)
-- ----------------------------------------------------------------------------
-- mops_migrator: owns every object. Used ONLY by `prisma migrate` / manual
--   DDL. Never used by the running application — if this role's credentials
--   leak, the blast radius is "can change schema," not "can read/write data
--   through the app," which is the split that actually matters.
-- mops_runtime: used by the running Next.js app. Gets exactly the DML
--   privileges each table needs, explicitly NOT UPDATE/DELETE on the four
--   immutable tables, and NOT INSERT/UPDATE/DELETE on stock_balance (written
--   only by a trigger, which runs with the privileges of the function's
--   owner regardless of which role's statement fired it).
-- ----------------------------------------------------------------------------

CREATE ROLE mops_migrator WITH LOGIN PASSWORD 'change-me-migrator-password' NOSUPERUSER CREATEDB;
CREATE ROLE mops_runtime  WITH LOGIN PASSWORD 'change-me-runtime-password'  NOSUPERUSER;

-- mops_dev must already exist (docs/SETUP_COMMANDS.md Section 1a creates it
-- owned by postgres; this re-points ownership to the migrator role). On
-- Neon, substitute your actual database name for mops_dev.
ALTER DATABASE mops_dev OWNER TO mops_migrator;
GRANT ALL ON SCHEMA public TO mops_migrator;
GRANT CONNECT ON DATABASE mops_dev TO mops_runtime;
GRANT USAGE ON SCHEMA public TO mops_runtime;

-- ----------------------------------------------------------------------------
-- STAGE 2 — not in this file. Run via `prisma migrate deploy` using
-- MIGRATION_DATABASE_URL (the mops_migrator role) — see SETUP_COMMANDS.md.
-- This now includes the append-only immutability triggers (see the CHANGED
-- note at the top of this file) as well as every other schema object —
-- mops_migrator ends up owning all of it, same as before.
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- STAGE 3 — runtime grants (run as your superuser-equivalent role, AFTER
-- the schema migrations — including the hardening migration — have been
-- applied)
-- ----------------------------------------------------------------------------

-- Stale-grant repair: re-running this stage must leave the runtime role with
-- exactly the privileges below, even if an older run (or a manual fix) gave it
-- more. Harmless on a clean database. (Tables created by later migrations are
-- skipped by the IF EXISTS guards.)
REVOKE INSERT, UPDATE, DELETE ON stock_balance FROM mops_runtime;
REVOKE UPDATE, DELETE ON stock_movement, audit_log, exchange_rate, job_cost_actual FROM mops_runtime;
REVOKE UPDATE, DELETE ON job_cost_actual_line FROM mops_runtime;
-- migration 20261104110000_purchasing_and_receiving
REVOKE UPDATE, DELETE ON goods_receipt, goods_receipt_line FROM mops_runtime;
REVOKE DELETE ON material_lot FROM mops_runtime;
REVOKE UPDATE ON material_lot FROM mops_runtime; -- re-granted column-scoped (status, expiry_date) below

-- Tables mops_runtime may fully read/write (ordinary CRUD, Phase 1 tables
-- plus later-phase tables listed for completeness — grant only the ones
-- that actually exist in your database at the time you run this):
GRANT SELECT, INSERT, UPDATE, DELETE ON
  organization, branch, app_user, user_branch_access, user_session,
  item, bill_of_material, bom_line, customer, sales_order, sales_order_line,
  production_job, material_requirement, labour_record,
  production_stage_template, production_job_stage,
  warehouse, job_cost_estimate,
  password_reset_token, auth_throttle, -- migration 20261031100000_account_security (also grants itself, guarded)
  supplier, -- migration 20261104100000_suppliers (also grants itself, guarded)
  purchase_order, purchase_order_line -- migration 20261104110000_purchasing_and_receiving (also grants itself, guarded)
TO mops_runtime;

-- Production module tables (migration 20261008110000_production_job_foundations
-- also grants these itself, guarded on the role existing).
GRANT SELECT, INSERT, UPDATE ON job_number_counter TO mops_runtime;
GRANT SELECT, INSERT ON job_cost_estimate_line TO mops_runtime;
GRANT SELECT, INSERT ON job_cost_actual_line TO mops_runtime; -- migration 20261008120000
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO mops_runtime;

-- Immutable / append-only tables: SELECT + INSERT only. No UPDATE, no
-- DELETE — enforced twice over, once here via GRANT and independently via
-- the triggers now in the hardening migration, so a future grant mistake
-- alone can't reopen them.
GRANT SELECT, INSERT ON stock_movement, audit_log, exchange_rate, job_cost_actual TO mops_runtime;
-- Phase 2 / 3 append-only tables (migrations 20261015100000 and 20261022100000 also
-- grant these themselves, guarded on the role existing). quality_record is append-only now.
GRANT SELECT, INSERT ON job_cost_adjustment, production_output, production_output_void, quality_record, quality_disposition TO mops_runtime;
-- goods_receipt / goods_receipt_line: append-only (migration 20261104110000_purchasing_and_receiving
-- also grants these themselves, guarded). Enforced twice over, same as the tables above:
-- this GRANT and the trg_goods_receipt(_line)_immutable triggers independently.
GRANT SELECT, INSERT ON goods_receipt, goods_receipt_line TO mops_runtime;
-- material_lot: SELECT + INSERT fully; UPDATE restricted to the two columns that
-- legitimately change after creation. Every other column (quantity_received, every FK)
-- is set once and never updated — enforced at the column-privilege level, not just by
-- service-layer discipline (same migration).
GRANT SELECT, INSERT ON material_lot TO mops_runtime;
GRANT UPDATE (status, expiry_date) ON material_lot TO mops_runtime;

-- stock_balance: SELECT only. It is written exclusively by
-- trg_stock_movement_before_insert, which is declared SECURITY DEFINER (see
-- the hardening migration) so it runs with mops_migrator's (the function
-- owner's) privileges regardless of which role's INSERT on stock_movement
-- fired it. This is load-bearing, not incidental: a plain PL/pgSQL function
-- defaults to SECURITY INVOKER (caller's privileges), and without the
-- SECURITY DEFINER clause every INSERT on stock_movement from mops_runtime
-- fails with "permission denied for table stock_balance" — this was caught
-- by testing as mops_runtime specifically, not as superuser; see
-- ARCHITECTURE.md's Phase 0 Addendum for the full writeup. The application
-- must never have a code path that writes this table directly.
GRANT SELECT ON stock_balance TO mops_runtime;

GRANT SELECT ON job_material_cost_live, job_labour_cost_live TO mops_runtime;
GRANT SELECT ON currency TO mops_runtime; -- reference data; org admins don't edit currency rows directly in V1

-- Invoicing and Accounts Receivable (migration 20261209110000_invoicing_and_receivables,
-- which also grants these itself, guarded). Repeated here so re-running Stage 3 repairs
-- them. Column-scoped UPDATE that INCLUDES updated_at (Prisma's @updatedAt writes it);
-- no UPDATE/DELETE on payment_allocation (append-only), and the guard triggers in that
-- migration refuse any other change regardless of role.
GRANT SELECT, INSERT ON invoice, customer_payment, payment_allocation TO mops_runtime;
GRANT UPDATE (status, issue_date, due_date, invoice_number, customer_reference, notes, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON invoice TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON invoice_line TO mops_runtime; -- draft line replacement only (trigger-guarded)
GRANT UPDATE (status, voided_at, voided_by, void_reason) ON customer_payment TO mops_runtime;

-- Tax, credit notes, stocktakes, reservations, attachments, notifications/approvals and
-- overhead (migrations 20261210090000..20261210150000, which grant these themselves,
-- guarded). Repeated so re-running Stage 3 repairs them. Append-only tables get no UPDATE or
-- DELETE; where UPDATE exists it is column-scoped and trigger-guarded.
-- 20261210090000_tax_and_discounts
GRANT SELECT, INSERT ON tax_rate TO mops_runtime;
GRANT UPDATE (name, is_default, is_active, updated_at) ON tax_rate TO mops_runtime;
-- 20261210100000_credit_notes
GRANT SELECT, INSERT ON credit_note TO mops_runtime;
GRANT UPDATE (status, credit_note_number, issue_date, reason, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON credit_note TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON credit_note_line TO mops_runtime;
-- 20261210110000_stocktakes
GRANT SELECT, INSERT ON stocktake TO mops_runtime;
GRANT UPDATE (status, notes, started_at, started_by, posted_at, posted_by, cancelled_at, cancel_reason, updated_at) ON stocktake TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON stocktake_line TO mops_runtime;
GRANT UPDATE (expected_qty, counted_qty, counted_by, counted_at, unit_cost, unit_cost_currency, adjustment_movement_id) ON stocktake_line TO mops_runtime;
-- 20261210120000_stock_reservations
GRANT SELECT, INSERT ON stock_reservation TO mops_runtime;
GRANT UPDATE (status, released_at, released_by, release_reason) ON stock_reservation TO mops_runtime;
-- 20261210130000_attachments
GRANT SELECT, INSERT ON attachment TO mops_runtime;
GRANT UPDATE (deleted_at, deleted_by, delete_reason) ON attachment TO mops_runtime;
GRANT SELECT, INSERT ON attachment_blob TO mops_runtime;
-- 20261210140000_notifications_and_approvals
GRANT SELECT, INSERT ON notification TO mops_runtime;
GRANT UPDATE (read_at) ON notification TO mops_runtime;
GRANT SELECT, INSERT ON approval_policy TO mops_runtime;
GRANT UPDATE (is_active, min_amount, currency, updated_at) ON approval_policy TO mops_runtime;
GRANT SELECT, INSERT ON approval_request TO mops_runtime;
GRANT UPDATE (status, decided_by, decided_at, decision_note) ON approval_request TO mops_runtime;
-- 20261210150000_overhead_rates
GRANT SELECT, INSERT ON overhead_rate TO mops_runtime;

-- Multi-tax / tax-inclusive, credit-note returns, refunds and credit applications, MRP conversions,
-- email outbox, attachment storage and scanning (migrations 20261211090000..20261211140000, which
-- grant these themselves, guarded). Repeated so re-running Stage 3 repairs them.
-- 20261211090000_inclusive_and_multi_tax
GRANT SELECT, INSERT, DELETE ON invoice_line_tax TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON credit_note_line_tax TO mops_runtime;
GRANT UPDATE (prices_include_tax_default, updated_at) ON organization TO mops_runtime;
-- 20261211100000_credit_note_returns
GRANT SELECT, INSERT ON credit_note_return TO mops_runtime;
GRANT UPDATE (reversal_movement_id, reversal_fg_batch_movement_id, reversed_at) ON credit_note_return TO mops_runtime;
-- 20261211110000_refunds_and_credit_applications
GRANT SELECT, INSERT ON credit_application TO mops_runtime;
GRANT UPDATE (status, reversed_at, reversed_by, reverse_reason) ON credit_application TO mops_runtime;
GRANT SELECT, INSERT ON customer_refund TO mops_runtime;
GRANT UPDATE (status, refund_number, amount, method, refunded_on, reference, notes, recorded_at, recorded_by, voided_at, voided_by, void_reason, updated_at) ON customer_refund TO mops_runtime;
-- 20261211120000_mrp_lead_times_and_conversions
GRANT SELECT, INSERT ON mrp_conversion TO mops_runtime;
-- 20261211130000_email_notifications
GRANT SELECT, INSERT ON email_outbox TO mops_runtime;
GRANT UPDATE (status, attempts, next_attempt_at, claimed_at, sent_at, last_error) ON email_outbox TO mops_runtime;
-- 20261211140000_attachment_object_storage_and_scanning
GRANT UPDATE (storage_backend, storage_key, scan_status, scan_engine, scan_signature, scanned_at) ON attachment TO mops_runtime;
GRANT DELETE ON attachment_blob TO mops_runtime;
-- Accounts payable, general ledger, data import (migrations 20261212090000..20261212110000, which
-- also grant themselves, guarded). Column-scoped UPDATE includes updated_at wherever Prisma writes it.
-- 20261212090000_accounts_payable
GRANT SELECT, INSERT ON supplier_invoice TO mops_runtime;
GRANT UPDATE (status, bill_number, supplier_reference, invoice_date, due_date, notes, posted_at, posted_by, voided_at, voided_by, void_reason, updated_at) ON supplier_invoice TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON supplier_invoice_line TO mops_runtime;
GRANT SELECT, INSERT ON debit_note TO mops_runtime;
GRANT UPDATE (status, debit_note_number, issue_date, reason, supplier_reference, issued_at, issued_by, voided_at, voided_by, void_reason, updated_at) ON debit_note TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON debit_note_line TO mops_runtime;
GRANT SELECT, INSERT ON supplier_payment TO mops_runtime;
GRANT UPDATE (status, payment_number, paid_on, amount, method, reference, notes, recorded_at, recorded_by, voided_at, voided_by, void_reason, updated_at) ON supplier_payment TO mops_runtime;
GRANT SELECT, INSERT ON supplier_payment_allocation TO mops_runtime;
-- 20261212100000_general_ledger (journal_entry / journal_line: INSERT + SELECT only, append-only)
GRANT SELECT, INSERT ON ledger_account TO mops_runtime;
GRANT UPDATE (code, name, type, description, is_active, updated_at) ON ledger_account TO mops_runtime;
GRANT SELECT, INSERT ON journal_entry TO mops_runtime;
GRANT SELECT, INSERT ON journal_line TO mops_runtime;
-- 20261212110000_data_import_and_opening_balances
GRANT SELECT, INSERT ON data_import TO mops_runtime;
-- Bank & cash, requisitions, supplier management, fixed assets, budgets and planned cash items
-- (migrations 20261213090000..20261213130000, which also grant themselves, guarded).
-- 20261213090000_bank_and_cash
GRANT SELECT, INSERT ON bank_account TO mops_runtime;
GRANT UPDATE (name, bank_name, account_reference, branch_id, reconcile_from, is_active, updated_at) ON bank_account TO mops_runtime;
GRANT UPDATE (bank_account_id) ON customer_refund TO mops_runtime;
GRANT UPDATE (bank_account_id) ON supplier_payment TO mops_runtime;
GRANT SELECT, INSERT ON bank_entry TO mops_runtime;
GRANT UPDATE (status, voided_at, voided_by, void_reason) ON bank_entry TO mops_runtime;
GRANT SELECT, INSERT ON bank_statement TO mops_runtime;
GRANT UPDATE (reconciled_at, reconciled_by) ON bank_statement TO mops_runtime;
GRANT SELECT, INSERT ON bank_statement_line TO mops_runtime;
GRANT UPDATE (status, exclude_reason, updated_at) ON bank_statement_line TO mops_runtime;
GRANT SELECT, INSERT ON bank_match TO mops_runtime;
GRANT UPDATE (unmatched_at, unmatched_by) ON bank_match TO mops_runtime;
-- 20261213100000_purchase_requisitions
GRANT SELECT, INSERT ON purchase_requisition TO mops_runtime;
GRANT UPDATE (status, purpose, branch_id, needed_by, submitted_at, decided_by, decided_at, decision_note, cancelled_reason, updated_at) ON purchase_requisition TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON purchase_requisition_line TO mops_runtime;
GRANT SELECT, INSERT ON purchase_requisition_conversion TO mops_runtime;
-- 20261213110000_supplier_management
GRANT SELECT, INSERT ON supplier_review TO mops_runtime;
-- 20261213120000_fixed_assets
GRANT SELECT, INSERT ON fixed_asset TO mops_runtime;
GRANT UPDATE (name, category, description, branch_id, machine_id, status, disposed_on, disposal_proceeds, proceeds_account_id, disposal_note, updated_at) ON fixed_asset TO mops_runtime;
GRANT SELECT, INSERT ON fixed_asset_depreciation TO mops_runtime;
-- 20261213130000_budgets_and_cash_forecast
GRANT SELECT, INSERT, DELETE ON budget TO mops_runtime;
GRANT UPDATE (name, notes, status, approved_by, approved_at, updated_at) ON budget TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON budget_line TO mops_runtime;
GRANT UPDATE (amount) ON budget_line TO mops_runtime;
GRANT SELECT, INSERT ON cash_forecast_item TO mops_runtime;
GRANT UPDATE (description, amount, first_date, recurrence, end_date, is_active, updated_at) ON cash_forecast_item TO mops_runtime;
-- 20261214090000_close_books_cost_centres_payment_runs
GRANT SELECT, INSERT ON ledger_lock TO mops_runtime;
GRANT SELECT, INSERT ON fiscal_year_close TO mops_runtime;
GRANT UPDATE (status, reopened_by, reopened_at, reopen_reason) ON fiscal_year_close TO mops_runtime;
GRANT SELECT, INSERT ON cost_centre TO mops_runtime;
GRANT UPDATE (code, name, branch_id, is_active, updated_at) ON cost_centre TO mops_runtime;
GRANT UPDATE (cost_centre_id) ON supplier_invoice_line TO mops_runtime;
GRANT SELECT, INSERT ON supplier_payment_run TO mops_runtime;
GRANT UPDATE (status, notes, bank_account_id, method, pay_date, approved_by, approved_at, executed_at, cancelled_reason, updated_at) ON supplier_payment_run TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON supplier_payment_run_line TO mops_runtime;
GRANT UPDATE (supplier_payment_id, outcome) ON supplier_payment_run_line TO mops_runtime;
-- 20261214100000_calendar_routing_scheduling
GRANT SELECT, INSERT ON branch_calendar TO mops_runtime;
GRANT UPDATE (time_zone, updated_at) ON branch_calendar TO mops_runtime;
GRANT SELECT, INSERT ON shift TO mops_runtime;
GRANT UPDATE (name, start_minute, end_minute, weekdays, is_active, updated_at) ON shift TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON calendar_exception TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON routing TO mops_runtime;
GRANT UPDATE (status, notes, activated_at, updated_at) ON routing TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON routing_operation TO mops_runtime;
GRANT UPDATE (seq, name, work_centre_id, setup_minutes, run_minutes_per_unit, notes) ON routing_operation TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON production_schedule TO mops_runtime;
GRANT UPDATE (status, published_by, published_at) ON production_schedule TO mops_runtime;
GRANT SELECT, INSERT, DELETE ON schedule_operation TO mops_runtime;
-- 20261214110000_maintenance
GRANT SELECT, INSERT ON maintenance_plan TO mops_runtime;
GRANT UPDATE (name, tasks, interval_days, interval_run_hours, estimated_minutes, start_date, last_done_on, last_done_run_hours, is_active, updated_at) ON maintenance_plan TO mops_runtime;
GRANT SELECT, INSERT ON maintenance_work_order TO mops_runtime;
GRANT UPDATE (priority, title, description, status, due_date, planned_start, planned_end, started_at, completed_at, downtime_record_id, failure_code, root_cause, resolution, labour_minutes, currency, labour_rate_per_hour, contractor_cost, assigned_to, completed_by, cancelled_reason, updated_at) ON maintenance_work_order TO mops_runtime;
GRANT SELECT, INSERT ON maintenance_part_issue TO mops_runtime;
-- 20261214120000_qms
GRANT UPDATE (stage) ON inspection_plan TO mops_runtime;
GRANT SELECT, INSERT ON measuring_instrument TO mops_runtime;
GRANT UPDATE (name, location, interval_days, status, last_calibrated_on, next_due_on, updated_at) ON measuring_instrument TO mops_runtime;
GRANT SELECT, INSERT ON calibration_record TO mops_runtime;
GRANT SELECT, INSERT ON nonconformance TO mops_runtime;
GRANT UPDATE (severity, title, description, status, containment, root_cause, disposition, disposition_note, closed_by, closed_at, cancelled_reason, updated_at) ON nonconformance TO mops_runtime;
GRANT SELECT, INSERT ON capa TO mops_runtime;
GRANT UPDATE (title, description, owner_user_id, due_date, status, action_taken, implemented_by, implemented_at, verification_note, verified_by, verified_at, cancelled_reason, updated_at) ON capa TO mops_runtime;
GRANT SELECT, INSERT ON receipt_inspection TO mops_runtime;
GRANT UPDATE (ncr_id) ON receipt_inspection TO mops_runtime;
GRANT SELECT, INSERT ON receipt_inspection_measurement TO mops_runtime;
-- 20261214130000_wms_bins
GRANT SELECT, INSERT ON warehouse_location TO mops_runtime;
GRANT UPDATE (name, kind, is_active, updated_at) ON warehouse_location TO mops_runtime;
GRANT SELECT, INSERT ON bin_movement TO mops_runtime;

-- ----------------------------------------------------------------------------
-- The append-only immutability triggers (prevent_mutation() and its four
-- attachments on stock_movement, audit_log, exchange_rate, job_cost_actual)
-- used to be here. They now live in
-- prisma/migrations/20261007080000_harden_manual_constraints/migration.sql
-- — see the CHANGED note at the top of this file. They block UPDATE/DELETE
-- regardless of which role is connected, including mops_migrator, unless a
-- migration explicitly disables the trigger first (an intentional,
-- auditable act, not an accident) — that hasn't changed, only where the
-- DDL lives has.
-- ----------------------------------------------------------------------------

-- ----------------------------------------------------------------------------
-- Defense-in-depth note (Phase 1 hardening backlog, not applied by this
-- file): the mandatory `scope: { orgId, branchId? }` discipline threaded
-- through every server/modules/* function is the primary tenant-isolation
-- control (see ARCHITECTURE.md Section 6). Postgres Row-Level Security,
-- keyed on `current_setting('app.current_org_id')`, is worth adding on top
-- of that for the tables Phase 1 actually ships (organization, branch,
-- app_user, user_branch_access, user_session, audit_log) as a second,
-- independent layer — so a bug in one repository function can't leak
-- cross-tenant data even if the mandatory-scope discipline is violated
-- somewhere. Not included here to keep this file's scope to what Phase 0
-- approval covers; revisit when RLS is actually turned on.
-- ----------------------------------------------------------------------------
