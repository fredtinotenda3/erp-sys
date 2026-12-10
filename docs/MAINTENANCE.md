# Preventive and corrective maintenance

Core. Code: `src/server/modules/maintenance/maintenance-service.ts`. Migration `20261214110000_maintenance`.
Tests: `maintenance/__tests__/maintenance.test.ts`. Screens: `/maintenance/work-orders/**`, `/maintenance/plans`,
`/maintenance/kpis`. Builds on the existing machines, downtime records and asset register.

## Plans (preventive)
- Per machine: tasks, estimated minutes, an interval **in days and/or running hours** (running hours = run minutes
  recorded on the machine's time records), counting from a start date or the last completion.
- State: ok / due soon (within 7 days) / overdue / inactive; next due date and hours remaining are computed, never
  stored.
- **Raise due preventive work** creates one work order per plan and due date (database-unique, so repeating it is
  harmless) for plans due within 14 days.

## Work orders (MWO-00001)
- Preventive (from a plan) or corrective (reported fault; may name the downtime record it fixes).
- **open → scheduled → in progress → completed**, or cancelled with a reason (database-guarded transitions).
- **Scheduling** books a planned window: the production calendar blocks the machine then, so the finite scheduler
  plans around it.
- **Start** opens a downtime record (planned maintenance for preventive, breakdown for corrective — or links the
  breakdown already open) and marks the machine down. **Complete** closes that downtime, makes the machine available,
  records resolution, failure code, root cause, labour minutes and rate, contractor cost, and moves the plan on
  (last done date and running hours).
- **Spare parts** are issued from stock through `stock-core` (movement type `maintenance_issue`, reference the work
  order), at the stock's average cost at that moment; the issue record is append-only. Insufficient stock is refused.
- Cost per currency = parts (at issue cost) + labour + contractor; never summed across currencies. Unknown costs
  stay unknown.

## KPIs (per machine, default last 90 days)
Availability (operating ÷ planned time from the calendar), MTTR and MTBF (breakdowns only), preventive compliance
(completed by the due date ÷ due in the period), cost per currency. No calendar → availability, MTBF unavailable.

## Permissions
`maintenance:read` (Owner, Operations, Production, Inventory, Operator, Viewer); `maintenance:manage` (plans, work
orders, scheduling, cancelling — Owner, Operations, Production); `maintenance:execute` (start, complete, issue parts —
also Operator).

## Known limits (deliberate)
- No condition-based / sensor triggers, no meter readings other than recorded run time, no technician scheduling or
  skills, no spare-part reservations or reorder suggestions beyond MRP's normal stock view.
- Maintenance cost is not posted to the ledger automatically (parts leave stock at cost; book labour and contractor
  invoices through payables as usual).
