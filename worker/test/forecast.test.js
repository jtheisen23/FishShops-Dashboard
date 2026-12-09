import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { forecast, forecastHours, shiftShape, typicalShape } from '../src/forecast.js';

const MIGRATIONS = new URL('../../db/migrations/', import.meta.url);

// Just enough of the D1 binding, backed by a real in-memory SQLite database.
function d1(db) {
  const run = (sql, args) => {
    const s = db.prepare(sql);
    if (/^\s*SELECT/i.test(sql)) return { results: s.all(...args) };
    s.run(...args);
    return { results: [] };
  };
  const stmt = (sql, args = []) => ({ sql, args, bind: (...a) => stmt(sql, a), all: async () => run(sql, args) });
  return { prepare: (sql) => stmt(sql), batch: async (stmts) => stmts.map((s) => run(s.sql, s.args)) };
}

const user = (locations, sales = true) => ({ email: 'gm@example.com', locations, sections: { sales } });
const url = (q = '') => new URL(`https://x.test/api/forecast${q}`);

let env;
let db;
beforeEach(() => {
  half = null;
  db = new DatabaseSync(':memory:');
  for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()) {
    db.exec(readFileSync(new URL(f, MIGRATIONS), 'utf8'));
  }
  db.exec(`INSERT INTO locations (id, name) VALUES ('PL', 'Point Loma'), ('PB', 'Pacific Beach')`);
  for (const id of ['PL', 'PB']) {
    db.prepare("INSERT INTO forecast_daily VALUES (?, '2026-12-07', 1000, 900, 1100, 'Lent')").run(id);
    db.prepare("INSERT INTO forecast_weekly VALUES (?, '2026-12-07', 7000, 6000, 8000)").run(id);
    db.prepare("INSERT INTO daily_sales (location_id, business_date, net_sales) VALUES (?, '2025-12-08', 950)").run(id);
  }
  db.prepare("INSERT INTO forecast_weekly VALUES ('ALL', '2026-12-07', 14000, 12500, 15500)").run();
  db.prepare("INSERT INTO forecast_meta VALUES ('tourism', ?)").run(JSON.stringify([{ locationId: 'PL' }, { locationId: 'PB' }]));
  db.prepare("INSERT INTO forecast_meta VALUES ('run', ?)").run(JSON.stringify({ made: '2026-12-05' }));
  env = { DB: d1(db) };
});

test('returns only the locations the user may see', async () => {
  const r = await forecast(env, url(), user(['PL']), '2026-12-05');
  assert.deepEqual([...new Set(r.daily.map((x) => x.location_id))], ['PL']);
  assert.deepEqual(r.actual.map((x) => x.location_id), ['PL']);
  assert.deepEqual(r.meta.tourism, [{ locationId: 'PL' }]);
  // The combined range covers stores this user can't see, so it is left out.
  assert.equal(r.combinedRange, false);
  assert.ok(!r.weekly.some((x) => x.location_id === 'ALL'));
});

test('includes the combined range when every forecast location is shown', async () => {
  const r = await forecast(env, url(), user(['PL', 'PB']), '2026-12-05');
  assert.equal(r.combinedRange, true);
  assert.ok(r.weekly.some((x) => x.location_id === 'ALL'));
  assert.equal(r.meta.run.made, '2026-12-05');
});

test('ignores requested locations outside the user\'s access', async () => {
  const r = await forecast(env, url('?locations=PB'), user(['PL']), '2026-12-05').catch((e) => e);
  assert.equal(r.status, 403);
});

test('needs the sales section', async () => {
  const r = await forecast(env, url(), user(['PL'], false), '2026-12-05').catch((e) => e);
  assert.equal(r.status, 403);
});

// ---------------------------------------------------------------------------
// Hour by hour
// ---------------------------------------------------------------------------
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);
const closeShape = (got, want) => {
  assert.deepEqual(Object.keys(got).sort(), Object.keys(want).sort());
  for (const k of Object.keys(want)) close(got[k], want[k]);
};
/**
 * One store-day of hourly sales: { hour: sales }, with `half` of each hour in
 * its first half-hour, or null: synced before half-hours were recorded.
 */
let half = null;
const hours = (id, date, byHour, firstHalf = half) => {
  for (const [hr, v] of Object.entries(byHour)) {
    db.prepare('INSERT INTO hourly_sales (location_id, business_date, hour, net_sales, net_sales_h1) VALUES (?, ?, ?, ?, ?)')
      .run(id, date, Number(hr), v, firstHalf === null ? null : v * firstHalf);
  }
};
const hoursUrl = (week) => new URL(`https://x.test/api/forecast/hours?week=${week}`);
// Today is Wednesday, December 16, 2026 (this week starts Monday the 14th).
const TODAY = '2026-12-16';

