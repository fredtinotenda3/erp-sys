# Purchase requisitions

Core. Code: `src/server/modules/purchasing/requisition-service.ts`. Schema: migration `20261213100000_purchase_requisitions`.
Tests: `src/server/modules/purchasing/__tests__/requisitions.test.ts`. Screens: `/purchasing/requisitions/**`. API:
`/api/v1/requisitions/**`.

## Flow
1. **Raise** (draft, `PR-00001`): branch, purpose, needed-by date, lines (item, quantity in the item's unit, line needed-by,
   optional **estimated** unit price with currency). Only purchasable, active items. Edit while a draft (requester only).
2. **Submit** for approval; the requester can **withdraw** back to draft while it waits.
3. **Approve / reject** (reject needs a reason) by a holder of `requisition:approve` who is **not the requester** —
   segregation of duties enforced by the service and a database trigger.
4. **Order**: a buyer (`purchase_order:create`) picks approved lines, a supplier, a currency and enters the **real unit
   prices** (estimates are shown, never copied); one **draft purchase order** is created per conversion, with the
   requisition referenced in its notes. A line can be split across orders and suppliers; ordered quantity =
   conversions whose PO isn't cancelled, so **cancelling a PO frees the quantity**. Over-ordering is refused by the
   database even under concurrency. Blocked suppliers can't be chosen.
5. **Cancel** with a reason: requester or approver while draft/submitted; an approver once approved (existing POs stay).

Requisitions are never deleted; conversions are append-only. Estimated totals are per currency; lines without an
estimate are counted, not guessed.

## Permissions
`requisition:create` (Owner, Operations, Production, Inventory), `requisition:read` (those + Finance),
`requisition:approve` (Owner, Operations, Finance). Branch-scoped.

## Known limits
- One approval level (no amount thresholds or multi-step chains; the approvals module is not used for requisitions).
- No RFQ / quotation comparison step; the buyer enters prices directly.
- Services / non-stock purchases need an item (bills can still be standalone).
