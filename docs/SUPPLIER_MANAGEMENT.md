# Supplier management

Core. Code: `src/server/modules/suppliers/supplier-performance-service.ts`. Schema: migration
`20261213110000_supplier_management`. Tests: `src/server/modules/purchasing/__tests__/requisitions.test.ts` (supplier
section). Screen: `/suppliers/[id]/performance`. API: `/api/v1/suppliers/[id]/reviews`, `/api/v1/suppliers/[id]/scorecard`.

## Qualification and risk
- `supplier.qualification_status`: **unassessed** (every supplier until reviewed), approved, conditional, blocked;
  `risk_level`: low / medium / high / not assessed.
- Changed **only by recording a review** (`supplier:evaluate`: Owner, Operations, Finance): date, qualification, risk,
  optional 1–5 scores for quality, delivery and service, and findings (required). Reviews are append-only; the **latest
  review date** decides the standing, so back-dated reviews are history. A direct update of the columns is refused by the
  database.
- **Blocked** = no new purchase orders, no PO confirmation, no standalone bills (service + database). Bills against
  purchase orders placed before the block and payments of what is owed still go through.

## Scorecard (computed on request, nothing stored)
For a period (default: the last 12 months), branch-scoped. Each measure states its basis; with no data it says so
(null), never 0.

| Measure | Definition |
|---|---|
| On-time delivery | receipts dated on or before their PO's requested delivery date ÷ receipts against dated POs |
| Acceptance | accepted quantity ÷ received quantity |
| Lead time | days from PO confirmation (audit trail) to its first receipt: average, shortest, longest |
| Spend | posted, non-void bills by currency (before tax), less issued debit notes |
| Prices | per item and currency: last, lowest, highest billed unit price |

## Known limits
- No supplier certificates / document expiry tracking (use attachments), no approved-supplier-per-item list.
- No weighted overall score; the measures are shown side by side.
