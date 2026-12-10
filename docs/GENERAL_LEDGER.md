# General ledger

Core, industry-agnostic foundation. Code: `src/server/modules/ledger/`. Schema: migration `20261212100000_general_ledger`.
Tests: `src/server/modules/ledger/__tests__/ledger.test.ts` (+ ledger assertions in the payables and import suites).

## Model
- **Chart of accounts** per organization: code, name, type (`asset`, `liability`, `equity`, `income`, `expense`). Fourteen
  **system accounts** are created on first use and are what automatic posting uses: Cash on hand (1000), Bank (1010),
  Accounts receivable (1100), Tax recoverable / input tax (1200), Accounts payable (2000), Tax payable / output tax
  (2100), Opening balance equity (3000), Retained earnings (3100), Sales revenue (4000), Purchases (5000), and for fixed
  assets (migration `20261213120000`): Property, plant and equipment (1500), Accumulated depreciation (1510, an asset
  account with a credit balance), Depreciation (6500), Loss (gain) on disposal of assets (6510). Their code and
  name can change; their role, type and active status can't. Accounts are never deleted (deactivate instead); an account
  with postings keeps its type.
- **Journal entries**: one currency each, dated, gap-free `JE-000001`, at least two lines, each line a debit or a credit,
  **balanced** (checked by a deferred constraint at commit). **Append-only**: entries and lines never change
  (`prevent_mutation`); a correction is a reversing entry.
- **No implicit conversion**: every statement is produced per currency. An organization trading in USD and ZiG gets two
  trial balances, two income statements, two balance sheets.

## Automatic postings (same transaction as the document change)

| Event | Debit | Credit |
|---|---|---|
| Invoice issued | Accounts receivable (total) | Sales revenue (net), Output tax (tax) |
| Opening-balance invoice (import) | Accounts receivable | Opening balance equity |
| Credit note issued | Sales revenue (net), Output tax (tax) | Accounts receivable (total) |
| Customer payment recorded | The named bank account's ledger account; else Cash (method = cash) / Bank (other methods) | Accounts receivable |
| Customer refund recorded | Accounts receivable | Named bank account / Cash / Bank |
| Bill posted | Line account (net; default Purchases), Input tax (tax) | Accounts payable (total) |
| Opening-balance bill (import) | Opening balance equity | Accounts payable |
| Debit note issued | Accounts payable (total) | Bill line's account (net), Input tax (tax) |
| Supplier payment recorded | Accounts payable | Named bank account / Cash / Bank |
| Bank entry: receipt / payment / transfer (`docs/BANK_AND_CASH.md`) | Bank / counter account / destination bank | Counter account / bank / source bank |
| Fixed asset acquired (`docs/FIXED_ASSETS.md`) | Asset account (cost) | Purchases or the bill's account / paid-from account / Opening balance equity + accumulated depreciation |
| Monthly depreciation | Depreciation expense | Accumulated depreciation |
| Asset disposed | Accumulated depreciation, proceeds account, loss | Asset account (cost), gain |
| **Any document above voided** | the exact reversal of its entry, dated the day of the void | |

Credit applications (moving credit between two invoices of one customer) post nothing: the control account doesn't move.
Each (document, event) posts **at most once** (unique key), so retries can never double-post.

## Control accounts
Accounts receivable and Accounts payable must always equal their sub-ledgers, so **manual journals can't post to them**
(service + database). Change them only through invoices, credit notes, payments, refunds, bills, debit notes.

## Inventory: periodic method (deliberate)
Stock is valued in the stock ledger, not posted to the general ledger automatically. Purchases are expensed when billed
(the bill line's account, default Purchases); at period end, post a manual journal that brings closing stock (from the
stock valuation) onto the balance sheet, against the Purchases / cost-of-sales account. Until that journal is posted,
the income statement's cost is purchases, not cost of goods sold. (Perpetual inventory postings — receipt, consumption,
dispatch, adjustments — are a candidate next step.)

## Manual journals
`gl:journal` (Owner, Finance). Dated (not in the future), one currency, optional branch (blank = organization-wide),
a description, balanced lines on active non-control accounts. Reversal: once, with a reason, dated on/after the original;
a reversal can't itself be reversed; automatic entries are reversed only by voiding their document.

## Statements
- **Trial balance** as of a date: each account's net debit or credit; totals equal.
- **Income statement** for a period (default: year to date): income and expenses, net income.
- **Balance sheet** as of a date: assets = liabilities + equity, where equity includes **earnings to date** (all income
  minus expenses up to the date) — there is no year-end close yet.
