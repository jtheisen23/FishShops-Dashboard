import numpy as np, pandas as pd, model as M

NWS_END = M.NWS_FORECAST_END  # restored after each backtest

sales = M.load_sales()

def seasonal_naive(train, test):
    """Same weekday last year (t-364) x trailing-8-week YoY ratio; OC: trailing 4-week same-weekday mean."""
    s = train.set_index(["locationId", "date"]).netSales
    out = []
    for L, g in test.groupby("locationId"):
        tr = train[train.locationId == L].set_index("date").netSales
        cut = tr.index.max()
        if L == "OC":
            last = tr[tr.index > cut - pd.Timedelta(days=28)]
            bydow = last.groupby(last.index.dayofweek).mean()
            out.append(pd.Series(g.date.dt.dayofweek.map(bydow).values, index=g.index))
        else:
            recent = tr[tr.index > cut - pd.Timedelta(days=56)]
            ly = tr.reindex(recent.index - pd.Timedelta(days=364))
            ratio = recent.sum() / ly.sum()
            pr = tr.reindex(g.date - pd.Timedelta(days=364)).values * ratio
            out.append(pd.Series(pr, index=g.index))
    return pd.concat(out).reindex(test.index)

def run(cut, end, alpha=1.0, weather="climatology"):
    tr = sales[sales.date <= cut]; te = sales[(sales.date > cut) & (sales.date <= end)].copy()
    M.NWS_FORECAST_END = pd.Timestamp(cut) + pd.Timedelta(days=7) if weather == "climatology" else pd.Timestamp("2100-01-01")
    m = M.Model().fit(tr, alpha)
    clim = M.climatology()
    te["model"] = m.predict(te[["locationId", "date"]], clim)
    te["naive"] = seasonal_naive(tr, te)
    M.NWS_FORECAST_END = NWS_END
    return te

def score(te, col):
    r = {}
    for L, g in te.groupby("locationId"):
        g = g.dropna(subset=[col])
        wk = g.set_index("date")[["netSales", col]].resample("W-SUN").sum()
        r[L] = dict(daily_wape=(g[col] - g.netSales).abs().sum() / g.netSales.sum(),
                    weekly_wape=(wk[col] - wk.netSales).abs().sum() / wk.netSales.sum(),
                    total_bias=g[col].sum() / g.netSales.sum() - 1)
    return pd.DataFrame(r).T

if __name__ == "__main__":
    windows = [("2026-05-31", "2026-08-31"), ("2026-08-31", "2026-12-04")]
    for a in [0.3, 1.0, 3.0]:
        res = pd.concat([run(c, e, a) for c, e in windows])
        print("alpha", a, "model\n", score(res, "model").round(3))
    print("naive\n", score(res, "naive").round(3))
    for c, e in windows:
        te = run(c, e, 1.0)
        print(c, "->", e); print(pd.concat({"model": score(te, "model"), "naive": score(te, "naive")}, axis=1).round(3))
    te = pd.concat([run(c, e, 1.0, weather="actual") for c, e in windows])
    print("with actual weather\n", score(te, "model").round(3))
