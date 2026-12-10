# Quality management: inspection stages, NCR, CAPA, SPC, calibration

Core. Code: `src/server/modules/quality-management/qms-service.ts` (plus `production/quality-plan-service.ts` for
plans). Migration `20261214120000_qms`. Tests: `quality-management/__tests__/qms.test.ts`. Screens:
`/quality/incoming/**`, `/quality/ncrs/**`, `/quality/capas`, `/quality/spc`, `/quality/instruments/**`.

## Inspection stages
Inspection plans now carry a **stage**: *incoming* (goods receipts), *in-process* (default, existing behaviour) or
*final*. Job inspections work as before.

**Incoming inspection (IQC)**: receipts of the last 30 days for items with an active incoming plan form the queue.
An inspection records the sample, defective units and a measurement per characteristic, optionally with the
instrument used. Any defective unit or out-of-limit measurement **fails** it and raises an **NCR** automatically,
linked to the item, goods receipt and supplier, describing what failed. IQC records quality only: it does not move
or block stock — quarantine or return through the usual stock flows.

## Non-conformances (NCR-00001)
- Sources: incoming, in-process, final, customer (complaints — must name the customer), supplier, internal.
  Severity minor / major / critical. Optional item, lot, quantity, job, receipt, inspection, supplier, customer.
- **open → investigating → dispositioned → closed**, or cancelled (with a reason) before disposition.
  Disposition: use as is, rework, scrap, return to supplier, other. Closing needs a root cause and **every CAPA
  verified or cancelled** (checked by the service and by a database trigger). Closed and cancelled are final.
- Supplier quality (inspections, pass rate, defect rate, NCRs by status) is available per supplier.

## CAPA (CAPA-00001)
- Corrective or preventive, optionally under an NCR; owner, due date (overdue is flagged).
- **open → implemented** (the owner, or a QMS manager, records the action taken) **→ verified** by someone with
  `capa:verify` **who did not implement it** (service and database), or rejected as not effective (back to open,
  with the reason kept). Open CAPAs can be cancelled.

## SPC
Individuals / moving-range charts per characteristic, from job inspections and incoming inspections together, last
N points (5–500). Centre line x̄; limits x̄ ± 2.66·MR̄; MR chart UCL 3.267·MR̄. Signals: a point beyond the limits,
8 in a row on one side of the centre line, 6 in a row steadily rising or falling. Capability with σ = MR̄ / 1.128:
Cp (needs both spec limits) and Cpk (either). Fewer than 5 points: no limits ("not enough data").

## Calibration
- Instruments: code, name, location, interval in days; status in service / out of service / retired.
- A calibration record (append-only) is pass, adjusted or fail. Pass / adjusted puts the instrument in service until
  calibration date + interval; fail takes it out of service.
- An instrument that is out of service or past its due date **can't be used** on a measurement (database trigger).

## Permissions
`quality:read` (existing roles); `qms:manage` (raise / progress NCRs, CAPAs, record IQC — Owner, Operations,
Production, Inventory); `capa:verify` (Owner, Operations); `calibration:manage` (Owner, Operations, Production).

## API
`/api/v1/quality/ncrs` (GET filters `status, source, supplierId, open`; POST) · `/quality/ncrs/{id}` (GET; PATCH
`action: investigate | disposition | close | cancel | update`) · `/quality/capas` (GET `status, mine`; POST) ·
`/quality/capas/{id}` · `POST /quality/capas/{id}/progress` (`action: implement | verify | reject | cancel`, `note`) ·
`/quality/capa-owners` · `/quality/incoming` (GET queue `days`; POST inspection) · `/quality/incoming/{id}` ·
`/quality/spc` (characteristics) · `/quality/spc/{characteristicId}?limit=&from=` · `/quality/instruments` (GET, POST) ·
`/quality/instruments/{id}` · `POST /quality/instruments/{id}/calibrations` · `POST /quality/instruments/{id}/retire` ·
`/quality/supplier-quality/{supplierId}`.

## Known limits (deliberate)
- Instruments are linked on incoming-inspection measurements only (job measurements don't record an instrument yet).
- No sampling plans (AQL tables), no X̄-R charts for subgrouped data, no attribute charts (p, np, c, u), no
  Western Electric zone rules beyond the three above.
- IQC doesn't change stock acceptance; an NCR's disposition is a decision record, not a stock movement.
- No document control, audits or training records.
