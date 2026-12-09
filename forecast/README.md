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

## By the half-hour

The tab's half-hour card isn't a second model: the Worker (`worker/src/forecast.js`, `/api/forecast/hours`)
spreads each store's day forecast over its half-hours the way the same weekday went around the same date a year
earlier (7 of that weekday, the odd one out each way trimmed). Evenings move with daylight, so this beats the
last few weeks: backtested over 2026, about 2% of a day's sales landed in the wrong hour, against 5–7% with the
last 8 weeks' shape. A holiday follows the same holiday a year earlier, from the calendar this run loads
(`holidays` in `forecast_meta`); a store with no sales a year earlier uses its last 8 weeks, shifted by how the
other stores' hours moved over the same stretch a year before. Today's rest-of-day figure uses the same shape.

Half-hours come from `hourly_sales.net_sales_h1`, each hour's sales in its first half (:00–:29; the second
half is the rest). The Toast sync records it from migration `0011` on, and the nightly backfill re-pulls the
14 months before that. Until every day a shape reads has it, the card stays by the hour (*Hour by hour*).

## Refreshing the forecast

**Automatic, weekly.** `.github/workflows/forecast-refresh.yml` runs every Monday morning, started by the
Worker's cron trigger (`25 15 * * MON`, after the nightly re-sync closes Sunday), with GitHub's own schedule
as a later backup that skips if the forecast was already made that day. It:

1. exports daily sales from D1 through yesterday (`run_dates.py` works out every date from the run date);
2. fetches weather since `inputs.py`'s last observed day (`weather.py`: NOAA NCEI observations, with
   Open-Meteo filling the days NCEI doesn't have yet and the next 7 days);
3. runs `forecast.py` (backtests on the last four 3-month windows, then the final fit);
4. loads it with `export_sql.py --through auto`: the end of the current fiscal year, or at least 8 weeks
   ahead, replacing the three forecast tables.

The job prints only counts and dates (this repository and its Actions logs are public) and commits
nothing. Run it any time from *Actions → Forecast refresh → Run workflow*, optionally as of a past date.

**What still needs a person, about once a year:** the school-break, event and Easter calendars in
`inputs.py` run through fiscal 2027. When a refresh would load past `INPUTS_THROUGH` in `run_dates.py`
(around November 2027) the job stops with a message saying so: extend the calendars, then raise
`INPUTS_THROUGH`. Weather observed before the last refresh can also be folded into `RAIN`/`HOT` in
`inputs.py` (and `WEATHER_OBS_END` moved up); `weather.py` only reaches 92 days back.

**By hand**, from `forecast/` (needs `pandas numpy scikit-learn holidays`):

```bash
# sales_daily.csv: columns locationId,location,date,netSales (see the workflow's "Export sales" step)
RUN_DATE=2026-12-07 python3 weather.py          # optional; without it, inputs.py's weather is used
RUN_DATE=2026-12-07 python3 forecast.py
RUN_DATE=2026-12-07 python3 export_sql.py --assets assets --through auto --made 2026-12-07 --out out/forecast.sql
npx wrangler d1 execute fishshops --remote --file forecast/out/forecast.sql
```

The SQL replaces forecast rows from the run's first date onward and the meta rows (run, accuracy, drivers,
tourism, school breaks, holidays); earlier
forecast rows stay, so past weeks can be compared with actual sales. Nothing else in D1 is touched.
