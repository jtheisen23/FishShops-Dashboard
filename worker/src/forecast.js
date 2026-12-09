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

// ---------------------------------------------------------------------------
// Hour by hour
// ---------------------------------------------------------------------------
// Each store's day forecast is spread over the hours the way the same weekday
// went around the same date a year earlier. Evenings move with daylight (the
// dinner peak is an hour later in summer than in November), so last year's
// same weeks beat the last few weeks: backtested over 2026, about 2% of a
// day's sales landed in the wrong hour this way, against 5-7% using the last
// 8 weeks. Holidays follow the same holiday a year earlier. A store with no
// sales a year earlier (Oceanside's first year) uses its own last 8 weeks,
// shifted by how the other stores' hours moved from those weeks to the
// target date a year earlier.
//
// Slots are half-hours once Toast's hourly sales carry their first half
// (net_sales_h1, see migration 0011) for every day a shape is read from, and
// whole hours until then. A slot is keyed by its start in hours: 11 is
// 11:00-11:30 (or 11:00-12:00 by the hour), 11.5 is 11:30-12:00.

const YEAR = 364;          // days back to the same weekday a year earlier
const AROUND = 21;         // ± days around it: 7 of the same weekday
const RECENT = 56;         // fallback: the 8 weeks before this week
const MIN_SHARE = 0.002;   // slots under 0.2% of a day (an order before opening) are left out
const RATIO_FLOOR = 0.005; // the seasonal shift only moves slots with at least 0.5% of sales

const weekday = (s) => new Date(`${s}T12:00:00Z`).getUTCDay();

function normalise(shape) {
  const total = Object.values(shape).reduce((s, v) => s + v, 0);
  if (!(total > 0)) return null;
  return Object.fromEntries(Object.entries(shape).map(([h, v]) => [h, v / total]));
}

/**
 * A typical day's share of sales by slot from sample days ({ slot: sales }
 * each): every day counts the same, and with 5 or more days the highest and
 * lowest share of each slot are dropped (about 1 in 8 each way), so one odd
 * day, an early close or a private event, doesn't bend it. Sums to 1; null
 * with no sales.
 */
export function typicalShape(days) {
  const shares = days.map((d) => normalise(Object.fromEntries(Object.entries(d).filter(([, v]) => v > 0)))).filter(Boolean);
  if (!shares.length) return null;
  const trim = shares.length >= 5 ? Math.max(1, Math.floor(shares.length / 8)) : 0;
  const hours = new Set(shares.flatMap((s) => Object.keys(s)));
  const out = {};
  for (const h of hours) {
    const v = shares.map((s) => s[h] ?? 0).sort((a, b) => a - b).slice(trim, shares.length - trim);
    const mean = v.reduce((s, x) => s + x, 0) / v.length;
    if (mean >= MIN_SHARE) out[h] = mean;
  }
  return normalise(out);
}

/**
 * `recent` moved by how slots shifted between two periods a year earlier
 * (`fromShape` -> `toShape`): each slot scaled by the ratio of its shares,
 * kept within 1/3 to 3 and only for slots with real sales in both.
 */
export function shiftShape(recent, fromShape, toShape) {
  if (!recent || !fromShape || !toShape) return recent;
  const out = {};
  for (const [h, s] of Object.entries(recent)) {
    const a = fromShape[h] ?? 0;
    const b = toShape[h] ?? 0;
    out[h] = s * (a >= RATIO_FLOOR && b >= RATIO_FLOOR ? Math.min(3, Math.max(1 / 3, b / a)) : 1);
  }
  return normalise(out);
}

/**
 * Hourly sales rows as slots: [slot, sales] pairs, the hour split at :30 when
 * `half` (the second half is the hour less its first).
 */
export const slotsOf = (r, half) => (half
  ? [[r.hour, r.net_sales_h1], [r.hour + 0.5, r.net_sales - r.net_sales_h1]]
  : [[r.hour, r.net_sales]]);
const hasHalves = (rows) => rows.every((r) => r.net_sales_h1 !== null && r.net_sales_h1 !== undefined);

/**
 * The shape of each store's day by slot on each of `dates`:
 *   { slotMinutes: 30 | 60,
 *     days: { [date]: { holiday: { name, lastYear } | null, stores: { [id]: { shape, basis } } } } }
 * basis: 'last-year' (same weekday around the same date a year earlier),
 * 'holiday' (the same holiday a year earlier) or 'recent' (no sales a year
 * earlier: the store's last 8 weeks, shifted for the season). `holidays` is
 * the forecast's holiday calendar ([{ holiday, date }]); `thisMonday` starts
 * the week the forecast is being read in. Half-hours only if every sample
 * day has them and `halves` (the caller's own rows have them too).
 */
