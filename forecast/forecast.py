"""Fish Shop forecast run: backtests, final fit, forecast files for the dashboard.

Fiscal calendar: Monday-Sunday weeks; fiscal year starts on the Monday nearest Jan 1;
4-4-5 quarters (P3, P6, P9, P12 have 5 weeks; a 53rd week goes into P12).
"""
import json, os, numpy as np, pandas as pd, model as M, backtest as B
import run_dates as R
from inputs import tourism_index, SCHOOL

sales = M.load_sales()
clim = M.climatology()
rng = np.random.default_rng(7)
ALLKEY = "ALL"
NAMES = dict(M.NAMES, ALL="All locations")

# ---------- Fiscal calendar ----------
def fy_start(y):
    j1 = pd.Timestamp(f"{y}-01-01")
    back = j1 - pd.Timedelta(days=j1.dayofweek)          # Monday on/before Jan 1
    return back if (j1 - back).days <= 3 else back + pd.Timedelta(days=7)
PERIOD_WEEKS = [4, 4, 5] * 4
def fiscal(d):
    d = pd.Timestamp(d); y = d.year + 1
    while fy_start(y) > d: y -= 1
    wk = (d - fy_start(y)).days // 7 + 1
    edges = np.cumsum(PERIOD_WEEKS); p = int(np.searchsorted(edges, min(wk, 52)) + 1)
    return y, wk, p, (p - 1) // 3 + 1

# ---------- Backtests (out-of-sample) ----------
# Four 3-month windows ending with the last complete day, each forecast from its start.
_ends = [R.SALES_END - pd.DateOffset(months=3 * k) for k in (3, 2, 1, 0)]
windows = [((e - pd.DateOffset(months=3)).strftime("%Y-%m-%d"), e.strftime("%Y-%m-%d")) for e in _ends]
bt = pd.concat([B.run(c, e, 1.0).assign(window=f"{c}→{e}", cut=c) for c, e in windows])
# A window that starts within 4 months of Oceanside's opening (its opening and Lent surge) doesn't score Oceanside
bt = bt[~((bt.locationId == "OC") & (pd.to_datetime(bt.cut) < M.OC_OPEN + pd.Timedelta(days=120)))].drop(columns="cut")
sc_model, sc_naive = B.score(bt, "model"), B.score(bt, "naive")
bt["lr"] = np.log(bt.netSales / bt.model)

# Year-ahead test: the last 12 full months, forecast from the day before them (Oceanside has no year of history).
_ya_end = (R.SALES_END + pd.Timedelta(days=1)).replace(day=1) - pd.Timedelta(days=1)
_ya_cut = _ya_end - pd.DateOffset(years=1)
tr = sales[sales.date <= _ya_cut]
te = sales[(sales.date > _ya_cut) & (sales.date <= _ya_end) & (sales.locationId != "OC")].copy()
_nws = M.NWS_FORECAST_END
M.NWS_FORECAST_END = _ya_cut + pd.Timedelta(days=7)
te["model"] = M.Model().fit(tr).predict(te[["locationId", "date"]], clim)
M.NWS_FORECAST_END = _nws
mo = te.set_index("date").groupby("locationId")[["netSales", "model"]].resample("MS").sum().reset_index()
mo["err"] = mo.model / mo.netSales - 1
yr_test = {L: dict(monthly_mape=float(g.err.abs().mean()), annual_bias=float(g.model.sum() / g.netSales.sum() - 1))
           for L, g in mo.groupby("locationId")}

# ---------- Final model ----------
m = M.Model().fit(sales)
dates = pd.date_range(R.WEEK_START, R.FORECAST_END)
fut = pd.DataFrame([(L, d) for L in M.LOCS for d in dates], columns=["locationId", "date"])
fut["forecast"] = m.predict(fut, clim)

