import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { recordActivity } from '../src/auth.js';

function env() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../../db/migrations/0010_user_activity.sql', import.meta.url), 'utf8'));
  let writes = 0;
  const DB = {
    prepare: (sql) => ({
      bind: (...args) => ({
        run: async () => {
          // node:sqlite numbers ?NNN params from 1; pass them positionally.
          const r = db.prepare(sql).run(...args);
          writes += Number(r.changes);
          return r;
        },
      }),
    }),
  };
  return { env: { DB }, db, writes: () => writes };
}
const row = (db) => db.prepare('SELECT last_login, last_seen FROM user_activity WHERE email = ?').get('gm@example.com');
const T = Date.parse('2026-12-07T16:00:00Z');

test('records the sign-in and activity, writing at most every 10 minutes', async () => {
  const { env: e, db, writes } = env();
  await recordActivity(e, 'gm@example.com', '2026-12-07T15:55:00.000Z', T);
  assert.deepEqual({ ...row(db) }, { last_login: '2026-12-07T15:55:00.000Z', last_seen: '2026-12-07T16:00:00.000Z' });
  await recordActivity(e, 'gm@example.com', '2026-12-07T15:55:00.000Z', T + 5 * 60000); // same session, 5 min later
  assert.equal(writes(), 1);
  await recordActivity(e, 'gm@example.com', '2026-12-07T15:55:00.000Z', T + 11 * 60000);
  assert.equal(row(db).last_seen, '2026-12-07T16:11:00.000Z');
  // A new sign-in is stored at once; an older token never moves it back.
  await recordActivity(e, 'gm@example.com', '2026-12-07T16:12:00.000Z', T + 12 * 60000);
  assert.equal(row(db).last_login, '2026-12-07T16:12:00.000Z');
  await recordActivity(e, 'gm@example.com', '2026-12-01T10:00:00.000Z', T + 30 * 60000);
  assert.equal(row(db).last_login, '2026-12-07T16:12:00.000Z');
});

test('never fails the request', async () => {
  await recordActivity({ DB: { prepare: () => { throw new Error('no such table'); } } }, 'x@example.com', null);
});
