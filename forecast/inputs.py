"""Calendar, weather and local-event inputs for the Fish Shop sales forecast.

Weather: NOAA NCEI daily summaries, San Diego Lindbergh Field (USW00023188),
used for all four coastal locations. Rain in inches; hot = daily high >= 80F.
Events: verified dates where found; (est) = recurring date pattern, not confirmed.
"""
import datetime as dt
import numpy as np
import pandas as pd

D = pd.Timestamp

# ---- Rain (inches), every day with measurable rain --------------------------
RAIN = {
 # 2025
 "2025-01-26":.06,"2025-01-27":.15,"2025-02-07":.17,"2025-02-12":.12,"2025-02-13":.63,
 "2025-03-02":.04,"2025-03-03":.03,"2025-03-05":.17,"2025-03-06":.59,"2025-03-07":.02,
 "2025-03-11":.91,"2025-03-12":.02,"2025-03-13":.75,"2025-03-14":.28,"2025-03-17":.01,
 "2025-03-31":.09,"2025-04-03":.01,"2025-04-26":.01,"2025-04-27":.01,"2025-04-28":.19,
 "2025-05-03":.01,"2025-05-04":.03,"2025-05-05":.04,"2025-05-13":.05,"2025-05-17":.02,
 "2025-06-07":.01,"2025-08-28":.05,"2025-09-17":.22,"2025-09-18":.23,"2025-09-21":.01,
 "2025-10-09":.02,"2025-10-14":.39,"2025-11-13":.03,"2025-11-14":.04,"2025-11-15":1.35,
 "2025-11-16":.01,"2025-11-17":.82,"2025-11-18":.27,"2025-11-20":.51,"2025-11-21":.07,
 "2025-12-23":.03,"2025-12-24":.51,"2025-12-26":.25,"2025-12-27":.04,"2025-12-31":.38,
 # 2026
 "2026-01-01":2.08,"2026-01-02":.11,"2026-01-03":.15,"2026-01-04":.12,"2026-01-05":.62,
 "2026-01-23":.02,"2026-02-11":.23,"2026-02-16":.89,"2026-02-17":.14,"2026-02-18":.13,
 "2026-02-19":.41,"2026-04-11":.03,"2026-04-12":.08,"2026-04-13":.03,"2026-04-25":.03,
 "2026-04-26":.03,"2026-04-27":.03,"2026-05-04":.08,"2026-05-05":.14,"2026-05-29":.02,
 "2026-09-27":.02,"2026-10-10":.73,"2026-10-11":.29,"2026-10-12":.02,"2026-10-21":.23,
 "2026-10-23":.27,"2026-10-29":.01,"2026-10-30":.02,"2026-10-31":.11,"2026-11-01":.11,
 "2026-11-13":.66,"2026-11-14":.16,"2026-11-16":.25,"2026-11-19":.40,"2026-11-20":.01,
 "2026-12-01":2.15,
}
HOT = """2025-02-27 2025-05-10 2025-06-01 2025-07-15 2025-08-21 2025-08-23 2025-08-27 2025-08-28
2025-08-29 2025-08-30 2025-08-31 2025-09-01 2025-09-02 2025-09-03 2025-09-07 2025-09-16 2025-09-17
2025-09-18 2025-10-18 2025-10-19 2025-10-29 2025-10-30 2025-11-27 2025-12-09 2025-12-10
2026-01-15 2026-01-31 2026-02-04 2026-02-08 2026-02-27 2026-02-28 2026-03-08 2026-03-12 2026-03-13
2026-03-17 2026-03-18 2026-03-19 2026-03-20 2026-04-04 2026-07-15 2026-07-20 2026-07-21 2026-07-26
2026-08-01 2026-08-02 2026-08-06 2026-08-07 2026-08-08 2026-08-09 2026-08-10 2026-08-11 2026-08-12
2026-08-17 2026-08-20 2026-08-21 2026-08-22 2026-08-23 2026-08-24 2026-08-25 2026-08-26 2026-08-27
2026-08-28 2026-08-29 2026-08-30 2026-09-05 2026-09-06 2026-09-07 2026-09-08 2026-09-09 2026-09-10
2026-09-26 2026-10-02 2026-10-03 2026-10-04 2026-10-05 2026-10-06 2026-10-07 2026-10-08 2026-10-09
2026-10-15 2026-10-16 2026-10-17 2026-10-18 2026-11-06 2026-11-07 2026-11-08 2026-11-09 2026-11-10
2026-11-11""".split()
WEATHER_OBS_END = D("2026-12-04")
# NWS forecast 12/5-12/11/2026: sunny, highs 67-71F, no rain -> rain 0, hot 0.
NWS_FORECAST_END = D("2026-12-11")

