# Core operations extensions (December 2026)

Eight industry-agnostic core features: tax and discounts, credit notes, stocktakes, stock reservations,
attachments, notifications and approvals, overhead allocation, and basic MRP. Every one follows the
platform rules: services own authorization, scoping, validation, transactions and audit; routes are thin;
stock only moves through `stock-core.ts`; ledgers and issued documents are append-only and DB-enforced;
an unknown figure is `null` ("unavailable"), never `0`; money is never summed across currencies.

Migrations `20261210090000` … `20261210150000` (each grants `mops_runtime` itself, guarded; mirrored in
`docs/db-roles-and-security.sql` Stage 3).

## 1. Tax and discounts

- `tax_rate` per organization: code, name, %, one optional default (partial unique index), active flag.
  Code and % never change (trigger); deactivate and add a new rate instead.
- Invoice lines carry `discount_percent` and a frozen tax snapshot (`tax_rate_id`, `tax_code`, `tax_percent`).
  Line arithmetic, verified by the database (`assert_line_amounts`, `assert_tax_snapshot`):
  `gross = round(q × p)`, `discount = round(gross × d%)`, `net = gross − discount`,
  `tax = round(net × t%)`, `line_total = net + tax` (rounded to the currency's minor units).
- A new line takes the organization's default rate unless `taxRateId` is given (`null` = no tax).
- Invoice view: subtotal, discounts, net, per-rate tax summary, total.
- Capability: `tax_rate:manage` (Owner, Finance). Settings → Tax rates.

## 2. Credit notes

- Against one ISSUED invoice. Each line credits a quantity of one invoice line, at the invoiced price or a
  lower one (price correction); that invoice line's discount and tax always apply.
- Per invoice line, credited totals on non-void credit notes (drafts included) never exceed the line total:
  checked under the invoice row lock and by a trigger.
- `draft → issued` (gap-free `CN-000001`, issue date not in the future; approval gate) `→ void` (reason).
  Issued credit notes are immutable. Only issued ones reduce what is owed:
  `outstanding = total − credited − paid`. Over-credit leaves the customer **in credit**, shown on the
  invoice and in AR as money owed to them (refunds are not built). An invoice with credit notes can't be voided.
- Financial only: no stock moves. Capabilities: `credit_note:create` (Owner, Ops, Finance),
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
- Advisory for other documents: dispatching or issuing is not blocked by someone else's reservation.
- Append-only except release (trigger). Capability: `reservation:manage` (Owner, Ops, Production, Inventory).

## 5. Attachments

- A file belongs to one record (invoice, credit note, sales order, purchase order, job, item, customer,
  supplier, stocktake) and inherits its visibility: the parent is resolved in the caller's organization and
  branch scope; its read capability shows files, its update capability adds/removes them.
- Type comes from an extension allowlist and must match the bytes (magic numbers; text must be UTF-8 with no
  NUL). No SVG/HTML. 10 MB max; the route refuses an oversized body before reading it.
- Downloads: `Content-Disposition: attachment` (RFC 6266/5987, sanitized name), `nosniff`,
  `Content-Security-Policy: sandbox`, `no-store`.
- Bytes and metadata are immutable; removal is a soft delete with a reason. Storage is behind
  `AttachmentStorage` (Postgres `bytea` by default) so object storage can be swapped in.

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
- Not time-phased (no dates, lead times or lot sizes). CSV export neutralises spreadsheet formulas.
- Capability: `mrp:read` (Owner, Ops, Production, Inventory).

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
| MRP | `GET /api/v1/mrp[?branchId=&onlySuggestions=true&format=csv]` |

Creates take a `clientRequestId` (201 new, 200 `replayed`, 409 reused for something else). A gated action
without a matching approval answers `409 APPROVAL_REQUIRED`.

## Not built (next candidates)

Customer refunds / applying a customer credit to another invoice; credit notes that return stock;
time-phased MRP with lead times and converting suggestions into draft jobs/POs; e-mail delivery of
notifications; reservations that block other dispatches (hard allocation); lot-aware stocktakes;
object-storage adapter and antivirus scanning for attachments; tax-inclusive pricing and multiple taxes per line.
