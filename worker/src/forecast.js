// Forecasting tab: the stored sales forecast plus the actual sales it is
// compared with, for the locations the signed-in user may see. Needs the
// sales section, like the other sales tabs.

import { HttpError, requireSection } from './auth.js';

// Actuals go back far enough to compare the forecast weeks with the same
// weeks a year earlier and to total the previous fiscal year.
const ACTUAL_LOOKBACK_DAYS = 760;

const shift = (s, n) => {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Locations asked for (?locations=PL,PB), limited to the user's; all of theirs if none asked for. */
function readLocations(url, user) {
  const requested = (url.searchParams.get('locations') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const allowed = new Set(user.locations);
  const locations = requested.length ? requested.filter((l) => allowed.has(l)) : [...allowed];
  if (!locations.length) throw new HttpError(403, 'You do not have access to any of the requested locations');
  return locations;
}

// Every store is on Pacific time.
const pacificDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

export async function forecast(env, url, user, today = pacificDate.format(new Date())) {
  requireSection(user, 'sales');
  const locations = readLocations(url, user);
  const inList = locations.map(() => '?').join(',');

  const [daily, weekly, meta, forecastLocs] = await env.DB.batch([
    env.DB.prepare(
      `SELECT location_id, business_date, forecast, lo80, hi80, drivers
         FROM forecast_daily WHERE location_id IN (${inList}) ORDER BY business_date`,
    ).bind(...locations),
    env.DB.prepare(
      `SELECT location_id, week_of, forecast, lo80, hi80
         FROM forecast_weekly WHERE location_id IN (${inList}, 'ALL') ORDER BY week_of`,
    ).bind(...locations),
    env.DB.prepare('SELECT key, value FROM forecast_meta'),
    env.DB.prepare(`SELECT DISTINCT location_id FROM forecast_daily`),
  ]);

  if (!daily.results.length) return { locations, daily: [], weekly: [], actual: [], meta: {} };

  // The combined ('ALL') range only applies when every forecast location is shown.
  const all = forecastLocs.results.map((r) => r.location_id);
  const showsAll = all.every((id) => locations.includes(id));
  const weeklyRows = weekly.results.filter((r) => (r.location_id === 'ALL' ? showsAll : true));

  const first = daily.results[0].business_date;
  const [{ results: actual }, { results: hourly }, { results: synced }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT location_id, business_date, net_sales FROM daily_sales
        WHERE business_date BETWEEN ? AND ? AND location_id IN (${inList}) ORDER BY business_date`,
    ).bind(shift(first, -ACTUAL_LOOKBACK_DAYS), today, ...locations),
    // Today's usual shape: each store's share of the day's sales by hour, over
    // the last 8 of the same weekday, to forecast the hours still to come.
    env.DB.prepare(
      `SELECT location_id, hour, SUM(net_sales) AS net_sales FROM hourly_sales
        WHERE business_date BETWEEN ? AND ? AND strftime('%w', business_date) = strftime('%w', ?)
          AND location_id IN (${inList})
        GROUP BY location_id, hour`,
    ).bind(shift(today, -56), shift(today, -1), today, ...locations),
    // When today's sales were last read from Toast, per store.
    env.DB.prepare(`SELECT location_id, synced_at FROM sync_log WHERE business_date = ? AND location_id IN (${inList})`)
      .bind(today, ...locations),
  ]);
  const hourShare = {};
  for (const id of locations) {
    const rows = hourly.filter((r) => r.location_id === id && r.net_sales > 0);
    const total = rows.reduce((s, r) => s + r.net_sales, 0);
    if (total > 0) hourShare[id] = Object.fromEntries(rows.map((r) => [r.hour, r.net_sales / total]));
  }

  const parsed = {};
  for (const { key, value } of meta.results) {
    try { parsed[key] = JSON.parse(value); } catch { /* skip a bad row */ }
  }
  // Tourism rows and accuracy are per location: keep the user's only.
  for (const k of ['tourism', 'accuracy']) {
    if (Array.isArray(parsed[k])) parsed[k] = parsed[k].filter((r) => locations.includes(r.locationId));
  }

  return {
    locations,
    daily: daily.results,
    weekly: weeklyRows,
    actual,
    meta: parsed,
    combinedRange: showsAll,
    today: { date: today, hourShare, syncedAt: Object.fromEntries(synced.map((r) => [r.location_id, r.synced_at])) },
  };
}
