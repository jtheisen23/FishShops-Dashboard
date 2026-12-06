"""Fish Shop daily sales forecast: pooled log-linear ridge regression.

log(net sales) ~ location level + location x weekday + yearly seasonality (shared,
plus location-specific for stores with 2 years of history) + location trend
+ holidays + Lent + weather + local events + Oceanside opening ramp.
"""
import warnings; warnings.filterwarnings("ignore")
import numpy as np, pandas as pd
from sklearn.linear_model import Ridge
from inputs import *
import run_dates as R

LOCS = ["PL", "PB", "EN", "OC"]
TREND = False
LOCSEAS_PEN = 10.0
OC_TAU = 90.0
OC_LENT = True
LEVEL_WEEKS = 0     # recent-level correction window (weeks); 0 = off
LEVEL_SHRINK = 0.5
TOURISM = True
TOUR_PEN = 0.5
TOUR_WKDAY = True
NAMES = {"PL": "Point Loma", "PB": "Pacific Beach", "EN": "Encinitas", "OC": "Oceanside"}
OC_OPEN = D("2026-01-08")
T0 = D("2025-01-01")
HOL = holiday_table([2025, 2026, 2027, 2028])
CLOSED = set(HOL[HOL.holiday.str.startswith("Closed")].date)
HOLS = [h for h in HOL.holiday.unique() if not h.startswith("Closed")]

def load_sales():
    s = pd.read_csv("sales_daily.csv", parse_dates=["date"])
    s = s[~((s.locationId == "OC") & (s.date < OC_OPEN + pd.Timedelta(days=1)))]  # pre-open + soft-open day
    s = s[s.date <= R.SALES_END]                    # the run day itself isn't complete
    s = s[s.netSales > 200]                         # closed days (holidays, PL 12/9/25)
    return s[["locationId", "date", "netSales"]]

def weather_frame(dates, clim=None):
    w = pd.DataFrame({"date": dates})
    w["rain"] = w.date.dt.strftime("%Y-%m-%d").map(RAIN).fillna(0.0)
    w["hot"] = w.date.dt.strftime("%Y-%m-%d").isin(HOT).astype(float)
    if clim is not None:  # beyond the observed + NWS window: monthly climatology (expected value)
        fut = w.date > NWS_FORECAST_END
        m = w.loc[fut, "date"].dt.month
        for c in ["rain_flag", "rain_amt", "hot"]:
            w.loc[fut, c + "_x"] = m.map(clim[c]).values
    w["rain_flag"] = (w.rain >= 0.10).astype(float)
    w["rain_amt"] = np.log1p(w.rain * 4)
    if clim is not None:
        fut = w.date > NWS_FORECAST_END
        for c in ["rain_flag", "rain_amt", "hot"]:
            w.loc[fut, c] = w.loc[fut, c + "_x"]
    return w[["date", "rain_flag", "rain_amt", "hot"]]

def climatology():
    d = pd.date_range("2025-01-01", WEATHER_OBS_END)
    w = weather_frame(d); w["m"] = w.date.dt.month
    return w.groupby("m")[["rain_flag", "rain_amt", "hot"]].mean()

