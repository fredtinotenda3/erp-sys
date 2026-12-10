# Data import (CSV)

Core. Code: `src/server/modules/import/`. Schema: migration `20261212110000_data_import_and_opening_balances`.
Tests: `src/server/modules/import/__tests__/import.test.ts`. Screen: **Settings → Data import**.

## What can be imported

| Type | Creates | Needs (in addition to `data:import`) |
|---|---|---|
| Items | catalog items | `item:create` |
| Customers / Suppliers | parties | `customer:create` / `supplier:create` |
| Opening stock | a costed `adjustment` movement per row through the stock ledger (reason "Opening balance") | `stock:adjust` |
| Opening receivables | an **issued opening-balance invoice** per row (INV- numbered, ages, takes payments and credit notes) | `invoice:issue` |
| Opening payables | a **posted opening-balance bill** per row (BILL- numbered, payable, ages) | `bill:post` |

`data:import`: Owner, Operations manager, Finance. Column lists, help and a header-only template are on the screen and at
`GET /api/v1/imports/:kind/template`.

## Rules
- **Check first, then import all or nothing.** `POST /api/v1/imports/:kind/preview` validates every row and returns every
  problem (line, column, message) and the first rows as read. `POST /api/v1/imports/:kind` imports in one transaction;
  any problem → 400 listing them, nothing imported.
- **Idempotent**: a commit carries `clientRequestId`; a retry returns the first result (immutable `data_import` record).
- **Never silent**: existing records are never updated. An item SKU, or a customer/supplier name (case-insensitive) that
  already exists, a duplicate within the file, an opening invoice/bill reference already imported (or a supplier invoice
  number already billed) — each is an error.
- **Strict values**: numbers with `.` or `,` as decimal mark and no thousands separators; dates `YYYY-MM-DD`; currencies
  must exist and amounts must fit their decimals; unknown columns are refused. CSV: UTF-8 (BOM allowed), comma or
  semicolon separated, quoted fields per RFC 4180, ≤ 2,000 rows and ≤ 1 MB per file.
- **Opening balances behave like documents made by hand** and post to the general ledger against **Opening balance
  equity** (`GENERAL_LEDGER.md`). An opening invoice/bill is one untaxed amount with no goods: it can't be edited, and
  nothing can be "returned to stock" against it. Invoiced-revenue profitability leaves opening invoices out.

## Known limits (deliberate)
- Create only: no updating existing records by import (no "upsert").
- Opening stock doesn't create material lots (same as manual adjustments).
- Opening receivables/payables import amounts still owed (> 0); customer credits / supplier advances are not imported.
- No import of open sales orders, purchase orders, BOMs or a general-ledger opening trial balance (post the latter as a
  manual journal).
