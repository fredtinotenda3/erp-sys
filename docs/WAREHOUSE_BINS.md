# Warehouse bins and barcode workflows

Core. Code: `src/server/modules/inventory/bin-service.ts`, `lib/barcode/code128.ts`. Migration
`20261214130000_wms_bins`. Tests: `inventory/__tests__/bins.test.ts`, `lib/barcode/code128.test.ts`.
Screens: `/inventory/bins`, `/inventory/bins/labels`, `/inventory/scan`.

## Model
- **Locations** per warehouse: code (unique per organization, case-insensitive, so a scanned label identifies one
  location), optional name, kind (receiving, storage, picking, shipping, quarantine), active flag. A location can't
  move to another warehouse, and can't be deactivated while it holds stock.
- **Bin movements** (append-only): putaway (unbinned → location), move (location → location, same warehouse), pick
  (location → out) and unbin (location → out, a correction when stock already left through another flow). Item by id
  or SKU, lot by id or number, locations by code. Idempotent by `clientRequestId`.
- `stock-core` stays the only truth of **how much** a warehouse holds: bin movements never change warehouse totals.
  **Unbinned** = on hand − binned. Putaway can't exceed unbinned stock (and, for a lot, the lot's remaining quantity
  less what is already binned); nothing leaves a location beyond what it holds (checked under a per-item lock).
- **Reconciliation** per item: on hand, in bins, unbinned, and any **discrepancy** where bins hold more than the
  ledger (stock that left by issue, dispatch or adjustment without a pick). It is shown, never silently corrected.

## Directed work
- **Putaway suggestions**: storage / picking locations already holding the same lot, then the same item, then empty.
- **Pick list**: first-expiry-first-out by lot (no expiry last, then oldest received), picking locations before
  storage before shipping; expired, held or quarantined lots and quarantine / receiving locations are skipped. A
  shortfall is reported rather than over-allocating.

## Barcodes
Code 128 (set B) rendered as SVG in code — works offline and prints sharply. Labels page prints every active location.
The **scanner** page works with any keyboard-wedge (USB / Bluetooth) scanner: each scan types a code and Enter moves
to the next field; Enter on the quantity records the movement; scanning a location shows its contents.

## Permissions and API
`wms:read` (Owner, Operations, Production, Inventory, Viewer); `wms:manage` (locations) and `wms:move` (movements) —
Owner, Operations, Inventory.
`GET /api/v1/wms/warehouses/{id}/locations` · `GET /wms/warehouses/{id}/reconciliation` · `POST /wms/locations` ·
`POST /wms/locations/range` · `PATCH /wms/locations/{id}` · `GET /wms/scan/{code}` ·
`GET /wms/bin-stock?warehouseId=&itemId=&locationId=` · `GET|POST /wms/movements` ·
`GET /wms/suggest/putaway?warehouseId=&itemId=&lotId=` · `GET /wms/suggest/pick?warehouseId=&itemId=&quantity=`.

## Known limits (deliberate)
- Bins are a sub-ledger: receipts, issues and dispatches don't yet pick a bin automatically, so after those flows
  you put away / pick in the scanner (or correct with "unbin").
- No bin capacity, dimensions or weight; no zones, waves or task interleaving; no mobile-native app (the scanner
  page is a responsive web page).
- Labels encode location codes; item SKU labels can use the same encoder but have no print screen yet.
