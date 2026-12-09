-- Half-hours for the Forecasting tab's hour-by-hour card: each hour's orders
-- and net sales in its first half (:00-:29); the second half is the hour less
-- these. Columns rather than rows, so the regular syncs write no extra D1 rows.
-- NULL: synced before half-hours were recorded (the nightly backfill re-pulls
-- them, see etl/src/index.js --half-hours-only).
ALTER TABLE hourly_sales ADD COLUMN orders_h1 INTEGER;
ALTER TABLE hourly_sales ADD COLUMN net_sales_h1 REAL;
