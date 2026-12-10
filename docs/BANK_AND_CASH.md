# Bank and cash management

Core, industry-agnostic. Code: `src/server/modules/bank/bank-service.ts`. Schema: migration `20261213090000_bank_and_cash`.
Tests: `src/server/modules/bank/__tests__/bank.test.ts`. Screens: `/bank`, `/bank/accounts/[id]`, `/bank/entries`,
`/bank/statements/[id]`. API: `/api/v1/bank/**`.

## Model — one set of numbers
- A **bank account** (or cash box) is carried on exactly **one asset ledger account**, in **one currency**: an existing
  account (e.g. the system Bank 1010) or a new one created with it. Its **book balance is that ledger account's balance
  in the account's currency** — nothing is stored twice. Currency, kind and ledger account are fixed once created;
  accounts are deactivated, never deleted.
- **Payments name the bank account** they went through (customer payments, customer refunds, supplier payments; optional,
  same currency only — checked by the service and a database trigger). The ledger posting then uses that account's
  ledger account; a payment naming none posts to the system Cash (method cash) or Bank (any other method), as before.
- **Cashbook** = the ledger account's postings in that currency, with running balance and a "cleared" flag.
- **Bank entries** (`BE-000001`) record money no other document records: receipts (interest, capital), payments (bank
  charges) and **transfers between own accounts (same currency only)**. Posted on creation; voided by reversal. A
  counter account can't be Accounts receivable / payable (use payments). A matched entry can't be voided until unmatched.

| Bank entry | Debit | Credit |
|---|---|---|
| Receipt | Bank account's ledger account | Counter account |
| Payment | Counter account | Bank account's ledger account |
| Transfer | Destination bank's ledger account | Source bank's ledger account |

## Statements and reconciliation
- **Import** a statement CSV: `date` (YYYY-MM-DD), `description`, optional `reference`, and either `amount` (money in
  positive) or `money_in` / `money_out`. With it the **opening and closing balance**. All or nothing: a bad row, an
  imbalance (opening + lines ≠ closing), a future period, or a transaction **already imported into this account**
  (fingerprint of date, amount, description, reference and occurrence) rejects the whole file with every problem listed.
- **Match** a statement line to one or more open ledger lines of the bank's ledger account (same currency, dated up to
  the statement end) whose amounts add up **exactly** to the line. **Suggestions**: same amount within ±10 days, ranked by
  reference / description text. **Auto-match** takes only unambiguous candidates. A line the books don't have yet
  (charges, interest) can be **booked** straight from the statement (posts a bank entry and matches it). A line that
  will never be in the books (bank error) is **excluded with a reason**. Matches and exclusions can be undone until the
  statement is reconciled; undone matches stay on record.
- **Reconciliation** at the statement end:
  `adjusted bank = statement closing + outstanding ledger items` and
  `adjusted book = ledger balance + bank-only items (unmatched or excluded lines)`.
  Outstanding = ledger lines up to the end not cleared by any statement; items before the account's **reconcile-from**
  date count as cleared (use it when starting reconciliation on an account with history). A non-zero difference means the
  statement's opening balance or an earlier period doesn't agree with the books.
- **Complete** only when every line is matched or excluded, earlier statements are reconciled, and the difference is
  zero. A reconciled statement, its lines and matches never change (database-enforced).

## Permissions
`bank:read`, `bank:manage`, `bank:entry`, `bank:reconcile` — Owner and Finance. Payment clerks (holders of
`payment:record` / `supplier_payment:record` / `refund:record`) can list accounts by name to choose one, without balances.
Branch scoping: users see accounts with no branch or in their branches.

## Known limits (deliberate)
- No bank feeds / OFX / MT940 — CSV only. No automatic rules ("always book X to account Y").
- One currency per account; no FX transfers (post two entries via a manual journal if needed).
- Matching is exact-amount; partial or one-to-many-statement-lines matching isn't supported (split in the books instead).
- Cheque printing and payment files (EFT batches) are out of scope.
