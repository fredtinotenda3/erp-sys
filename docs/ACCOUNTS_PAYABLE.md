# Accounts Payable

Core, industry-agnostic. Code: `src/server/modules/payables/`. Schema: migration `20261212090000_accounts_payable`.
Tests: `src/server/modules/payables/__tests__/payables.test.ts`. It mirrors Receivables (`RECEIVABLES.md`) document for document.

## Flow

```
Purchase order ──goods receipt (accepted qty)──► Draft bill ──post──► Posted bill (BILL-000001) ──► AP aging
   or a standalone bill (services, freight, utilities)                    ▲            │
Supplier payment: draft ──(approval)──► recorded (PAY-000001) ──allocate──┘            ▼
                                                                Debit note (DN-000001): reduces the bill
```

## Rules (and where each is enforced)

| Rule | Service | Database |
|---|---|---|
| Bill from a PO only what was **accepted** at goods receipt: Σ billed (draft + posted) ≤ Σ accepted, per PO line | per-PO advisory lock | `trg_supplier_invoice_line_guard` (same lock) |
| A PO bill has the PO's supplier, branch and currency; its PO lines bill the PO line's item | `createBillDraft` | `trg_supplier_invoice_header`, line guard |
| The supplier's invoice number is required and unique per supplier among non-void bills (duplicate-bill guard, case-insensitive) | `assertReferenceFree` | partial unique index `supplier_invoice_supplier_reference_live_key` |
| The price is the supplier's (may differ from the PO; the bill shows the PO price beside it — never "corrected") | — | — |
| Line arithmetic (exclusive or inclusive tax, one tax per line, discount %) frozen and verified | `computeTaxedLine` | `assert_single_tax_line` |
| A line has **no tax unless one is chosen** (the supplier's invoice states it; the sales default is never assumed) | `buildLines` | — |
| `draft → posted → void`; posting needs the invoice date (not in the future) and the due date (never defaulted) | `postBill` | CHECKs, `trg_supplier_invoice_guard` |
| Posted bills and lines never change; nothing is deleted | — | guards, no DELETE grant |
| Can't void a bill with live payment allocations or non-void debit notes | `voidBill` | `trg_supplier_invoice_guard` |
| Debit note: one posted bill; each line credits a bill line's quantity at its price or lower, with its discount and tax; Σ per bill line ≤ line total | `buildLines` (bill lock) | `trg_debit_note_line_guard` |
| Supplier payment `draft → recorded → void`; recorded amounts never change | service | `trg_supplier_payment_guard` |
| Allocations: recorded payment → posted bill, same supplier/branch/currency, ≤ payment unallocated, ≤ bill balance; append-only | `writeAllocations` (row locks) | `trg_supplier_payment_allocation_valid`, `prevent_mutation` |
| Balance = total − issued debit notes − allocations of recorded payments (SQL `supplier_invoice_balance`); negative = the supplier owes us | `billAmountsOf` | function |
| Idempotent creates (`clientRequestId`): 201 → 200 `replayed` → 409 | all creates | unique `(org_id, client_request_id)` |
| Every commit posts to the general ledger in the same transaction (`GENERAL_LEDGER.md`) | `postLedgerForDocument` | unique source key |

## Approvals
Two optional gates (Settings → Approval rules): **posting a bill** (`supplier_invoice`) and **recording a supplier
payment** (`supplier_payment`), with the usual one-currency threshold; the approved amount must equal the document's.

## Permissions

| Capability | Owner | Ops manager | Finance | Others |
|---|---|---|---|---|
| `payable:read` (bills, debit notes, payments, AP aging) | ✓ | ✓ | ✓ | — |
| `bill:create`, `debit_note:create` (drafts) | ✓ | ✓ | ✓ | — |
| `bill:post`, `bill:void`, `debit_note:issue`, `debit_note:void` | ✓ | — | ✓ | — |
| `supplier_payment:record` (draft, record, allocate), `supplier_payment:void` | ✓ | — | ✓ | — |

## Reports
- **AP aging** (`/payables/aging`, `GET /api/v1/reports/ap-aging`): owed by supplier and currency, by days past due,
  as of any date; advances (unallocated payments, over-debited bills) beside the buckets, never netted.
- **Supplier account** (`GET /api/v1/suppliers/:id/account`): open bills and unallocated payments, per currency.

## API

| Method | Path | |
|---|---|---|
| GET / POST | `/api/v1/payables/bills` | list (`status, supplierId, purchaseOrderId, branchId, currency, open, overdue, search`), create draft |
| GET / PATCH | `/api/v1/payables/bills/:id` | read; edit a draft |
| POST | `/api/v1/payables/bills/:id/post` | `{ invoiceDate?, dueDate? }` |
| POST | `/api/v1/payables/bills/:id/void` | `{ reason }` |
| GET | `/api/v1/purchase-orders/:id/billable` | per PO line: ordered / accepted / billed / billable |
| GET | `/api/v1/payables/bills/:id/debitable-lines` | |
| GET / POST | `/api/v1/payables/debit-notes` | list, create draft |
| GET / PATCH | `/api/v1/payables/debit-notes/:id` | |
| POST | `/api/v1/payables/debit-notes/:id/issue`, `/void` | |
| GET / POST | `/api/v1/payables/payments` | list (`status, supplierId, unallocated`), create draft |
| GET / PATCH | `/api/v1/payables/payments/:id` | |
| POST | `/api/v1/payables/payments/:id/record` | `{ paidOn?, allocations? }` — 409 `APPROVAL_REQUIRED` when gated |
| POST | `/api/v1/payables/payments/:id/allocations` | `{ clientRequestId, supplierInvoiceId, amount }` |
| POST | `/api/v1/payables/payments/:id/void` | `{ reason }` — releases every allocation |
| GET | `/api/v1/reports/ap-aging`, `/api/v1/suppliers/:id/account` | |

## Known limits (deliberate)
- **One tax per bill line** (receivables allow several). Multi-rate supplier lines: split them into lines.
- **Debit notes are financial only**: goods sent back to a supplier leave stock through a stock adjustment.
- **No supplier refunds**: money a supplier owes us (over-debited bill, unused advance) is shown, not settled.
- **No partial un-allocation**: to move money between bills, void the payment and record it again.
- **No cross-currency settlement**, no withholding tax, no payment runs/batches, no bank file export.
- Payments record money paid by other means; Operis does not move money.
- Dates are UTC calendar dates.

## Bank account on payments (2026-12-13)
Payments and refunds can name the **bank or cash account** the money went through (optional; same currency only — service and database). The ledger posting then uses that account's ledger account instead of the system Cash / Bank account, and the payment appears in that account's cashbook and can be matched on its bank statement. See `docs/BANK_AND_CASH.md`.

## Payment runs (2026-12-14)
Code: `payables/payment-run-service.ts`. Migration `20261214090000_close_books_cost_centres_payment_runs`. Screens:
`/payables/payment-runs/**`. API: `/api/v1/payables/payment-runs/**`.

- **Propose**: open bills of a branch in one currency, due by a date, with what is still payable on each after other
  live runs' holds. **Create** a draft run (RUN-00001) choosing bills and amounts (part-payments allowed).
- **Approve**: `payment_run:approve` (Owner, Finance) and **not the person who prepared it** (database-enforced).
  An approved run can go back to draft for changes, or be cancelled.
- **Execute**: one ordinary supplier payment per supplier (same allocation, ledger and bank-account rules as a single
  payment), each with a deterministic idempotency key, so re-running an interrupted execution never pays twice. A
  bill paid meanwhile is skipped and reported per line ("already paid — skipped" / "not paid: reason").
- Limits: no bank file export (pay through your bank, then the payments are already recorded); one currency per run.