- **Account activity**: postings in a period with opening, running and closing balance.
- Scope: Owner sees everything; other ledger users see their branches' entries plus organization-level ones; an optional
  branch filter shows one branch (still balanced: every entry balances on its own).

## Upgrading an existing database
Documents committed before this migration have no entries. **Accounting → Chart of accounts → "Post them now"**
(or `POST /api/v1/ledger/backfill`) posts them oldest first, exactly once each (zero-value documents post nothing).

## Permissions
`gl:read` (statements, journals, chart), `gl:manage` (chart, backfill), `gl:journal` (manual journals): Owner + Finance
only. Bill clerks (`bill:create`) can list accounts to choose a bill line's account.

## API

| Method | Path | |
|---|---|---|
| GET / POST | `/api/v1/ledger/accounts` | `?includeInactive=true&type=` / `{ code, name, type, description? }` |
| PATCH | `/api/v1/ledger/accounts/:id` | `{ code?, name?, type?, description?, isActive? }` |
| GET | `/api/v1/ledger/accounts/:id/activity` | `?from&to&branchId` |
| GET / POST | `/api/v1/ledger/journals` | list (`from, to, sourceType, accountId, currency, search`) / manual journal |
| GET | `/api/v1/ledger/journals/:id` | |
| POST | `/api/v1/ledger/journals/:id/reverse` | `{ reason, entryDate? }` |
| GET / POST | `/api/v1/ledger/backfill` | count / post documents without entries |
| GET | `/api/v1/reports/trial-balance`, `/income-statement`, `/balance-sheet` | `asOf` or `from`/`to`, `branchId` |

## Known limits (deliberate, documented)
- Per-currency books; no functional-currency translation, no FX gains/losses, no revaluation.
- Periods are a single "books closed through" lock date and calendar-year close (below); no fiscal years other than
  January–December, no 13th period, no per-module locks.
- One tax payable and one tax recoverable account (no per-rate tax accounts); no tax return report.
- Multiple bank and cash accounts and bank reconciliation: see `docs/BANK_AND_CASH.md` (each bank account is carried on
  one asset ledger account; payments that name no bank account still post to the system Cash / Bank account).
- One analysis dimension, the cost centre (below), besides branch; no project / product / region dimensions.
- Inventory and COGS are not posted automatically (periodic method above). Payroll: manual journals (or bank entries).
- Budgets read the ledger (`docs/BUDGETS.md`); they never post.

## Periods, year-end close and cost centres (2026-12-14)

Code: `ledger/period-close-service.ts`, `ledger/cost-centre-service.ts`. Migration
`20261214090000_close_books_cost_centres_payment_runs`. Tests: `ledger/__tests__/close-books.test.ts`.
Screens: `/ledger/close`, `/ledger/cost-centres`. API: `/api/v1/ledger/books`, `/ledger/year-end`,
`/ledger/year-end/reopen`, `/ledger/cost-centres/**`.

- **Books closed through.** One lock date per organization (append-only history in `ledger_lock`). The database
  refuses any journal entry dated on or before it (`journal_entry_period_open` trigger), whatever posts it: invoices,
  payments, bills, bank entries, depreciation, manual journals and reversals all follow. Post corrections into an open
  period. Moving the lock **forward** needs `gl:close` (Owner, Finance); moving it **back** is Owner only and needs a
  reason. The lock is shown on the close screen with who set it and why.
- **Year-end close** (calendar year, every currency at once): preview shows each income and expense account's balance
  per currency; closing posts one closing entry per currency, dated 31 December, source `year_end`, moving every
  income and expense balance (by account and cost centre) into **Retained earnings**, then locks the books through
  31 December. Income statements exclude `year_end` entries, so a closed year still shows its real result; the
  balance sheet includes them. **Reopen** (Owner only, reason required, and only after the lock was first moved
  before 31 December) reverses the closing entries; close again after correcting.
- **Cost centres** (departments): code + name, optionally a branch, activate/deactivate (never deleted). Tag bill
  lines, bank entries and manual-journal lines; the tag rides through to the journal lines (control-account lines
  stay untagged). The income statement filters by cost centre, and budgets can be per cost centre
  (`docs/BUDGETS.md`). Permission `cost_centre:manage` (Owner, Finance).