export async function hourShapes(env, locations, dates, thisMonday, holidays = [], halves = true) {
  if (!dates.length) return { slotMinutes: 60, days: {} };
  const inList = locations.map(() => '?').join(',');
  const days = [...new Set(dates.map(weekday))];
  const dayList = days.map(() => '?').join(',');
  const sorted = [...dates].sort();
  const holidayDates = new Set(holidays.map((x) => x.date));
  const named = holidays.filter((x) => !String(x.holiday).startsWith('Closed'));
  const holidayOn = (d) => named.find((x) => x.date === d)?.holiday ?? null;
  // The same holiday a year earlier (within 400 days, so Easter still counts).
  const lastYearOf = (name, d) => named.filter((x) => x.holiday === name && x.date < d && x.date >= shift(d, -400))
    .map((x) => x.date).sort().pop() ?? null;
  const holidayPairs = Object.fromEntries(sorted.map((d) => {
    const name = holidayOn(d);
    const ly = name ? lastYearOf(name, d) : null;
    return [d, ly ? { name, lastYear: ly } : null];
  }));
  const lyHolidayDates = [...new Set(Object.values(holidayPairs).filter(Boolean).map((x) => x.lastYear))];

  const rows = (from, to) => env.DB.prepare(
    `SELECT location_id, business_date, hour, net_sales, net_sales_h1 FROM hourly_sales
      WHERE business_date BETWEEN ? AND ? AND location_id IN (${inList}) AND net_sales > 0
        AND CAST(strftime('%w', business_date) AS INTEGER) IN (${dayList})`,
  ).bind(from, to, ...locations, ...days);
  const recentFrom = shift(thisMonday, -RECENT);
  const recentTo = shift(thisMonday, -1);
  const stmts = [
    rows(shift(sorted[0], -YEAR - AROUND), shift(sorted[sorted.length - 1], -YEAR + AROUND)),
    rows(recentFrom, recentTo),
    rows(shift(recentFrom, -YEAR), shift(recentTo, -YEAR)),
  ];
  if (lyHolidayDates.length) {
    stmts.push(env.DB.prepare(
      `SELECT location_id, business_date, hour, net_sales, net_sales_h1 FROM hourly_sales
        WHERE business_date IN (${lyHolidayDates.map(() => '?').join(',')}) AND location_id IN (${inList}) AND net_sales > 0`,
    ).bind(...lyHolidayDates, ...locations));
  }
  const [lastYear, recent, recentLastYear, lyHolidays = { results: [] }] = await env.DB.batch(stmts);
  const half = halves && [lastYear, recent, recentLastYear, lyHolidays].every((x) => hasHalves(x.results));

  // Store-days: Map "id|date" -> { slot: sales }
  const byDay = (list) => {
    const m = new Map();
    for (const r of list) {
      const k = `${r.location_id}|${r.business_date}`;
      if (!m.has(k)) m.set(k, {});
      const day = m.get(k);
      for (const [slot, v] of slotsOf(r, half)) day[slot] = (day[slot] || 0) + v;
    }
    return m;
  };
  const ly = byDay(lastYear.results);
  const rc = byDay(recent.results);
  const rcLy = byDay(recentLastYear.results);
  const hol = byDay(lyHolidays.results);
  /** Sample days for `ids` from `m`: dates passing `keep`, holidays left out unless asked for. */
  const pick = (m, ids, keep) => [...m].filter(([k]) => {
    const [id, d] = k.split('|');
    return ids.includes(id) && keep(d);
  }).map(([, v]) => v);
  const sameDay = (d) => (x) => weekday(x) === weekday(d) && !holidayDates.has(x);
  const near = (d) => (x) => sameDay(d)(x) && x >= shift(d, -YEAR - AROUND) && x <= shift(d, -YEAR + AROUND);

  const out = {};
  for (const d of sorted) {
    const pair = holidayPairs[d];
    // The shift other stores saw a year earlier, from the recent weeks to this date.
    const pooledFrom = typicalShape(pick(rcLy, locations, sameDay(d)));
    const pooledTo = typicalShape(pick(ly, locations, near(d)));
    const stores = {};
    for (const id of locations) {
      let shape = null;
      let basis = null;
      if (pair) {
        shape = typicalShape(pick(hol, [id], (x) => x === pair.lastYear))
          // A store that wasn't open then takes the stores that were.
          ?? typicalShape(pick(hol, locations, (x) => x === pair.lastYear));
        basis = shape ? 'holiday' : null;
      }
      if (!shape) {
        shape = typicalShape(pick(ly, [id], near(d)));
        basis = shape ? 'last-year' : null;
      }
      if (!shape) {
        shape = shiftShape(typicalShape(pick(rc, [id], sameDay(d))), pooledFrom, pooledTo);
        basis = shape ? 'recent' : null;
      }
      stores[id] = { shape, basis };
    }
    out[d] = { holiday: pair && Object.values(stores).some((s) => s.basis === 'holiday') ? pair : null, stores };
  }
  return { slotMinutes: half ? 30 : 60, days: out };
}

