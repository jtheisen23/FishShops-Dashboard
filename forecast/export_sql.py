"""Turns a forecast run (the JSON files forecast.py writes to assets/) into SQL
that replaces the dashboard's forecast tables.

    python3 export_sql.py --assets assets --through 2027-01-03 --out out/forecast.sql
    npx wrangler d1 execute fishshops --remote --file forecast/out/forecast.sql

--through cuts the forecast at a date (for example the end of a fiscal year
while next year's plans are still open). The output holds sales figures, so it
goes to out/, which is git-ignored: never commit it to this public repository.
"""
import argparse, json, os
from datetime import date

p = argparse.ArgumentParser()
p.add_argument("--assets", default="assets")
p.add_argument("--through", default=None, help="last forecast date to load (YYYY-MM-DD), or 'auto': the end of this fiscal year, at least 8 weeks out")
p.add_argument("--made", default=date.today().isoformat(), help="date the forecast was made")
p.add_argument("--note", default="", help="one line shown under the forecast on the tab")
p.add_argument("--out", default="out/forecast.sql")
a = p.parse_args()
if a.through == "auto":
    import run_dates as R
    if R.LOAD_THROUGH > R.INPUTS_THROUGH:
        raise SystemExit(f"Loading through {R.LOAD_THROUGH.date()} needs the school, event and holiday calendars in inputs.py "
                         f"extended past {R.INPUTS_THROUGH.date()} (then raise INPUTS_THROUGH in run_dates.py).")
    a.through = R.LOAD_THROUGH.strftime("%Y-%m-%d")

def rows(name):
    return json.load(open(os.path.join(a.assets, f"{name}.json")))["rows"]

def q(v):
    if v is None: return "NULL"
    if isinstance(v, (int, float)): return repr(round(float(v), 2))
    return "'" + str(v).replace("'", "''") + "'"

daily = [r for r in rows("forecast_daily") if not a.through or r["date"] <= a.through]
weekly = [r for r in rows("forecast_weekly") if r["days"] == 7 and (not a.through or r["weekOf"] <= a.through)]
through = max(r["date"] for r in daily)
meta = {
    "run": {"made": a.made, "through": through, "note": a.note},
    "accuracy": rows("accuracy"),
    "drivers": rows("drivers"),
    "tourism": rows("tourism"),
    "windows": rows("tourism_windows"),
    # Named holidays, for the hourly shapes (a run from before this file existed has none).
    "holidays": rows("holidays") if os.path.exists(os.path.join(a.assets, "holidays.json")) else [],
}

migration = open(os.path.join(os.path.dirname(__file__), "..", "db", "migrations", "0009_forecast.sql")).read()
# Replace this run's dates only: earlier rows stay, so each past week keeps the
# forecast made at its start and can be compared with what Toast recorded.
first = min(r["date"] for r in daily)
out = [migration, f"DELETE FROM forecast_daily WHERE business_date >= {q(first)};",
       f"DELETE FROM forecast_weekly WHERE week_of >= {q(first)};", "DELETE FROM forecast_meta;"]
for i in range(0, len(daily), 200):
    out.append("INSERT INTO forecast_daily (location_id, business_date, forecast, lo80, hi80, drivers) VALUES\n" + ",\n".join(
        f"({q(r['locationId'])}, {q(r['date'])}, {q(r['forecast'])}, {q(r['lo80'])}, {q(r['hi80'])}, {q(r['drivers'] or None)})" for r in daily[i:i + 200]) + ";")
out.append("INSERT INTO forecast_weekly (location_id, week_of, forecast, lo80, hi80) VALUES\n" + ",\n".join(
    f"({q(r['locationId'])}, {q(r['weekOf'])}, {q(r['forecast'])}, {q(r['lo80'])}, {q(r['hi80'])})" for r in weekly) + ";")
for k, v in meta.items():
    out.append(f"INSERT INTO forecast_meta (key, value) VALUES ({q(k)}, {q(json.dumps(v))});")

os.makedirs(os.path.dirname(a.out) or ".", exist_ok=True)
open(a.out, "w").write("\n".join(out) + "\n")
print(f"{a.out}: {len(daily)} daily rows through {through}, {len(weekly)} weekly rows")
