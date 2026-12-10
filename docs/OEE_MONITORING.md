# OEE and production monitoring

Core. Code: `src/server/modules/scheduling/oee-service.ts`. No new tables: it reads the production calendar, downtime
records, job stages, routings, production output, machine time records and the published schedule. Tests:
`scheduling/__tests__/oee.test.ts`. Screens: `/monitoring` (live board + schedule adherence), `/monitoring/oee`.

## OEE per machine (local dates from–to, at most 93 days, measured up to now)
| Figure | From |
|---|---|
| Planned production time | the machine's working windows (shifts − holidays / shutdowns) − **planned-maintenance downtime** recorded |
| Unplanned stop time | every other downtime category (breakdown, changeover, no material, no operator, other), only where it falls inside planned time; also broken down by category |
| Operating time | planned − unplanned |
| Availability | operating ÷ planned |
| Performance | ideal minutes for the units counted ÷ operating time. Ideal minutes per unit = the job stage's expected run minutes ÷ planned quantity, else the product's active routing operation on the machine's work centre |
| Quality | first-pass good ÷ (good + scrap + rework) |
| OEE | availability × performance × quality |

Output counts against a machine when recorded on a job stage assigned to that machine. Output on a stage with no
machine is attributed only when that job's machine-time records in the period are all on one machine (flagged
"allocated"); otherwise it is reported as unattributed, never guessed.

**Nulls, never zeros:** no shifts → no planned time → availability and OEE unavailable (performance then uses the run
minutes operators recorded, and says so); any counted unit without an ideal rate → performance unavailable, with the
reason; no output → performance and quality unavailable. Performance above 100% is shown with a note (the ideal rate
is slower than reality). The branch roll-up is time-weighted from the components of machines with a full OEE, not an
average of percentages.

## Live board
Per machine: status, open downtime (category, reason, how long), the job stage running on it, the next operation in
the published schedule, today's (branch-local) good and total output, and the quantity the published schedule
planned to finish on it by now.

## Schedule adherence
Against the branch's published schedule, per job: planned vs actual start and finish, state (finished on time /
late, overdue, in progress, should have started, upcoming, cancelled). Adherence = finished on time ÷ jobs due so far.

## Permissions and API
`schedule:read`. `GET /api/v1/monitoring/oee?branchId=&from=&to=&machineId=` · `GET /monitoring/board/{branchId}` ·
`GET /monitoring/adherence/{branchId}`.

## Known limits (deliberate)
- The calendar has no history: shifts count for the whole period, including days before they were set up, so
  choose periods that start after the calendar was defined.
- Minute-level accuracy from recorded events; no machine signals (PLC / IoT) or micro-stop detection.
- Changeover counts as an availability loss (standard OEE); there is no separate setup-reduction view.
- Adherence compares job finish with the schedule's last operation; operation-level adherence needs operation
  completion events that stages don't record per routing operation.
