import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { forecast } from '../src/forecast.js';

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
beforeEach(() => {
  const db = new DatabaseSync(':memory:');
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
