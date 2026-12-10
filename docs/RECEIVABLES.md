# Invoicing and Accounts Receivable

Core, industry-agnostic module (no vertical logic). Code: `src/server/modules/receivables/`.
Schema: migration `20261209110000_invoicing_and_receivables`. Tests: `src/server/modules/receivables/__tests__/`.

## Flow

```
Sales order (confirmed) ──dispatch──► shipped qty ──► Draft invoice ──issue──► Issued invoice (INV-000001)
                                                                                 ▲
Customer payment (RCPT-000001) ──allocate (now or later)─────────────────────────┘
```

## Rules (and where each is enforced)

| Rule | Service | Database |
|---|---|---|
| Bill only what shipped: Σ invoiced (draft + issued) ≤ Σ dispatched, per order line | per-order advisory lock | `trg_invoice_line_guard` (locks `sales_order` row) |
| Line total = round(qty × unit price, currency decimals), half-up, frozen | `ar-math.lineTotal` | `trg_invoice_line_guard` |
| One currency per invoice (the order's); no price override (no discounts yet) | `invoice-service` | line currency check |
| `draft → issued → void`; number assigned at issue, gap-free per org | `issueInvoice` (advisory lock) | CHECKs on `invoice` |
| Issued invoice and its lines never change; nothing is deleted | `updateInvoiceDraft` refuses | `trg_invoice_guard`, `trg_invoice_line_guard`, no DELETE grant |
| Can't void an invoice with live payment allocations | `voidInvoice` | `trg_invoice_guard` |
| Payment changes only `recorded → void`; never deleted | `voidPayment` | `trg_customer_payment_guard`, column grants |
| Allocations: issued invoice, recorded payment, same customer/branch/currency | `writeAllocations` | `trg_payment_allocation_valid` |
| Never over-allocate a payment or an invoice | row locks (invoices in id order) | `trg_payment_allocation_valid` (locks both rows) |
| Allocations are append-only | — | `prevent_mutation`, no UPDATE/DELETE grant |
| Payment state (unpaid / partially paid / paid), overdue: **derived**, never stored | `ar-math` | — |
| Idempotent writes (`clientRequestId`): 201 → 200 `replayed` → 409 on different payload | all writes | unique `(org_id, client_request_id)` |

Voiding a payment releases **all** its allocations at once (they stay on record, marked as not counting).
Money not allocated stays on the customer's account as *unapplied* and can be allocated later.

## Permissions

| Capability | Owner | Ops manager | Finance | Others |
|---|---|---|---|---|
| `invoice:read`, `payment:read` | ✓ | ✓ | ✓ | — |
| `invoice:create` (draft, edit draft) | ✓ | ✓ | ✓ | — |
| `invoice:issue`, `invoice:void` | ✓ | — | ✓ | — |
| `payment:record` (incl. allocate), `payment:void` | ✓ | — | ✓ | — |

Same segregation-of-duties precedent as `exchange_rate:create` / `cost:adjust`: drafting ≠ committing.

## Reports

- **AR aging** (`/receivables/aging`, `GET /api/v1/reports/ar-aging[/export]`): outstanding by customer and
  currency in buckets *not yet due / 1–30 / 31–60 / 61–90 / 90+ days past due*, **as of** any date
  (invoices issued by then; payments received and allocated by then; voids excluded entirely).
  Unapplied cash is shown beside the buckets, never netted into them. Totals are per currency only.
- **Customer account** (`GET /api/v1/customers/:id/account`, shown on the customer page).

## API

| Method | Path | |
|---|---|---|
| GET / POST | `/api/v1/invoices` | list (`status, customerId, salesOrderId, branchId, currency, open, overdue, search`), create draft |
| GET / PATCH | `/api/v1/invoices/:id` | read; edit a draft (`lines`, `customerReference`, `notes`) |
| POST | `/api/v1/invoices/:id/issue` | `{ issueDate?, dueDate }` — due date is required, never defaulted |
| POST | `/api/v1/invoices/:id/void` | `{ reason }` (≥ 5 chars) |
| GET | `/api/v1/sales-orders/:id/invoiceable` | per line: ordered / dispatched / invoiced / billable |
| GET / POST | `/api/v1/payments` | list (`status, customerId, branchId, unallocated, search`), record (+ optional `allocations`) |
| GET | `/api/v1/payments/:id` | |
| POST | `/api/v1/payments/:id/allocations` | `{ clientRequestId, invoiceId, amount }` |
| POST | `/api/v1/payments/:id/void` | `{ reason }` |
| GET | `/api/v1/reports/ar-aging`, `/export` | `asOf, branchId, customerId` |
| GET | `/api/v1/customers/:id/account` | |

## Known limits (deliberate, documented)

Updated 2026-12-12 — tax, discounts, credit notes (with returns to stock), refunds and credit applications now exist
(`CORE_OPS_EXTENSIONS.md`), and every issue/void/payment posts to the general ledger (`GENERAL_LEDGER.md`).

- **No partial un-allocation.** To move money between invoices, void the payment and record it again (credit balances can
  be moved with a credit application).
- **No cross-currency settlement.** A ZAR receipt can't pay a USD invoice; that needs an explicit, rate-cited FX step,
  which is not invented here.
- **Invoices bill shipped sales-order lines** (plus opening-balance invoices from data import, `DATA_IMPORT.md`).
  Advance/deposit invoices and service-only invoices aren't supported yet.
- **Dates are UTC calendar dates** (no organization time zone setting exists yet).
- Invoicing doesn't change the sales order's status. Job profitability uses quotes; margin on invoiced revenue is a
  separate report (`/reports/profitability-invoiced`).

## Bank account on payments (2026-12-13)
Payments and refunds can name the **bank or cash account** the money went through (optional; same currency only — service and database). The ledger posting then uses that account's ledger account instead of the system Cash / Bank account, and the payment appears in that account's cashbook and can be matched on its bank statement. See `docs/BANK_AND_CASH.md`.