# A weekly refresh adds the days since then (weather.py -> weather_recent.json):
# observed rain and highs, then a 7-day forecast; later days use climatology.
import json as _json, os as _os
_recent = _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), "weather_recent.json")
if _os.path.exists(_recent):
    _w = _json.load(open(_recent))
    _hot = set(HOT)
    for _d, _v in _w["days"].items():
        if _v["rain"] >= 0.01: RAIN[_d] = round(_v["rain"], 2)
        else: RAIN.pop(_d, None)
        if _v["hot"]: _hot.add(_d)
        else: _hot.discard(_d)
    HOT = sorted(_hot)
    WEATHER_OBS_END = D(_w["obs_end"])
    NWS_FORECAST_END = D(_w["forecast_end"])

# ---- Lent / Easter (big for a seafood concept) ------------------------------
EASTER = {2025: D("2025-04-20"), 2026: D("2026-04-05"), 2027: D("2027-03-28")}

# ---- Local events: (name, location ids, list of (start, end)) ---------------
EVENTS = [
 ("Encinitas street fair", ["EN"], [("2025-04-26","2025-04-27"),  # (est) last wknd of April
                                     ("2025-11-23","2025-11-23"),
                                     ("2026-04-25","2026-04-26"),
                                     ("2026-11-22","2026-11-22"),
                                     ("2027-04-24","2027-04-25"),  # (est)
                                     ("2027-11-21","2027-11-21")]),# (est)
 ("Encinitas holiday parade", ["EN"], [("2025-12-06","2025-12-06"),  # (est) 1st Sat Dec
                                        ("2026-12-05","2026-12-05"),
                                        ("2027-12-04","2027-12-04")]),
 ("Pacific BeachFest", ["PB"], [("2025-10-04","2025-10-04"),("2026-10-03","2026-10-03"),
                                ("2027-10-02","2027-10-02")]),  # (est)
 ("PB holiday parade / Santa Run", ["PB"], [("2025-12-13","2025-12-13"),
                                            ("2026-12-12","2026-12-12"),  # (est) 2nd Sat Dec
                                            ("2027-12-11","2027-12-11")]),
 ("Mission Bay Parade of Lights", ["PB"], [("2025-12-13","2025-12-13"),("2026-12-12","2026-12-12"),
                                           ("2027-12-11","2027-12-11")]),
 ("SD Bay Parade of Lights", ["PL"], [("2025-12-14","2025-12-14"),("2025-12-21","2025-12-21"),
                                      ("2026-12-13","2026-12-13"),("2026-12-20","2026-12-20"),
                                      ("2027-12-12","2027-12-12"),("2027-12-19","2027-12-19")]),  # (est)
 ("Oceanside Harbor Parade of Lights", ["OC"], [("2025-12-13","2025-12-13"),("2026-12-12","2026-12-12"),
                                                ("2027-12-11","2027-12-11")]),
 ("Comic-Con", ["PL","PB"], [("2025-07-23","2025-07-27"),("2026-07-22","2026-07-26"),
                             ("2027-07-21","2027-07-25")]),
 ("SD County Fair (Del Mar)", ["EN","OC","PB","PL"], [("2025-06-11","2025-07-06"),  # (est)
                                                       ("2026-06-10","2026-07-05"),
                                                       ("2027-06-09","2027-07-05")]),  # (est)
 ("Del Mar summer racing", ["EN","OC"], [("2025-07-18","2025-09-07"),  # (est)
                                         ("2026-07-17","2026-09-07"),
                                         ("2027-07-16","2027-09-06")]),  # (est)
 ("Breeders' Cup (Del Mar)", ["EN","OC"], [("2025-10-31","2025-11-01")]),
]

def nth_weekday(y, m, wd, n):
    d = dt.date(y, m, 1)
    d += dt.timedelta((wd - d.weekday()) % 7)
    return D(d + dt.timedelta(weeks=n - 1))