def features(df, clim=None):
    """df: columns locationId, date. Returns design matrix (DataFrame)."""
    X = pd.DataFrame(index=df.index)
    loc, date = df.locationId, df.date
    dow = date.dt.dayofweek
    t = (date - T0).dt.days / 365.25
    doy = 2 * np.pi * date.dt.dayofyear / 365.25
    for L in LOCS:
        isL = (loc == L).astype(float)
        X[f"lvl_{L}"] = isL
        for d in range(1, 7): X[f"dow{d}_{L}"] = isL * (dow == d)
        if TREND and L != "OC": X[f"trend_{L}"] = isL * (t - 1.0)
        if L != "OC":
            for k in range(1, 4):
                X[f"s{k}_{L}"] = isL * np.sin(k * doy); X[f"c{k}_{L}"] = isL * np.cos(k * doy)
    for k in range(1, 9):
        X[f"sin{k}"] = np.sin(k * doy); X[f"cos{k}"] = np.cos(k * doy)
    # Oceanside opening ramp (first weeks after soft open)
    days_open = (date - OC_OPEN).dt.days.clip(lower=0)
    X["oc_ramp"] = (loc == "OC") * np.exp(-days_open / 21.0)
    X["oc_newness"] = (loc == "OC") * np.exp(-days_open / OC_TAU)
    # Holidays (+ weekend-of for Memorial/Labor Day)
    hmap = HOL.set_index("date").holiday
    for h in HOLS:
        hd = set(HOL[HOL.holiday == h].date)
        X["hol_" + h] = date.isin(hd).astype(float)
    for h in ["Memorial Day", "Labor Day"]:
        hd = HOL[HOL.holiday == h].date
        wk = set(hd - pd.Timedelta(days=1)) | set(hd - pd.Timedelta(days=2))
        X["hol_" + h + " weekend"] = date.isin(wk).astype(float)
    X["hol_Christmas week (27-30)"] = ((date.dt.month == 12) & date.dt.day.between(27, 30)).astype(float)
    # Lent
    lent = np.zeros(len(df)); lentfri = np.zeros(len(df))
    for y, e in EASTER.items():
        inl = (date >= e - pd.Timedelta(days=46)) & (date < e)
        lent += inl; lentfri += inl & (dow == 4)
    X["lent_period"] = lent; X["lent_friday"] = lentfri
    if OC_LENT: X["lent_period_OC"] = lent * (loc == "OC")
    # Weather
    w = weather_frame(date.reset_index(drop=True), clim)
    for c in ["rain_flag", "rain_amt", "hot"]: X[c] = w[c].values
    X["rain_weekend"] = X.rain_flag * (dow >= 5)
    # Tourism: feeder-market school breaks, with a separate lift for each store
    if TOURISM:
        sb, su = tourism_index(date.values)
        wkday = (dow <= 3).values.astype(float)
        X["tour_spring"] = sb * (loc != "OC").values  # shared spring-break effect (established stores)
        for L in LOCS:
            isL = (loc == L).values.astype(float)
            if L != "OC": X[f"tour_spring_dev_{L}"] = isL * sb  # store deviation (none for OC: one spring, confounded with its opening)
            X[f"tour_summer_{L}"] = isL * su
            if TOUR_WKDAY: X[f"tour_summer_wkday_{L}"] = isL * su * wkday
    # Local events
    for name, locs, spans in EVENTS:
        on = np.zeros(len(df), bool)
        for a, b in spans: on |= (date >= D(a)) & (date <= D(b))
        X["evt_" + name] = (on & loc.isin(locs)).astype(float)
    return X.astype(float)

# Big structural terms get light shrinkage; one-off day effects get more.
def penalties(cols):
    p = []
    for c in cols:
        if c.startswith(("lvl_", "dow", "sin", "cos", "oc_ramp", "oc_newness")): p.append(0.05)
        elif c[:3] in ("s1_", "c1_", "s2_", "c2_", "s3_", "c3_"): p.append(LOCSEAS_PEN)
        elif c.startswith("trend_"): p.append(2.0)
        elif c.startswith("tour_spring_dev"): p.append(2.0)
        elif c.startswith("tour_"): p.append(TOUR_PEN)
        elif c.startswith(("hol_", "evt_")): p.append(1.0)
        else: p.append(0.5)
    return np.array(p)

class Model:
    def fit(self, sales, alpha=1.0):
        X = features(sales); y = np.log(sales.netSales.values)
        self.cols = X.columns; self.pen = penalties(self.cols) * alpha
        Xs = X.values / np.sqrt(self.pen)          # weighted ridge via column rescaling
        self.r = Ridge(alpha=1.0, fit_intercept=False).fit(Xs, y)
        self.coef = pd.Series(self.r.coef_ / np.sqrt(self.pen), index=self.cols)
        self.resid = y - X.values @ self.coef.values
        # recent-level correction: average residual per location over the last N weeks
        self.level = {}
        if LEVEL_WEEKS:
            r = pd.DataFrame({"loc": sales.locationId.values, "date": sales.date.values, "r": self.resid})
            cut = r.date.max() - pd.Timedelta(weeks=LEVEL_WEEKS)
            self.level = (r[r.date > cut].groupby("loc").r.mean() * LEVEL_SHRINK).to_dict()
        return self
    def predict_log(self, df, clim=None):
        X = features(df, clim)[self.cols]
        adj = df.locationId.map(self.level).fillna(0).values if self.level else 0
        return X.values @ self.coef.values + adj
    def predict(self, df, clim=None):
        out = np.exp(self.predict_log(df, clim) + self.resid.var() / 2)
        return np.where(df.date.isin(CLOSED).values, 0.0, out)
