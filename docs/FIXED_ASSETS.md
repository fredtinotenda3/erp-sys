# Fixed assets

Core. Code: `src/server/modules/assets/fixed-asset-service.ts`. Schema: migration `20261213120000_fixed_assets`.
Tests: `src/server/modules/assets/__tests__/fixed-assets.test.ts`. Screens: `/assets/**`. API: `/api/v1/assets/**`.

## Register
`FA-00001`, name, category, optional branch and machine link, acquisition date, **one currency**, cost and salvage value
(before tax), useful life in months, method **straight line** or **none** (land), first month charged (default: the
month after acquisition), asset / accumulated-depreciation / expense accounts (defaults: system 1500 / 1510 / 6500).
Cost, life, method, accounts and acquisition are fixed once registered (database-enforced); name, category,
description, branch and machine can be edited. Never deleted.

## Ledger (journal sources `fixed_asset` and `depreciation`)
| Event | Debit | Credit |
|---|---|---|
| Acquired on a posted bill | Asset account | The account the bill debited (default Purchases) — nothing posts if the bill already debited the asset account |
| Owned before Operis (opening) | Asset account (cost) | Accumulated depreciation (already charged), Opening balance equity (net book value) |
| Paid another way | Asset account | The account named (a bank account's ledger account, a loan…) |
| Monthly depreciation | Depreciation expense | Accumulated depreciation |
| Disposal | Accumulated depreciation, proceeds account, loss → 6510 | Asset account (cost), gain → 6510 |

A bill can't be capitalised beyond its net amount on that account (across all assets from it).

## Depreciation
Monthly charge = (cost − salvage) ÷ life, rounded to the currency's decimals; the **last charge takes the remainder**, so
the total (with opening accumulated depreciation) is exactly cost − salvage. **Run depreciation through a month**
(all assets, or one): every due month from each asset's start is charged, each as its own journal entry dated the month
end; charged months are skipped (database-unique per asset and month), so re-running is harmless. No future months.

## Disposal
Requires depreciation charged through the month **before** disposal; none is charged from the disposal month on.
Proceeds (optional) need the account they went into. Final.

## Permissions
`asset:read` (Owner, Operations, Finance), `asset:manage` (Owner, Finance).

## Known limits
- Straight line only (no reducing balance, units of production); no tax-depreciation book; no impairment or revaluation.
- Moving an asset to another branch changes the register only; posted history stays on its original branch.
- No partial disposals; no automatic depreciation schedule (run it monthly — idempotent).
