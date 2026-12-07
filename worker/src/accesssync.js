// Keeps the Cloudflare Access sign-in list in step with the Admin tab.
//
// Cloudflare Access only emails a one-time code to addresses its policies
// allow, and says nothing to anyone else, so a user added on the Admin tab
// can't sign in until they are on that list too. This rewrites one Access
// policy (ACCESS_POLICY_ID, attached to the dashboard's Access application)
// to hold every active user plus the BOOTSTRAP_ADMINS. Other policies on the
// application are left alone.
//
// Needs CF_ACCOUNT_ID and ACCESS_POLICY_ID (wrangler.toml vars) and the
// CF_ACCESS_TOKEN secret: an API token with Access: Apps and Policies Edit.

const API = 'https://api.cloudflare.com/client/v4';

export function accessSyncConfigured(env) {
  return !!(env.CF_ACCESS_TOKEN && env.CF_ACCOUNT_ID && env.ACCESS_POLICY_ID);
}

/** Emails that should be able to get a sign-in code: active users and the always-admins. */
export async function signInEmails(env) {
  const { results } = await env.DB.prepare('SELECT email FROM users WHERE active = 1').all();
  const boot = String(env.BOOTSTRAP_ADMINS || '').split(',').map((s) => s.trim()).filter(Boolean);
  return [...new Set([...results.map((r) => r.email), ...boot].map((e) => e.trim().toLowerCase()).filter(Boolean))].sort();
}

/**
 * Rewrites the managed Access policy. Never throws: returns
 * { status: 'off' | 'ok' | 'unchanged' | 'error', count?, added?, removed?, message? }.
 */
export async function syncAccess(env, fetchImpl = fetch) {
  if (!accessSyncConfigured(env)) return { status: 'off' };
  try {
    const emails = await signInEmails(env);
    if (!emails.length) return { status: 'error', message: 'No active users to allow' };
    const url = `${API}/accounts/${env.CF_ACCOUNT_ID}/access/policies/${env.ACCESS_POLICY_ID}`;
    const headers = { Authorization: `Bearer ${env.CF_ACCESS_TOKEN}`, 'Content-Type': 'application/json' };
    const cur = await call(fetchImpl, url, { headers });
    const before = new Set((cur.include || []).map((r) => r.email?.email?.toLowerCase()).filter(Boolean));
    const added = emails.filter((e) => !before.has(e));
    const removed = [...before].filter((e) => !emails.includes(e));
    if (!added.length && !removed.length && before.size === (cur.include || []).length) {
      return { status: 'unchanged', count: emails.length };
    }
    await call(fetchImpl, url, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        name: cur.name,
        decision: cur.decision || 'allow',
        include: emails.map((email) => ({ email: { email } })),
        exclude: cur.exclude || [],
        require: cur.require || [],
        ...(cur.session_duration ? { session_duration: cur.session_duration } : {}),
      }),
    });
    return { status: 'ok', count: emails.length, added, removed };
  } catch (err) {
    return { status: 'error', message: String(err?.message || err).slice(0, 300) };
  }
}

async function call(fetchImpl, url, init) {
  const res = await fetchImpl(url, init);
  let body = null;
  try {
    body = await res.json();
  } catch {
    // fall through
  }
  if (!res.ok || !body?.success) {
    const msg = body?.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
    throw new Error(`Cloudflare Access ${init.method || 'GET'} failed: ${msg}`);
  }
  return body.result;
}
