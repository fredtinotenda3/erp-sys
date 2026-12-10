# Production calendar, routings and finite scheduling

Core (industry-agnostic). Code: `src/server/modules/scheduling/` — `calendar.ts` (pure working-time arithmetic),
`calendar-service.ts` (calendar + routings), `scheduler-service.ts`. Migration
`20261214100000_calendar_routing_scheduling`. Tests: `scheduling/__tests__/scheduling.test.ts`.
Screens: `/scheduling`, `/scheduling/[id]`, `/scheduling/calendar`, `/scheduling/routings`, `/scheduling/dispatch/[machineId]`.

## Production calendar
- Per branch: an IANA **time zone** (default UTC) and **shifts** — start and end as local HH:MM, on ISO weekdays
  (1 = Monday). End ≤ start means the shift crosses midnight; 24:00 is allowed as an end. Shifts are deactivated,
  not deleted.
- **Exceptions**: holiday / shutdown / other between two instants, for the whole branch, one work centre or one
  machine. They are cut out of working time.
- Maintenance work orders that are scheduled or in progress block their machine for their planned window
  (`docs/MAINTENANCE.md`).
- Working time of a machine = shifts − exceptions − planned maintenance. The same function feeds the scheduler, OEE
  planned time and maintenance KPIs, so they can't disagree. DST is handled by converting each local shift start
  through the zone's offset on that date.

## Routings
- Versioned per **made** item (finished good or WIP): **draft → active → archived**; at most one active per item
  (database-unique). Operations (seq, name, work centre, setup minutes, run minutes per unit) are editable only
  while the routing is a draft (database-enforced); a draft can be deleted. Activating archives the previous
  active version. To change an active routing, copy it to a new draft.

## The scheduler
One run schedules a branch's open jobs (planned, released, in progress) forward from a start instant over a horizon
(1–120 days), against real capacity:
1. **Sequence** by due date (job planned end, then priority), priority (urgent … low, then due date) or shortest total
   work. *Group by product* pulls later jobs of the same product up behind the first, so they share setups.
2. Quantity = planned − good output already recorded (last stage, reclassifications excluded).
3. Each operation goes on the machine of its work centre that **finishes it earliest**, no earlier than the previous
   operation's end and the machine's previous booking. Work pauses at a shift's end and resumes in the next window.
   If the machine's previous booking was the same product's same operation, the setup is skipped (changeover saved).
4. A job that has no active routing, needs a work centre with no usable machine, or doesn't fit in the horizon is
   listed as **unscheduled with the reason** — never half-scheduled.

Machines that are down, under maintenance, retired or have open downtime at run time are left out of the run.

Results are stored as an immutable **draft** schedule (rows can't be updated; database-enforced). The draft shows,
per job, start, finish, late-by and the finish in the currently published schedule, plus a per-machine timeline.
**Publishing** (`schedule:manage`) makes it the branch's dispatch list and supersedes the previous one (one published
per branch, database-unique). The **dispatch list** of a machine is its published operations from now on.

## Permissions
`schedule:read` (Owner, Operations, Production, Inventory, Operator, Viewer); `schedule:manage` and
`routing:manage` (Owner, Operations, Production).

## API
`GET|PATCH /api/v1/scheduling/calendars/{branchId}` · `POST …/calendars/{branchId}/shifts` ·
`PATCH /scheduling/shifts/{id}` · `POST …/calendars/{branchId}/exceptions` · `DELETE /scheduling/calendar-exceptions/{id}` ·
`GET /scheduling/routings?productItemId=` · `POST /scheduling/routings` (operations, or `copyFromId`) ·
`GET|PATCH|DELETE /scheduling/routings/{id}` · `POST /scheduling/routings/{id}/activate` ·
`GET /scheduling/schedules?branchId=` · `POST /scheduling/schedules` (run: `branchId, rule, groupByProduct, start?, horizonDays`) ·
`GET|DELETE /scheduling/schedules/{id}` · `POST /scheduling/schedules/{id}/publish` · `GET /scheduling/machines/{id}/dispatch`.

## Known limits (deliberate)
- Forward, finite, one operation at a time per machine; no backward scheduling, no gap back-filling (a later job is
  never slotted into an idle window ahead of an earlier-sequenced one), no operation overlap / transfer batches, no
  multi-resource constraints (labour, tooling, moulds).
- No automatic rescheduling on events: when a machine goes down, run the scheduler again and compare. A machine
  unavailable at run time is out for the whole horizon.
- Sequence-dependent setup is "same product, same operation → no setup"; no setup matrix.
- Job stages (shop floor) and routing operations are separate: the routing plans, stages record execution.