/**
 * Point Loma a year earlier: even lunch and dinner on the Wednesdays around
 * December 17, 2025, a lunch-heavy Wednesday in October (the recent weeks a
 * year earlier only), and an early close on Christmas Eve. Recently its
 * Wednesdays have been lunch-heavy. Oceanside opened in 2026.
 */
function hourlyHistory() {
  db.exec(`INSERT INTO locations (id, name) VALUES ('OC', 'Oceanside')`);
  db.prepare("INSERT INTO forecast_meta VALUES ('holidays', ?)").run(JSON.stringify([
    { holiday: 'Christmas Eve', date: '2025-12-24' }, { holiday: 'Christmas Eve', date: '2026-12-24' },
    { holiday: 'Closed: Christmas', date: '2025-12-25' },
  ]));
  for (const d of ['2025-12-03', '2025-12-10', '2025-12-17']) hours('PL', d, { 12: 500, 18: 500 });
  hours('PL', '2025-10-22', { 12: 800, 18: 200 });
  hours('PL', '2025-12-24', { 11: 600, 12: 400 });
  for (const d of ['2026-11-25', '2026-12-02', '2026-12-09']) hours('PL', d, { 12: 900, 18: 100 });
  hours('OC', '2026-12-09', { 12: 600, 18: 400 });
}

test('a typical day drops the oddest day of each hour and very small hours', () => {
  const days = Array.from({ length: 7 }, () => ({ 12: 50, 18: 50 }));
  days.push({ 12: 100 });                       // an early close
  closeShape(typicalShape(days), { 12: 0.5, 18: 0.5 });
  closeShape(typicalShape([{ 9: 1, 12: 499, 18: 500 }]), { 12: 499 / 999, 18: 500 / 999 }); // 9am: 0.1%, left out
  assert.equal(typicalShape([]), null);
  assert.equal(typicalShape([{ 12: 0 }]), null);
});

test('the seasonal shift is kept within 1/3 to 3 and skips thin hours', () => {
  closeShape(shiftShape({ 12: 0.5, 18: 0.5 }, { 12: 0.1, 18: 0.9 }, { 12: 0.9, 18: 0.1 }), { 12: 0.9, 18: 0.1 });
  closeShape(shiftShape({ 12: 0.5, 18: 0.5 }, { 12: 0.001, 18: 0.999 }, { 12: 0.5, 18: 0.5 }), { 12: 0.5 / (0.5 + 0.5 * 0.5 / 0.999), 18: (0.5 * 0.5 / 0.999) / (0.5 + 0.5 * 0.5 / 0.999) });
  assert.deepEqual(shiftShape({ 12: 1 }, null, { 12: 1 }), { 12: 1 });
});

