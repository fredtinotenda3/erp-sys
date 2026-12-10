# Core operations extensions (December 2026)

Industry-agnostic core features: tax and discounts, credit notes, stocktakes, stock reservations,
attachments, notifications and approvals, overhead allocation, and basic MRP. Every one follows the
platform rules: services own authorization, scoping, validation, transactions and audit; routes are thin;
stock only moves through `stock-core.ts`; ledgers and issued documents are append-only and DB-enforced;
an unknown figure is `null` ("unavailable"), never `0`; money is never summed across currencies.

Migrations `20261210090000` … `20261210150000` and `20261211090000` … `20261211140000` (each grants
`mops_runtime` itself, guarded; mirrored in `docs/db-roles-and-security.sql` Stage 3). Optional services
(SMTP, S3, ClamAV, the internal job secret) are configured in `docs/SETUP_COMMANDS.md` §4a.

## 1. Tax and discounts

- `tax_rate` per organization: code, name, %, one optional default (partial unique index), active flag.
  Code and % never change (trigger); deactivate and add a new rate instead.
- Invoice lines carry `discount_percent` and up to 5 taxes, each a frozen snapshot row
  (`invoice_line_tax`: rate id, code, %, amount, in order). The line keeps the aggregates (`tax_percent` = sum,
  `tax_amount` = sum; `tax_rate_id` only when it has exactly one tax; `tax_code` = codes joined with `+`).
- An invoice is **tax-exclusive** or **tax-inclusive**, chosen when the draft is created (default: the
  organization's setting, Settings → Tax rates) and never changed. Arithmetic (each step rounded half-up to the
  currency's minor units), verified by the database (`assert_line_amounts_v2`; the tax split by a DEFERRED
  constraint trigger at commit, `assert_line_taxes`):
  - exclusive: `gross = round(q × p)`, `discount = round(gross × d%)`, `net = gross − discount`,
    `tax_i = round(net × t_i%)`, `total = net + Σ tax_i`;
  - inclusive: `gross = round(q × p)` (includes tax), `discount = round(gross × d%)`, `total = gross − discount`,
    `net = round(total × 100 / (100 + Σ t_i))`, `tax = total − net`, `tax_i = round(net × t_i%)` except the last,
    which takes the rounding remainder so the taxes add up exactly.
- A new line takes the organization's default rate unless `taxRateId` (one; `null` = no tax) or `taxRateIds`
  (several, in order; `[]` = no tax) is given. Simple (non-compound) taxes only.
- Invoice view: subtotal, discounts, net, per-rate tax summary (a line with two taxes counts in both rows'
  taxable amounts), total.
- Capability: `tax_rate:manage` (Owner, Finance). Settings → Tax rates.

## 2. Credit notes

- Against one ISSUED invoice. Each line credits a quantity of one invoice line, at the invoiced price or a
  lower one (price correction); that invoice line's discount and tax always apply.
- Per invoice line, credited totals on non-void credit notes (drafts included) never exceed the line total:
  checked under the invoice row lock and by a trigger.
- `draft → issued` (gap-free `CN-000001`, issue date not in the future; approval gate) `→ void` (reason).
  Issued credit notes are immutable. Only issued ones reduce what is owed:
  outstanding as in §9. Over-credit leaves the customer **in credit** (apply it elsewhere or refund it, §9).
  An invoice with credit notes can't be voided. Credit lines carry exactly the invoice line's own taxes and mode.
