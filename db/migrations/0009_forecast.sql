-- Sales forecast shown on the Forecasting tab. Loaded by forecast/export_sql.py
-- (see forecast/README.md); the dashboard only reads these tables.
-- IF NOT EXISTS so a forecast load that creates them first doesn't break this migration.

-- One row per location per business date.
CREATE TABLE IF NOT EXISTS forecast_daily (
  location_id   TEXT NOT NULL,
  business_date TEXT NOT NULL,
  forecast      REAL NOT NULL,   -- net sales
  lo80          REAL,            -- 80% range
  hi80          REAL,
  drivers       TEXT,            -- holidays, events, tourism periods, '; '-separated
  PRIMARY KEY (location_id, business_date)
) WITHOUT ROWID;

-- Monday-Sunday weeks. location_id 'ALL' holds the range for all locations combined
-- (store ranges can't simply be added up).
CREATE TABLE IF NOT EXISTS forecast_weekly (
  location_id TEXT NOT NULL,
  week_of     TEXT NOT NULL,     -- Monday
  forecast    REAL NOT NULL,
  lo80        REAL,
  hi80        REAL,
  PRIMARY KEY (location_id, week_of)
) WITHOUT ROWID;

-- JSON blobs: run (when/through what date), accuracy, drivers, tourism, school breaks.
CREATE TABLE IF NOT EXISTS forecast_meta (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
