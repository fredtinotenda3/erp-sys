# Operis — product direction (read before planning or writing code)

Set by the product owner, 2026-12-09. Binding for every change to this repository.

## What Operis is
Operis (repo `erp-sys`) is a **general manufacturing operations platform for small and medium
manufacturers**. It is **not** a plastics-only or Zimbabwe-only product. Plastics is the first, and
currently the only fully implemented, industry vertical. Other verticals stay optional and thin.

## Core principles to protect
- The core stays **industry-agnostic**: stock ledger, production jobs, BOM, costing, quality,
  multi-currency, branch isolation, immutable ledgers, invoicing/AR.
- **No vertical logic in general services.** Plastics (or any future vertical) code lives in its own
  profile-gated services and 1:1 extension tables; the core never imports it.
- **Never fabricate data.** Unknown cost = `null` / "unavailable", never `0`. No implicit currency
  conversion. Derived states (balances, payment state, WIP) are computed, never stored as a second truth.
- **Layering.** Thin API routes → services that own authz, scoping, validation, transactions and audit.
- **Ledgers are append-only.** All stock movements go through `src/server/modules/inventory/stock-core.ts`.
  Corrections are new rows (offsets, voids, adjustments), never edits.

## Priority order
1. **Highest — what every manufacturer needs**
   1. Invoicing + basic Accounts Receivable — **done 2026-12-09** (`src/server/modules/receivables/`, `docs/RECEIVABLES.md`)
   2. Tax and discounts — done 2026-12-10/11
   3. Stocktakes / cycle counts — done 2026-12-10
   4. Stock reservations (against sales orders and jobs) — done 2026-12-10 (hard 2026-12-11)
2. **Next:** attachments / document storage; simple notifications and approval workflows; basic
   overhead allocation; material requirements planning (MRP) — all done 2026-12-10/11.
   **Enterprise completeness (Phase A, 2026-12-12):** accounts payable (`docs/ACCOUNTS_PAYABLE.md`), general-ledger
   foundation (`docs/GENERAL_LEDGER.md`), invoiced-revenue profitability, data import (`docs/DATA_IMPORT.md`) — done.
   **Enterprise completeness (Phase B, 2026-12-13):** bank & cash management with statement import and reconciliation
   (`docs/BANK_AND_CASH.md`), purchase requisitions (`docs/PURCHASE_REQUISITIONS.md`), supplier management
   (`docs/SUPPLIER_MANAGEMENT.md`), fixed assets with depreciation (`docs/FIXED_ASSETS.md`), budgets
   (`docs/BUDGETS.md`), cash-flow forecast (`docs/CASH_FLOW.md`) — done. All of it posts through, or reads from, the one
   GL posting model: no finance screen keeps a second set of numbers.
   **Operations depth (Phase C, 2026-12-14):** payment runs, periods and year-end close, cost centres and department
   budgets (finance); production calendar, routings and the finite scheduler (`docs/SCHEDULING.md`); preventive
   maintenance (`docs/MAINTENANCE.md`); quality management — inspection stages, NCR, CAPA, SPC, calibration
   (`docs/QUALITY_MANAGEMENT.md`); OEE and live monitoring (`docs/OEE_MONITORING.md`); warehouse bins and barcode
   scanning (`docs/WAREHOUSE_BINS.md`) — done.
3. **Lower:** perpetual-inventory GL postings, FX revaluation, automatic rescheduling on events, bin capacity and
   wave picking; additional industry verticals (only on clear demand).

## Industry profiles
- Keep the existing compile-time registry (`src/server/modules/industry/profile-registry.ts`).
- A new vertical = thin 1:1 extension tables + profile-gated services + terminology overrides.
- **Do not implement new verticals before the core gaps above are closed.**
- When suggesting features, writing code or planning work, prefer strengthening the general core over
  expanding verticals.