- **Returns to stock** (migration `20261211100000`): a line marked `returnToStock` (only at the invoiced price)
  brings its quantity back when the credit note is issued — into the finished-goods batches it was dispatched
  from, latest dispatch first, in those batches' warehouses, at the unit cost the goods left at (never
  invented; no recorded cost = refused). One `customer_return` stock movement + batch movement +
  `credit_note_return` row per portion. Bounded per dispatch allocation (dispatched minus what came back and
  wasn't reversed): service under locks + trigger. Voiding the credit note takes the goods back out (refused if
  they've since left the batch — the ledger never goes negative). Limit: matched at the order-line level, so a
  line billed on several invoices can draw on any of its dispatches. Capabilities: `credit_note:create` (Owner, Ops, Finance),
  `credit_note:issue` / `credit_note:void` (Owner, Finance); reading uses `invoice:read`.

## 3. Stocktakes / cycle counts

- `draft` (full count = every item with a stock record in the warehouse, or chosen items) → `counting`
  (snapshots expected quantity per line) → `posted` (all lines counted; each non-zero variance becomes one
  `adjustment` movement through the ledger, atomically) or `cancelled`.
- Variance is measured against the snapshot, so stock that moved while counting is preserved.
- Found stock is valued at the counter's stated unit cost, else the warehouse's average cost; with neither,
  posting is refused (never valued at zero). The ledger's negative-stock rule applies; a refused line rolls
  the whole posting back.
- One open stocktake per warehouse (partial unique index). Posted is immutable (trigger).
- Segregation of duties: `stocktake:count` (Owner, Ops, Inventory) vs `stocktake:post` (Owner, Ops, Finance).
  The UI hides expected quantities from counters who can't post (blind count).
- Limit: like manual adjustments, posting doesn't change material-lot quantities.

## 4. Stock reservations

- Set stock aside in one warehouse for a sales-order line or a job's material. Nothing maintains them on
  fulfilment: what a reservation still **holds** is derived on read —
  reserved − dispatched from that warehouse (order line), reserved − net issued (job), zero once the order
  or job is finished or the reservation released.
- `available = on hand − held`; new reservations are checked against it under a per-(item, warehouse)
  advisory lock; an order line can't hold more than it still has to dispatch.
- **Hard**: a dispatch may use its own order line's reservation and a material issue its own job's, but never
  stock reserved for another order line or job — checked inside the moving transaction after the movement is
  inserted, under the same advisory lock as creating a reservation, so a reserve and a dispatch can't both win.
  Transfers, manual adjustments and stocktake postings are not blocked (deliberate corrections); any
  over-commitment then shows in availability.
- Append-only except release (trigger). Capability: `reservation:manage` (Owner, Ops, Production, Inventory).

## 5. Attachments

- A file belongs to one record (invoice, credit note, sales order, purchase order, job, item, customer,
  supplier, stocktake) and inherits its visibility: the parent is resolved in the caller's organization and
  branch scope; its read capability shows files, its update capability adds/removes them.
- Type comes from an extension allowlist and must match the bytes (magic numbers; text must be UTF-8 with no
  NUL). No SVG/HTML. 10 MB max; the route refuses an oversized body before reading it.
- Downloads: `Content-Disposition: attachment` (RFC 6266/5987, sanitized name), `nosniff`,
  `Content-Security-Policy: sandbox`, `no-store`.
- Bytes and metadata are immutable; removal is a soft delete with a reason.
- **Storage** (migration `20261211140000`): per file, Postgres (`attachment_blob`) or S3-compatible object storage
  (`ATTACHMENT_STORAGE=s3`; AWS S3, MinIO, R2…; private bucket, optional SSE). Objects are written before the DB
  row and deleted again if the row isn't written; every download re-checks the SHA-256. Existing database files
  move once (copy, read back and verify, then switch and delete the blob — the DB only allows deleting a blob
  whose file already lives in object storage).
- **Virus scanning**: every upload can be scanned first (ClamAV `clamd` INSTREAM, `CLAMD_HOST`). Infected files
  are refused, never stored, and the attempt is audited. Scanner unreachable: kept as `error` for a rescan job,
  or refused when `ATTACHMENT_SCAN_REQUIRED=true` (fail closed; only clean files are then served). No scanner
  configured: `not_scanned`, shown on the file. A verdict is final once given (trigger).

## 6. Notifications and approvals

- Per-organization policy per document type (`purchase_order` confirm, `credit_note` issue, `stocktake` post):
  on/off and an optional threshold **in one currency** — a document in another currency always needs approval
  (no conversion).
- `assertApproved` runs inside the committing transaction: an approved request must match the document's
  current amount and currency, so editing after approval requires a new approval.
- Nobody approves their own request (service and DB check). Rejection needs a reason.
- Deciders in the document's branch are notified on request; the requester is notified of the decision.
  Bell in the top bar (polls every 60 s, paused when the tab is hidden).
- Capabilities: `approval:decide` (Owner, Ops, Finance), `approval_policy:manage` (Owner).

## 7. Overhead allocation

- Dated, append-only rates per organization or branch: `% of material`, `% of labour`, `per labour hour`
  (in a currency), or an explicit `none`. Branch rate wins; latest effective date on or before completion.
- Applied when a job completes and frozen in the completion snapshot (`actual_overhead_cost` and
  `evidence.overhead`, citing the rate). Later rates never change finished jobs; jobs completed before any
  rate stay "unavailable". Labour-based overhead is unknown where labour wasn't recorded.
- Job cost shows overhead and, when known in the quote's currency, **net margin after overhead** next to the
  unchanged gross margin. Profitability report carries it too.
- Capability: `overhead:manage` (Owner, Finance; organization-wide rates Owner only).

## 8. Basic MRP

- On request, nothing stored or created. Gross demand = open sales-order lines still to dispatch + open jobs'
  material still to issue + components of production suggested at a higher level (BOM × (1 + scrap%)), any
  depth, BOM cycles reported. Supply = on hand + open PO outstanding + open jobs' output still to come.
  Suggested = shortfall, or enough to reach the reorder threshold; "make" with an active BOM, else "buy".
- **Time-phased** (migration `20261211120000`): demand is dated by each document (order requested delivery, job
  planned start; components on the parent order's release date), supply by its date (PO requested delivery,
  job planned end); missing or past dates count as today and are flagged. Walking the dates, when the projected
  balance would drop below the target, later open supply is pulled in first (an **expedite** message), and only
  what is still short becomes a **planned order**: need date, release date = need − the item's `leadTimeDays`
  (unknown lead time: no offset, flagged), **late** when the release date has passed. Totals equal the
  quantity-only netting, so nothing is double-ordered. Calendar days; no lot sizes or capacity.
- **Convert to drafts**: one draft purchase order (one supplier and currency; the planner enters prices — none
  are invented) or one planned job per call, through the normal create services, with an append-only
  `mrp_conversion` row written in the same transaction and keyed by `clientRequestId` (a retry never creates a
  second document). Needs `purchase_order:create` / `production_job:create` as well. CSV export neutralises
  spreadsheet formulas.
- Capability: `mrp:read` (Owner, Ops, Production, Inventory).

## 9. Customer credit: applying it elsewhere, and refunds

- One balance definition everywhere (SQL `invoice_balance()`, mirrored in the service and AR):
  `total − issued credit notes − payments + credit applied out − credit applied in + refunds paid out`.
  Positive = owed; negative = the customer is in credit on that invoice. A payment's unallocated cash
  (`payment_unallocated()`) = amount − allocations − recorded refunds out of it.
- **Apply credit** (`credit_application`): moves (part of) an invoice's credit balance onto another issued invoice
  of the same customer, branch and currency; it settles the target like cash. Bounded on both sides under row
  locks and by trigger; append-only; reversible once with a reason. Unapplied *cash* keeps using payment allocation.
- **Refunds** (`customer_refund`): out of a payment's unallocated cash or an invoice's credit balance.
  `draft → recorded` (gap-free `RF-000001`; re-checked under the source's row lock; approval gate when the
  organization's policy covers refunds) `→ void` (reason; the credit comes back). A payment with recorded refunds
  can't be voided; an invoice with credit links or refunds can't be voided. Payment allocations are now also
  bounded by what the invoice still owes after credits.
- Capabilities: `credit:apply`, `refund:record`, `refund:void` (Owner, Finance); reading uses `payment:read`.

## 10. Email notifications

- Transactional outbox (migration `20261211130000`): every in-app notification for an active user with
  `email_notifications` on queues one `email_outbox` row in the same transaction. Plain text only; one-line
  subject (DB check); the user's own address; absolute links when `APP_BASE_URL` is set.
- Sent by `POST /api/v1/internal/email/dispatch` (cron, `INTERNAL_JOB_SECRET` bearer): claims due rows with
  `FOR UPDATE SKIP LOCKED`, sends over SMTP (`SMTP_URL`, `EMAIL_FROM`, nodemailer), retries with backoff
  (1, 2, 4, 8, 16 min), then `failed` after 6 attempts. A crashed send is reclaimed after 10 minutes
  (at-least-once). Without SMTP configured, emails wait; nothing is marked failed.
- Events: approval requested / decided, plus "your document changed" to its creator when someone else
  confirms a purchase order, completes a job, issues a credit note, records a refund, posts a stocktake or
  voids an invoice. Users switch email off under Account → Notification settings (the bell is unaffected).

## 11. Accounts payable, general ledger, invoiced profitability, data import (2026-12-12)

See `ACCOUNTS_PAYABLE.md`, `GENERAL_LEDGER.md` and `DATA_IMPORT.md`. Invoiced-revenue profitability
(`/reports/profitability-invoiced`, `GET /api/v1/reports/profitability-invoiced?from&to&groupBy=order_line|customer|product`):
revenue = net of issued invoices less issued credit notes in the period; cost = the stamped cost of the goods dispatched on
each order line (average per line), less returns at their own cost; margin only when cost is known and in the revenue's
currency (otherwise null with the reason). Needs `invoice:read` + `cost:read`.

## Endpoints

| Area | Endpoints |
|---|---|
| Tax | `GET/POST /api/v1/tax-rates`, `PATCH /api/v1/tax-rates/:id` |
| Credit notes | `GET/POST /api/v1/credit-notes`, `GET/PATCH /api/v1/credit-notes/:id`, `POST …/:id/issue`, `POST …/:id/void`, `GET /api/v1/invoices/:id/creditable-lines` |
| Stocktakes | `GET/POST /api/v1/stocktakes`, `GET …/:id`, `POST …/:id/start`, `POST …/:id/counts`, `POST …/:id/post`, `POST …/:id/cancel` |
| Reservations | `GET/POST /api/v1/reservations`, `POST …/:id/release`, `GET /api/v1/stock/availability` |
| Attachments | `GET/POST(multipart) /api/v1/attachments`, `GET …/:id/download`, `POST …/:id/remove` |
| Notifications | `GET /api/v1/notifications`, `POST /api/v1/notifications/read` |
| Approvals | `GET/POST /api/v1/approvals`, `POST …/:id/decide`, `POST …/:id/cancel`, `GET /api/v1/approval-policies`, `PUT /api/v1/approval-policies/:entityType` |
| Overhead | `GET/POST /api/v1/overhead-rates` |
| MRP | `GET /api/v1/mrp[?branchId=&onlySuggestions=true&format=csv]`, `POST /api/v1/mrp/convert/purchase-order`, `POST /api/v1/mrp/convert/production-job`, `GET /api/v1/mrp/conversions` |
| Tax settings | `GET/PUT /api/v1/tax-settings` (`pricesIncludeTaxDefault`) |
| Customer credit | `GET/POST /api/v1/credit-applications`, `POST …/:id/reverse` |
| Refunds | `GET/POST /api/v1/refunds`, `GET …/:id`, `POST …/:id/record`, `POST …/:id/void` |
| Account | `GET/PUT /api/v1/account/notification-preferences` |
| Internal jobs (bearer `INTERNAL_JOB_SECRET`, else 404) | `POST /api/v1/internal/email/dispatch`, `POST /api/v1/internal/attachments/rescan`, `POST /api/v1/internal/attachments/move-to-object-storage` |

Creates take a `clientRequestId` (201 new, 200 `replayed`, 409 reused for something else). A gated action
without a matching approval answers `409 APPROVAL_REQUIRED`.

## Not built (next candidates)

Compound taxes (tax on tax) and per-customer tax exemptions; refunds paid through a payment provider (refunds
here record money paid out by other means); credit applied across branches or currencies; MRP lot sizing,
working-day calendars, capacity and automatic rescheduling of existing orders; HTML/branded email templates
and per-event email preferences; lot-aware stocktakes; returns to stock for goods not dispatched from
finished-goods batches; blocking transfers/adjustments that would break hard reservations.