const mondayOf = (s) => shift(s, -((weekday(s) + 6) % 7));
const parseMeta = (value) => {
  try { return JSON.parse(value); } catch { return null; }
};

/**
 * The Forecasting tab's hour-by-hour card for one Monday-Sunday week
 * (?week=YYYY-MM-DD, a Monday): the shape of each store's day by slot (half-
 * hours, or hours until the history has half-hours) and the sales Toast has
 * recorded in each slot so far that week ({ location_id, business_date, slot,
 * net_sales }). The page multiplies the shapes by the day forecasts it
 * already has.
 */
export async function forecastHours(env, url, user, today = pacificDate.format(new Date())) {
  requireSection(user, 'sales');
  const locations = readLocations(url, user);
  const week = url.searchParams.get('week') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(week) || Number.isNaN(Date.parse(week)) || weekday(week) !== 1) {
    throw new HttpError(400, 'week must be a Monday (YYYY-MM-DD)');
  }
  const dates = Array.from({ length: 7 }, (_, i) => shift(week, i));
  const inList = locations.map(() => '?').join(',');
  const last = dates[6] < today ? dates[6] : today;
  const [meta, actual] = await env.DB.batch([
    env.DB.prepare("SELECT value FROM forecast_meta WHERE key = 'holidays'"),
    env.DB.prepare(
      `SELECT location_id, business_date, hour, net_sales, net_sales_h1 FROM hourly_sales
        WHERE business_date BETWEEN ? AND ? AND location_id IN (${inList}) ORDER BY business_date, hour`,
    ).bind(week, last, ...locations),
  ]);
  const holidays = parseMeta(meta.results[0]?.value) || [];
  const booked = week <= today ? actual.results : [];
  const { slotMinutes, days } = await hourShapes(env, locations, dates, mondayOf(today),
    Array.isArray(holidays) ? holidays : [], hasHalves(booked));
  return {
    week,
    today,
    slotMinutes,
    days,
    actual: booked.flatMap((r) => slotsOf(r, slotMinutes === 30)
      .map(([slot, net]) => ({ location_id: r.location_id, business_date: r.business_date, slot, net_sales: Math.round(net * 100) / 100 }))),
  };
}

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
  const [{ results: actual }, { results: synced }] = await env.DB.batch([
    env.DB.prepare(
      `SELECT location_id, business_date, net_sales FROM daily_sales
        WHERE business_date BETWEEN ? AND ? AND location_id IN (${inList}) ORDER BY business_date`,
    ).bind(shift(first, -ACTUAL_LOOKBACK_DAYS), today, ...locations),
    // When today's sales were last read from Toast, per store.
    env.DB.prepare(`SELECT location_id, synced_at FROM sync_log WHERE business_date = ? AND location_id IN (${inList})`)
      .bind(today, ...locations),
  ]);

  const parsed = {};
  for (const { key, value } of meta.results) {
    const v = parseMeta(value);
    if (v !== null) parsed[key] = v;
  }
  // Tourism rows and accuracy are per location: keep the user's only.
  for (const k of ['tourism', 'accuracy']) {
    if (Array.isArray(parsed[k])) parsed[k] = parsed[k].filter((r) => locations.includes(r.locationId));
  }
  // The holiday calendar is only for the hourly shapes.
  const holidays = Array.isArray(parsed.holidays) ? parsed.holidays : [];
  delete parsed.holidays;

  // Today's shape per store by slot, to forecast the part of the day still to
  // come (the same shape as the hour-by-hour card).
  const { slotMinutes, days } = await hourShapes(env, locations, [today], mondayOf(today), holidays);
  const shapes = days[today]?.stores || {};
  const slotShare = Object.fromEntries(Object.entries(shapes).filter(([, s]) => s.shape).map(([id, s]) => [id, s.shape]));

  return {
    locations,
    daily: daily.results,
    weekly: weeklyRows,
    actual,
    meta: parsed,
    combinedRange: showsAll,
    today: { date: today, slotMinutes, slotShare, syncedAt: Object.fromEntries(synced.map((r) => [r.location_id, r.synced_at])) },
  };
}