test('hours follow the same weeks last year, not the last 8 weeks', async () => {
  hourlyHistory();
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL']), TODAY);
  assert.equal(r.slotMinutes, 60); // no half-hours recorded yet: by the hour
  assert.deepEqual(Object.keys(r.days), ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']);
  assert.equal(r.days['2026-12-16'].stores.PL.basis, 'last-year');
  closeShape(r.days['2026-12-16'].stores.PL.shape, { 12: 0.5, 18: 0.5 });
  assert.equal(r.days['2026-12-16'].holiday, null);
  // No Monday sales a year earlier or recently: no shape.
  assert.equal(r.days['2026-12-14'].stores.PL.shape, null);
});

test('a holiday follows the same holiday last year, and is left out of other days', async () => {
  hourlyHistory();
  const r = await forecastHours(env, hoursUrl('2026-12-21'), user(['PL', 'OC']), TODAY);
  const eve = r.days['2026-12-24'];
  assert.deepEqual(eve.holiday, { name: 'Christmas Eve', lastYear: '2025-12-24' });
  assert.equal(eve.stores.PL.basis, 'holiday');
  closeShape(eve.stores.PL.shape, { 11: 0.6, 12: 0.4 });
  // Oceanside wasn't open last Christmas Eve: it takes the stores that were.
  assert.equal(eve.stores.OC.basis, 'holiday');
  closeShape(eve.stores.OC.shape, { 11: 0.6, 12: 0.4 });
  // Wednesday the 23rd centres on Christmas Eve 2025, which doesn't count as a normal Wednesday.
  closeShape(r.days['2026-12-23'].stores.PL.shape, { 12: 0.5, 18: 0.5 });
});

test('a store with no sales a year ago uses its last 8 weeks, shifted for the season', async () => {
  hourlyHistory();
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL', 'OC']), TODAY);
  const oc = r.days['2026-12-16'].stores.OC;
  assert.equal(oc.basis, 'recent');
  // Point Loma went from 60/40 (October to mid-December 2025) to 50/50 (around December 17):
  // Oceanside's recent 60/40 moves the same way.
  closeShape(oc.shape, { 12: 0.5, 18: 0.5 });
});

test('returns the hourly sales booked so far that week, for the user\'s stores only', async () => {
  hourlyHistory();
  hours('PL', '2026-12-14', { 12: 300 });
  hours('PL', '2026-12-16', { 11: 50 });
  hours('PL', '2026-12-17', { 11: 70 });  // after today: not returned
  hours('OC', '2026-12-14', { 12: 999 });
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL']), TODAY);
  assert.deepEqual(r.actual.map((x) => [x.location_id, x.business_date, x.slot, x.net_sales]), [['PL', '2026-12-14', 12, 300], ['PL', '2026-12-16', 11, 50]]);
  assert.deepEqual(Object.keys(r.days[TODAY].stores), ['PL']);
  const later = await forecastHours(env, hoursUrl('2026-12-21'), user(['PL']), TODAY);
  assert.deepEqual(later.actual, []);
});

test('the week must be a Monday, and the user needs the sales section', async () => {
  for (const w of ['2026-12-15', 'monday', '']) {
    const r = await forecastHours(env, hoursUrl(w), user(['PL']), TODAY).catch((e) => e);
    assert.equal(r.status, 400);
  }
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL'], false), TODAY).catch((e) => e);
  assert.equal(r.status, 403);
});

test("today's rest-of-day shape on the main forecast is the same as the hourly card's", async () => {
  hourlyHistory();
  const r = await forecast(env, url(), user(['PL', 'PB']), TODAY);
  assert.equal(r.today.slotMinutes, 60);
  closeShape(r.today.slotShare.PL, { 12: 0.5, 18: 0.5 });
  assert.equal(r.today.slotShare.PB, undefined);
  // The holiday calendar is only for the shapes.
  assert.equal(r.meta.holidays, undefined);
});

test('half-hours once every day the shapes read has them', async () => {
  half = 0.4; // 40% of each hour in its first half
  hourlyHistory();
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL', 'OC']), TODAY);
  assert.equal(r.slotMinutes, 30);
  closeShape(r.days['2026-12-16'].stores.PL.shape, { 12: 0.2, 12.5: 0.3, 18: 0.2, 18.5: 0.3 });
  closeShape(r.days['2026-12-16'].stores.OC.shape, { 12: 0.2, 12.5: 0.3, 18: 0.2, 18.5: 0.3 });
  const eve = await forecastHours(env, hoursUrl('2026-12-21'), user(['PL']), TODAY);
  closeShape(eve.days['2026-12-24'].stores.PL.shape, { 11: 0.24, 11.5: 0.36, 12: 0.16, 12.5: 0.24 });
  const main = await forecast(env, url(), user(['PL']), TODAY);
  assert.equal(main.today.slotMinutes, 30);
  closeShape(main.today.slotShare.PL, { 12: 0.2, 12.5: 0.3, 18: 0.2, 18.5: 0.3 });
});

test('booked sales come by the half-hour, and any day without them keeps the card by the hour', async () => {
  half = 0.4;
  hourlyHistory();
  hours('PL', '2026-12-14', { 12: 300 }, 0.25);
  hours('PL', '2026-12-16', { 11: 50 }, 1);
  const r = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL']), TODAY);
  assert.equal(r.slotMinutes, 30);
  assert.deepEqual(r.actual.map((x) => [x.business_date, x.slot, x.net_sales]),
    [['2026-12-14', 12, 75], ['2026-12-14', 12.5, 225], ['2026-12-16', 11, 50], ['2026-12-16', 11.5, 0]]);
  // This week's Tuesday was read before half-hours were recorded.
  hours('PL', '2026-12-15', { 12: 100 }, null);
  const mixed = await forecastHours(env, hoursUrl('2026-12-14'), user(['PL']), TODAY);
  assert.equal(mixed.slotMinutes, 60);
  closeShape(mixed.days['2026-12-16'].stores.PL.shape, { 12: 0.5, 18: 0.5 });
  assert.deepEqual(mixed.actual.map((x) => [x.business_date, x.slot, x.net_sales]), [['2026-12-14', 12, 300], ['2026-12-15', 12, 100], ['2026-12-16', 11, 50]]);
  // So does a sample day a year back that the re-pull hasn't reached.
  hours('PL', '2025-11-26', { 12: 500, 18: 500 }, null);
  const old = await forecastHours(env, hoursUrl('2026-12-21'), user(['PL']), TODAY);
  assert.equal(old.slotMinutes, 60);
});
