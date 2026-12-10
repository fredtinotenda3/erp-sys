# Cash-flow forecast

Core. Code: `src/server/modules/planning-finance/cash-flow-service.ts`. Schema (planned items): migration
`20261213130000_budgets_and_cash_forecast`. Tests: `src/server/modules/planning-finance/__tests__/budgets-cashflow.test.ts`.
Screen: `/cash-flow`. API: `/api/v1/cash-flow`, `/api/v1/cash-flow/items`.

## What goes in (per currency, weekly, 4–52 weeks from today)
| Part | Source |
|---|---|
| Opening | Ledger balance today of every cash/bank account (system Cash and Bank, and every ledger account carrying a bank account) |
| Customer receipts | Open balance of issued invoices by **due date**; overdue ones in week 1, flagged |
| Supplier payments | Open balance of posted bills by **due date**; overdue ones in week 1, flagged |
| Planned in / out | `cash_forecast_item`: payroll, rent, loan repayments, tax… once, weekly or monthly (day of month kept, clamped to month end), optional end date |

Shown **beside** the weeks, never placed in them (timing unknown): invoices/bills without a due date, sales orders not
yet invoiced and purchase orders not yet billed (valued before tax). The lowest projected balance is highlighted when
negative. Every figure links back to its document.

## Assumptions (stated on the screen)
Everyone pays on the due date; nothing is converted between currencies; no payment-behaviour modelling.

## Permissions
`cashflow:read` and `cashflow:manage` — Owner and Finance.

## Known limits
- No scenarios, no probability weighting, no historical days-to-pay adjustment.
- Draft supplier payments are not counted separately (they settle bills already counted).
