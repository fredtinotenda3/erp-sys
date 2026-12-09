-- READ-ONLY diagnostic for the finished-goods receipt unit-cost defect fixed on 2026-12-09
-- (finished-goods-service.ts posted the BATCH TOTAL cost as the movement's PER-UNIT cost, so
-- finished-goods stock was over-valued by a factor of the batch quantity, and that inflated
-- average then flowed into dispatches' cost of goods and the FG valuation report).
--
-- Run against any database that received finished goods BEFORE the fix (e.g. the Neon dev/demo DB):
--   psql "$RUNTIME_DATABASE_URL" -f scripts/check-fg-receipt-unit-cost.sql
-- It changes nothing. The stock ledger is append-only, so affected rows are corrected with an
-- offsetting, reasoned valuation adjustment (or, for a demo database, by re-seeding) -- never by
-- editing history. Zero rows = nothing affected.
SELECT b.batch_number,
       m.id                                  AS movement_id,
       m.occurred_at,
       b.good_qty,
       m.currency,
       m.unit_cost                           AS posted_unit_cost,
       round((cl.material_cost + COALESCE(cl.labour_cost, 0)) / b.good_qty, 4) AS correct_unit_cost,
       round(m.unit_cost * b.good_qty - (cl.material_cost + COALESCE(cl.labour_cost, 0)), 4) AS overstatement
  FROM finished_goods_batch b
  JOIN stock_movement m
    ON m.id = b.produced_movement_id
   AND m.movement_type = 'finished_goods_receipt'
  JOIN finished_goods_batch_cost_line cl
    ON cl.batch_id = b.id
   AND cl.currency = m.currency
 WHERE b.good_qty > 1
   AND abs(m.unit_cost - (cl.material_cost + COALESCE(cl.labour_cost, 0)) / b.good_qty) > 0.0001
 ORDER BY m.occurred_at;
