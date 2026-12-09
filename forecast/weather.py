"""Weather for the days inputs.py doesn't cover yet: observed rain and highs
since its last observed day, and a 7-day forecast. Writes weather_recent.json,
which inputs.py reads when present.

Observed: NOAA NCEI daily summaries, San Diego Lindbergh Field (USW00023188),
the same station as inputs.py. NCEI runs a few days behind, so the days it
doesn't have yet, and the next 7 days, come from Open-Meteo (same location).
Rain in inches; hot = daily high >= 80F. Public data, no keys.
"""
import json, sys, urllib.request, urllib.parse, datetime as dt
from zoneinfo import ZoneInfo
import pandas as pd
import inputs, run_dates as R

STATION = "USW00023188"
LAT, LON = 32.7336, -117.1831

def get(url):
    with urllib.request.urlopen(urllib.request.Request(url, headers={"User-Agent": "fishshops-forecast"}), timeout=60) as r:
        return json.load(r)

start = inputs.WEATHER_OBS_END + pd.Timedelta(days=1)
obs_end = R.SALES_END
fc_end = R.RUN + pd.Timedelta(days=6)
days = {}
sources = {"ncei": 0, "open-meteo": 0}

try:
    if start > obs_end:
        raise LookupError("no observed days needed")
    q = urllib.parse.urlencode(dict(dataset="daily-summaries", stations=STATION, dataTypes="PRCP,TMAX", units="standard",
                                    startDate=start.strftime("%Y-%m-%d"), endDate=obs_end.strftime("%Y-%m-%d"), format="json"))
    for r in get(f"https://www.ncei.noaa.gov/access/services/data/v1?{q}"):
        if r.get("PRCP") in (None, "") or r.get("TMAX") in (None, ""):
            continue
        days[r["DATE"][:10]] = dict(rain=float(r["PRCP"]), hot=float(r["TMAX"]) >= 80, source="ncei")
        sources["ncei"] += 1
except LookupError:
    pass
except Exception as e:
    print(f"NCEI unavailable ({type(e).__name__}); using Open-Meteo for observed days", file=sys.stderr)

# Open-Meteo counts past_days and forecast_days from its own today (San Diego), not the
# run date: count from there, so a run as of an earlier date still gets its first days.
today = pd.Timestamp(dt.datetime.now(ZoneInfo("America/Los_Angeles")).date())
past = max(1, (today - start).days + 1)
if past > 92:
    sys.exit(f"inputs.py weather ends {inputs.WEATHER_OBS_END.date()}; Open-Meteo only fills 92 days back. Extend RAIN/HOT in inputs.py.")
ahead = min(16, max(1, (fc_end - today).days + 1))
q = urllib.parse.urlencode(dict(latitude=LAT, longitude=LON, daily="precipitation_sum,temperature_2m_max", temperature_unit="fahrenheit",
                                precipitation_unit="inch", timezone="America/Los_Angeles", past_days=past, forecast_days=ahead))
om = get(f"https://api.open-meteo.com/v1/forecast?{q}")["daily"]
for d, p, t in zip(om["time"], om["precipitation_sum"], om["temperature_2m_max"]):
    if d < start.strftime("%Y-%m-%d") or d > fc_end.strftime("%Y-%m-%d") or d in days or p is None or t is None:
        continue
    days[d] = dict(rain=float(p), hot=float(t) >= 80, source="open-meteo")
    sources["open-meteo"] += 1

missing = [d.strftime("%Y-%m-%d") for d in pd.date_range(start, fc_end) if d.strftime("%Y-%m-%d") not in days]
if missing:
    sys.exit(f"No weather for {len(missing)} day(s), first {missing[0]}")
json.dump(dict(obs_end=obs_end.strftime("%Y-%m-%d"), forecast_end=fc_end.strftime("%Y-%m-%d"), days=days), open("weather_recent.json", "w"), indent=1)
rainy = sum(1 for v in days.values() if v["rain"] >= 0.1); hot = sum(1 for v in days.values() if v["hot"])
print(f"weather {start.date()}..{fc_end.date()}: {sources['ncei']} days NCEI, {sources['open-meteo']} days Open-Meteo; {rainy} rainy, {hot} hot")
