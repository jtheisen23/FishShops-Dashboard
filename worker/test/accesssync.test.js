import { test } from 'node:test';
import assert from 'node:assert/strict';
import { syncAccess, signInEmails } from '../src/accesssync.js';

const users = [{ email: 'gm@example.com' }, { email: 'Owner@Example.com' }];
const db = { prepare: () => ({ all: async () => ({ results: users }) }) };
const env = (extra = {}) => ({ DB: db, CF_ACCESS_TOKEN: 't', CF_ACCOUNT_ID: 'acct', ACCESS_POLICY_ID: 'pol', BOOTSTRAP_ADMINS: 'boss@example.com, gm@example.com', ...extra });

function fakeCloudflare(include, { fail = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : null });
    if (fail && init.method === 'PUT') return new Response(JSON.stringify({ success: false, errors: [{ message: 'Authentication error' }] }), { status: 403 });
    return new Response(JSON.stringify({ success: true, result: { name: 'Dashboard users', decision: 'allow', include, exclude: [], require: [], session_duration: '24h' } }));
  };
  return { calls, fetchImpl };
}

test('the sign-in list is every active user plus the always-admins, lower-cased', async () => {
  assert.deepEqual(await signInEmails(env()), ['boss@example.com', 'gm@example.com', 'owner@example.com']);
});

test('rewrites the policy with added and removed people', async () => {
  const cf = fakeCloudflare([{ email: { email: 'gm@example.com' } }, { email: { email: 'gone@example.com' } }]);
  const r = await syncAccess(env(), cf.fetchImpl);
  assert.equal(r.status, 'ok');
  assert.deepEqual(r.added, ['boss@example.com', 'owner@example.com']);
  assert.deepEqual(r.removed, ['gone@example.com']);
  const put = cf.calls.find((c) => c.method === 'PUT');
  assert.match(put.url, /\/accounts\/acct\/access\/policies\/pol$/);
  assert.equal(put.body.name, 'Dashboard users');
  assert.deepEqual(put.body.include.map((i) => i.email.email), ['boss@example.com', 'gm@example.com', 'owner@example.com']);
});

test('no change, no write', async () => {
  const cf = fakeCloudflare(['boss@example.com', 'gm@example.com', 'owner@example.com'].map((email) => ({ email: { email } })));
  assert.equal((await syncAccess(env(), cf.fetchImpl)).status, 'unchanged');
  assert.equal(cf.calls.filter((c) => c.method === 'PUT').length, 0);
});

test('off without a token; errors are reported, not thrown', async () => {
  assert.equal((await syncAccess(env({ CF_ACCESS_TOKEN: '' }))).status, 'off');
  const r = await syncAccess(env(), fakeCloudflare([], { fail: true }).fetchImpl);
  assert.equal(r.status, 'error');
  assert.match(r.message, /Authentication error/);
});
