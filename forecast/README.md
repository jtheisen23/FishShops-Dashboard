# Sales forecast

Python model behind the dashboard's **Forecasting** tab. It forecasts daily net sales per
location and writes the results to D1 (`forecast_daily`, `forecast_weekly`, `forecast_meta`);
the Worker only reads them (`/api/forecast`, sales section, the user's own locations).

**No sales figures belong in this repository** (it is public). Inputs and outputs stay in
`sales_daily.csv`, `assets/` and `out/`, which are git-ignored.

## The model

`model.py` fits one ridge regression on the log of daily net sales across all locations:

- each location's level and weekday pattern; a shared seasonal curve with small per-store adjustments
- holidays (`inputs.py`), Lent and Lent Fridays, Thanksgiving and Christmas closed
- weather: rain and 80°F+ days from NOAA (San Diego airport); the next 7 days from the NWS
  forecast, later days at each month's normal odds
- local events (street fairs, parades of lights, Comic-Con, County Fair, Del Mar racing)
- tourism: spring breaks and summer vacation in Los Angeles Unified, Mesa (Phoenix) and San
  Diego Unified, with a per-store effect and a summer weekday boost
- a fading opening lift for Oceanside (opened January 8, 2026)

`backtest.py` holds back recent months and compares the forecast with Toast; `forecast.py`
runs the backtests, fits on all history and writes the JSON files in `assets/`. It uses a
4-4-5 fiscal calendar on Monday–Sunday weeks, starting on the Monday nearest January 1.

Price changes, catering and other new programs are not in the model.

## Refreshing the forecast

1. Export daily sales to `forecast/sales_daily.csv` (columns `locationId,location,date,netSales`):

   ```bash
   npx wrangler d1 execute fishshops --remote --json --command \
     "SELECT location_id AS locationId, location_id AS location, business_date AS date, net_sales AS netSales FROM daily_sales" \
     | python3 -c "import json,sys,csv; r=json.load(sys.stdin)[0]['results']; w=csv.DictWriter(open('forecast/sales_daily.csv','w'),r[0].keys()); w.writeheader(); w.writerows(r)"
   ```

2. Update the dates in `inputs.py` (rain and heat since the last run, the NWS 7-day forecast,
   events and school calendars), then run the model (needs `pandas numpy scikit-learn holidays`):

   ```bash
   cd forecast && python3 forecast.py
   ```

3. Load it. `--through` stops the forecast at a date, for example the end of a fiscal year:

   ```bash
   python3 export_sql.py --assets assets --through 2027-01-03 --note "" --out out/forecast.sql
   npx wrangler d1 execute fishshops --remote --file forecast/out/forecast.sql
   ```

The SQL replaces the three forecast tables in one go; nothing else in D1 is touched.