def last_weekday(y, m, wd):
    d = dt.date(y, m + 1, 1) - dt.timedelta(1) if m < 12 else dt.date(y, 12, 31)
    return D(d - dt.timedelta((d.weekday() - wd) % 7))

def holiday_table(years):
    """Named special days -> date. Each becomes its own model feature."""
    rows = []
    for y in years:
        e = EASTER[y]
        tg = nth_weekday(y, 11, 3, 4)
        sb = nth_weekday(y, 2, 6, 2)  # Super Bowl: 2nd Sunday of Feb (2025 Feb 9, 2026 Feb 8, 2027 Feb 14 -> use real)
        if y == 2027: sb = D("2027-02-14")
        h = {
         "New Year's Day": D(f"{y}-01-01"), "MLK Day": nth_weekday(y,1,0,3),
         "Super Bowl Sunday": sb, "Valentine's Day": D(f"{y}-02-14"),
         "Presidents Day": nth_weekday(y,2,0,3), "Ash Wednesday": e - pd.Timedelta(days=46),
         "Good Friday": e - pd.Timedelta(days=2), "Easter": e,
         "Mother's Day": nth_weekday(y,5,6,2), "Memorial Day": last_weekday(y,5,0),
         "Father's Day": nth_weekday(y,6,6,3), "July 3": D(f"{y}-07-03"),
         "July 4": D(f"{y}-07-04"), "Labor Day": nth_weekday(y,9,0,1),
         "Halloween": D(f"{y}-10-31"), "Thanksgiving Eve": tg - pd.Timedelta(days=1),
         "Black Friday": tg + pd.Timedelta(days=1), "Christmas Eve": D(f"{y}-12-24"),
         "Dec 26": D(f"{y}-12-26"), "New Year's Eve": D(f"{y}-12-31"),
        }
        for k, v in h.items(): rows.append((k, v))
        rows.append(("Closed: Thanksgiving", tg)); rows.append(("Closed: Christmas", D(f"{y}-12-25")))
    return pd.DataFrame(rows, columns=["holiday", "date"])

# ---- Tourism: school calendars in San Diego's main drive-in feeder markets ----
# Spring breaks (Mon-Fri; the surrounding weekends are added in the model) and summer
# vacation (day after last day of school -> day before first day). (est) = not confirmed.
SCHOOL = {
 "Los Angeles (LAUSD)": {
   "spring": [("2025-04-14","2025-04-18"), ("2026-03-30","2026-04-03"), ("2027-03-22","2027-03-26")],
   "summer": [("2025-06-11","2025-08-13"), ("2026-06-11","2026-08-11"), ("2027-06-05","2027-08-11")]},
 "Phoenix (Mesa PS)": {
   "spring": [("2025-03-10","2025-03-14"),  # (est)
              ("2026-03-16","2026-03-20"), ("2027-03-08","2027-03-12")],
   "summer": [("2025-05-23","2025-08-03"),  # (est)
              ("2026-05-22","2026-08-05"), ("2027-05-28","2027-08-04")]},  # 2027 end (est)
 "San Diego (SDUSD)": {
   "spring": [("2025-03-31","2025-04-04"),  # (est)
              ("2026-03-30","2026-04-03"), ("2027-03-29","2027-04-02")],
   "summer": [("2025-06-13","2025-08-10"),  # (est)
              ("2026-06-12","2026-08-16"), ("2027-06-12","2027-08-15")]},  # (est)
}
EASTER[2028] = D("2028-04-16")

def tourism_index(dates):
    """Share of the three feeder markets on spring break / summer vacation each day."""
    dates = pd.Series(pd.to_datetime(dates))
    sb = np.zeros(len(dates)); su = np.zeros(len(dates))
    for mk, cal in SCHOOL.items():
        on = np.zeros(len(dates), bool)
        for a, b in cal["spring"]:  # include Sat before and Sun after
            on |= (dates >= D(a) - pd.Timedelta(days=2)).values & (dates <= D(b) + pd.Timedelta(days=2)).values
        sb += on
        on = np.zeros(len(dates), bool)
        for a, b in cal["summer"]:
            on |= (dates >= D(a)).values & (dates <= D(b)).values
        su += on
    return sb / len(SCHOOL), su / len(SCHOOL)