# ---------- Uncertainty ----------
def centre(r): return r - np.log(np.mean(np.exp(r)))
res_by_loc = {L: centre(g.sort_values("date").lr.values) for L, g in bt.groupby("locationId")}
bt_all = bt.groupby(["window", "date"])[["netSales", "model"]].sum().reset_index().sort_values("date")
res_by_loc[ALLKEY] = centre(np.log(bt_all.netSales / bt_all.model).values)
q = {L: np.quantile(r, [0.1, 0.9]) for L, r in res_by_loc.items()}
fut["lo80"] = fut.forecast * fut.locationId.map(lambda L: np.exp(q[L][0]))
fut["hi80"] = fut.forecast * fut.locationId.map(lambda L: np.exp(q[L][1]))
ya = np.log(1 + mo.err.values); ya_q = np.quantile(ya - ya.mean(), [0.1, 0.9])
oc_factor = np.std(res_by_loc["OC"]) / np.mean([np.std(res_by_loc[L]) for L in ["PL", "PB", "EN"]])

def period_band(key, preds, n=600):
    r = res_by_loc[key]; k = len(preds); sims = []
    for _ in range(n):
        idx = []
        while len(idx) < k:
            s = rng.integers(0, len(r) - 7); idx += list(range(s, s + 7))
        sims.append((preds * np.exp(r[idx[:k]])).sum())
    return np.quantile(sims, [0.1, 0.9])

def long_band(key, p, months_out):
    lo, hi = period_band(key, p)
    if months_out > 3:  # beyond the 3-month backtests, widen to the 12-month test's spread
        f = oc_factor if key == "OC" else 1.0
        lo = min(lo, p.sum() * np.exp(ya_q[0] * f)); hi = max(hi, p.sum() * np.exp(ya_q[1] * f))
    return lo, hi

def combine(parts, total):
    """Range for a sum of periods whose errors are correlated (rho = 0.5)."""
    sd = np.array([(np.log(x["hi80"]) - np.log(x["lo80"])) / (2 * 1.2816) for x in parts])
    w = np.array([x["forecast"] for x in parts]); w = w / w.sum()
    cov = 0.5 * np.outer(sd, sd) + 0.5 * np.diag(sd ** 2)
    s = np.sqrt(w @ cov @ w)
    return total * np.exp(-1.2816 * s), total * np.exp(1.2816 * s)

# ---------- Drivers per day ----------
X = M.features(fut, clim)
sb, su = tourism_index(fut.date.values)
tags_all = []
for i in range(len(fut)):
    row = X.iloc[i]; tags = []
    for c in X.columns:
        if row[c] and c.startswith(("hol_", "evt_")): tags.append(c[4:])
    if row["lent_friday"]: tags.append("Lent Friday")
    elif row["lent_period"]: tags.append("Lent")
    if sb[i] > 0: tags.append("Spring break: " + ", ".join(k.split(" (")[0] for k, cal in SCHOOL.items()
                                                       if any(pd.Timestamp(a) - pd.Timedelta(days=2) <= fut.date.iloc[i] <= pd.Timestamp(b) + pd.Timedelta(days=2) for a, b in cal["spring"])))
    if su[i] >= 0.99: tags.append("Peak summer tourism")
    elif su[i] > 0: tags.append("Summer tourism building" if fut.date.iloc[i].month <= 6 else "Summer tourism tapering")
    if fut.date.iloc[i] in M.CLOSED: tags = ["Closed"]
    tags_all.append("; ".join(tags))
fut["drivers"] = tags_all
fut["weekOf"] = fut.date - pd.to_timedelta(fut.date.dt.dayofweek, unit="D")

# ================= JSON files =================
def code_meta():
    files = ["model.py", "inputs.py", "backtest.py", "forecast.py"]
    return [{"label": f, "value": open(f).read(), "type": "code", "lang": "python"} for f in files] + [{"label": "Input", "value":
        f"sales_daily.csv: Fish Shop Toast daily net sales by location, 2025-01-01 to {R.SALES_END.date()} (dashboard D1 daily_sales); "
        f"NOAA NCEI daily rain and highs at San Diego Lindbergh Field, recent days and a 7-day forecast from Open-Meteo, run {R.RUN.date()}; "
        "holidays, local events and feeder-market school calendars in inputs.py"}]
META = code_meta()
os.makedirs("assets", exist_ok=True)
def dump(name, rows): json.dump({"rows": rows, "meta": META}, open(f"assets/{name}.json", "w"), default=float)
r0 = lambda x: round(float(x), 0)

# daily
dump("forecast_daily", [dict(date=d.date.strftime("%Y-%m-%d"), locationId=d.locationId, location=NAMES[d.locationId],
                              forecast=r0(d.forecast), lo80=r0(d.lo80), hi80=r0(d.hi80), drivers=d.drivers) for d in fut.itertuples()])

