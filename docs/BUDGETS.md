# Budgets

Core. Code: `src/server/modules/planning-finance/budget-service.ts`. Schema: migration
`20261213130000_budgets_and_cash_forecast`. Tests: `src/server/modules/planning-finance/__tests__/budgets-cashflow.test.ts`.
Screens: `/budgets`, `/budgets/[id]`. API: `/api/v1/budgets/**`.

## Model
- A budget is a plan of **income and expense accounts × months** for one **calendar year**, in **one currency**,
  organization-wide or for **one branch**. Amounts are positive (expected income, expected spending).
- **Draft** → **approved** (locked; database-enforced) → **superseded** when a newer version for the same year /
  currency / branch is approved (at most one approved per scope, database-unique). To change an approved budget,
  **copy it to a new version**. Drafts can be deleted.
- **Budget vs actual** reads posted ledger activity in the same currency (and branch): income = credits − debits,
  expense = debits − credits. Months after the current month show actuals as **unknown**, not zero. Variance is
  favourable when income is above or spending below budget. Accounts with activity but no budget are listed as
  "not budgeted".

## Permissions
`budget:read` (Owner, Operations, Finance; the actuals also need `gl:read`), `budget:manage` (Owner, Finance).

## Known limits (deliberate)
- Calendar fiscal year only; no balance-sheet or cash budgets (see the cash-flow forecast); one dimension (cost
  centre) besides branch; no currency conversion; no seasonality tools beyond "spread evenly" in the grid.

## Department budgets (2026-12-14)
A budget may name a **cost centre** (`docs/GENERAL_LEDGER.md`): its actuals then read only ledger lines tagged with
that cost centre, and "one approved budget per scope" includes the cost centre, so each department has its own
approved version. The cost centre is fixed once the budget exists (copy to a new version to change it). Year-end
closing entries never count as actuals.
