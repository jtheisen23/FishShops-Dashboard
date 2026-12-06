"""Dates for one forecast run, all derived from the run date.

RUN_DATE (YYYY-MM-DD) sets it; the default is today in San Diego, where every
store is. Sales are used through the day before; the forecast starts on the
Monday of the run's week (so this week shows booked + forecast) and is loaded
through the end of the current fiscal year, or at least 8 weeks ahead.
"""
import os, datetime as dt
from zoneinfo import ZoneInfo
import pandas as pd

D = pd.Timestamp
RUN = D(os.environ.get("RUN_DATE") or dt.datetime.now(ZoneInfo("America/Los_Angeles")).date().isoformat())
SALES_END = RUN - pd.Timedelta(days=1)                       # last complete day
WEEK_START = RUN - pd.Timedelta(days=RUN.dayofweek)          # Monday of the run's week
# The calendars in inputs.py (school breaks, events) end with fiscal 2027;
# loading past that needs them extended first.
INPUTS_THROUGH = D("2028-01-02")

def fy_start(y):
    """Fiscal year y starts on the Monday nearest Jan 1 (4-4-5, Monday-Sunday weeks)."""
    j1 = D(f"{y}-01-01")
    back = j1 - pd.Timedelta(days=j1.dayofweek)
    return back if (j1 - back).days <= 3 else back + pd.Timedelta(days=7)

def fiscal_year(d):
    d = D(d); y = d.year + 1
    while fy_start(y) > d: y -= 1
    return y

# Load through the end of this fiscal year, or the Sunday at least 8 weeks out.
_fy_end = fy_start(fiscal_year(RUN) + 1) - pd.Timedelta(days=1)
_ahead = RUN + pd.Timedelta(days=56)
_ahead = _ahead + pd.Timedelta(days=(6 - _ahead.dayofweek))
LOAD_THROUGH = max(_fy_end, _ahead)
# Fiscal year for the period/quarter plan: the one 8 weeks out.
PLAN_FY = fiscal_year(_ahead)
FORECAST_END = fy_start(PLAN_FY + 1) - pd.Timedelta(days=1)