# weekly, per location + ALL, with fiscal labels and the comparable week a year earlier (364 days)
wrows = []
for key in M.LOCS + [ALLKEY]:
    g0 = fut if key == ALLKEY else fut[fut.locationId == key]
    for w, g in g0.groupby("weekOf"):
        p = g.groupby("date").forecast.sum().values
        lo, hi = period_band(key, p, 300)
        fy, fw, per, qtr = fiscal(w)
        wrows.append(dict(weekOf=w.strftime("%Y-%m-%d"), locationId=key, location=NAMES[key], forecast=r0(p.sum()), lo80=r0(lo), hi80=r0(hi),
                          days=int(len(p)), fy=fy, fweek=fw, period=per, quarter=qtr, compWeekOf=(w - pd.Timedelta(days=364)).strftime("%Y-%m-%d")))
dump("forecast_weekly", wrows)

# Periods, quarters and year (4-4-5) of the fiscal year 8 weeks out
FYP = R.PLAN_FY
f27 = fut[(fut.date >= fy_start(FYP)) & (fut.date < fy_start(FYP + 1))].copy()
f27["period"] = f27.weekOf.map(lambda w: fiscal(w)[2])
prow = []
for key in M.LOCS + [ALLKEY]:
    g0 = f27 if key == ALLKEY else f27[f27.locationId == key]
    pers = []
    for per, g in g0.groupby("period"):
        p = g.groupby("date").forecast.sum().values
        lo, hi = long_band(key, p, (g.date.min() - R.RUN).days / 30.4)
        x = dict(fy=FYP, level="period", label=f"P{per}", period=per, quarter=(per - 1) // 3 + 1, locationId=key, location=NAMES[key],
                 start=g.date.min().strftime("%Y-%m-%d"), end=g.date.max().strftime("%Y-%m-%d"), weeks=int(len(p) // 7),
                 forecast=r0(p.sum()), lo80=r0(lo), hi80=r0(hi))
        pers.append(x); prow.append(x)
    for qt in range(1, 5):
        ps = [x for x in pers if x["quarter"] == qt]; tot = sum(x["forecast"] for x in ps); lo, hi = combine(ps, tot)
        prow.append(dict(fy=FYP, level="quarter", label=f"Q{qt}", period=None, quarter=qt, locationId=key, location=NAMES[key],
                         start=ps[0]["start"], end=ps[-1]["end"], weeks=sum(x["weeks"] for x in ps), forecast=r0(tot), lo80=r0(lo), hi80=r0(hi)))
    tot = sum(x["forecast"] for x in pers); lo, hi = combine(pers, tot)
    prow.append(dict(fy=FYP, level="year", label=f"FY{FYP}", period=None, quarter=None, locationId=key, location=NAMES[key],
                     start=pers[0]["start"], end=pers[-1]["end"], weeks=sum(x["weeks"] for x in pers), forecast=r0(tot), lo80=r0(lo), hi80=r0(hi)))
dump("forecast_periods", prow)

# accuracy
acc = []
for L in M.LOCS:
    acc.append(dict(locationId=L, location=NAMES[L],
                    daily_error=round(sc_model.loc[L, "daily_wape"], 3), weekly_error=round(sc_model.loc[L, "weekly_wape"], 3),
                    bias=round(sc_model.loc[L, "total_bias"], 3),
                    naive_daily_error=round(sc_naive.loc[L, "daily_wape"], 3), naive_weekly_error=round(sc_naive.loc[L, "weekly_wape"], 3),
                    year_ahead_monthly_error=round(yr_test[L]["monthly_mape"], 3) if L in yr_test else None,
                    year_ahead_annual_bias=round(yr_test[L]["annual_bias"], 3) if L in yr_test else None))
dump("accuracy", acc)

# drivers (holidays, events, Lent, weather)
c = m.coef
def e(x): return round(float(np.exp(x) - 1), 3)
GROUP_EVT = {"Encinitas street fair": "Encinitas", "Encinitas holiday parade": "Encinitas", "Pacific BeachFest": "Pacific Beach",
             "PB holiday parade / Santa Run": "Pacific Beach", "Mission Bay Parade of Lights": "Pacific Beach",
             "SD Bay Parade of Lights": "Point Loma", "Oceanside Harbor Parade of Lights": "Oceanside",
             "Comic-Con": "Point Loma, Pacific Beach", "SD County Fair (Del Mar)": "All", "Del Mar summer racing": "Encinitas, Oceanside",
             "Breeders' Cup (Del Mar)": "Encinitas, Oceanside"}
drv = []
for k, v in c.items():
    if k.startswith("hol_"): drv.append(dict(driver=k[4:], group="Holiday", applies_to="All", effect=e(v)))
    if k.startswith("evt_"): drv.append(dict(driver=k[4:], group="Local event", applies_to=GROUP_EVT[k[4:]], effect=e(v)))
drv.append(dict(driver="Lent (any day)", group="Lent", applies_to="All", effect=e(c.lent_period)))
drv.append(dict(driver="Lent Friday", group="Lent", applies_to="All", effect=e(c.lent_period + c.lent_friday)))
drv.append(dict(driver="Lent, extra at Oceanside (one season of data)", group="Lent", applies_to="Oceanside", effect=e(c.lent_period_OC)))
def rain(x, wkend): return c.rain_flag * (x >= .1) + c.rain_amt * np.log1p(4 * x) + c.rain_weekend * (x >= .1) * wkend
drv.append(dict(driver="Rainy weekday (~0.25 in)", group="Weather", applies_to="All", effect=e(rain(.25, 0))))
drv.append(dict(driver="Rainy weekend day (~0.25 in)", group="Weather", applies_to="All", effect=e(rain(.25, 1))))
drv.append(dict(driver="Heavy rain, weekend (~1 in)", group="Weather", applies_to="All", effect=e(rain(1.0, 1))))
drv.append(dict(driver="Hot day (80°F+)", group="Weather", applies_to="All", effect=e(c.hot)))
dump("drivers", drv)

# tourism: per-store effects (model) and seasonal profile (from Toast history)
trows = []
hist = sales[sales.date <= R.SALES_END].copy(); hist["md"] = hist.date.dt.strftime("%m-%d"); hist["wd"] = hist.date.dt.dayofweek <= 3
for L in M.LOCS:
    g = hist[hist.locationId == L]
    if L == "OC": g = g[g.date >= "2026-02-01"]
    summer = g[(g.md >= "06-15") & (g.md <= "08-15")]
    off = g[g.date.dt.month.isin([1, 2, 10, 11])]
    wk = lambda x: x[x.wd].netSales.mean() / x[~x.wd].netSales.mean()
    sp = (c.get("tour_spring", 0) + c.get(f"tour_spring_dev_{L}", 0)) if L != "OC" else None
    trows.append(dict(locationId=L, location=NAMES[L],
                      summer_vs_offseason=round(summer.netSales.mean() / off.netSales.mean() - 1, 3),
                      weekday_ratio_summer=round(wk(summer), 3), weekday_ratio_offseason=round(wk(off), 3),
                      summer_weekday_lift=e(c[f"tour_summer_{L}"] + c[f"tour_summer_wkday_{L}"]),
                      summer_weekend_lift=e(c[f"tour_summer_{L}"]),
                      spring_break_lift=e(sp) if sp is not None else None))
dump("tourism", trows)
wins = []
for mk, cal in SCHOOL.items():
    for kind in ["spring", "summer"]:
        for a, b in cal[kind]:
            if b >= R.WEEK_START.strftime("%Y-%m-%d"):
                wins.append(dict(market=mk, kind="Spring break" if kind == "spring" else "Summer vacation", start=a, end=b))
dump("tourism_windows", sorted(wins, key=lambda x: x["start"]))

# holiday calendar: the dashboard spreads a holiday over its hours the way the same holiday went a year earlier
dump("holidays", [dict(holiday=h, date=d.strftime("%Y-%m-%d")) for h, d in M.HOL.sort_values("date").itertuples(index=False)])

for f in sorted(os.listdir("assets")): print(f, os.path.getsize("assets/" + f))
print(sc_model.round(3)); print(sc_naive.round(3)); print({k: {a: round(b, 3) for a, b in v.items()} for k, v in yr_test.items()})
print([x for x in prow if x["level"] != "period" and x["locationId"] in ("ALL", "OC")])
print(trows)
