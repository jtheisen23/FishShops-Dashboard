// Read-only data endpoints. Every query is scoped to the locations the
// signed-in user is allowed to see, and each section checks its permission.

import { HttpError, requireSection } from './auth.js';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 1100;

function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}

function readPeriod(params, startKey, endKey, required) {
  const start = params.get(startKey);
  const end = params.get(endKey);
  if (!start && !end && !required) return null;
  if (!DATE_RE.test(start || '') || !DATE_RE.test(end || '')) {
    throw new HttpError(400, `${startKey} and ${endKey} must be YYYY-MM-DD`);
  }
  if (end < start) throw new HttpError(400, `${endKey} is before ${startKey}`);
  if (daysBetween(start, end) > MAX_RANGE_DAYS) throw new HttpError(400, 'Date range is too long');
  return { start, end };
}

/** Parses ?start&end&cstart&cend&locations=PL,PB and intersects locations with the user's rights. */
export function readQuery(url, user) {
  const p = url.searchParams;
  const current = readPeriod(p, 'start', 'end', true);
  const compare = readPeriod(p, 'cstart', 'cend', false);
  const requested = (p.get('locations') || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const allowed = new Set(user.locations);
  const locations = requested.length ? requested.filter((l) => allowed.has(l)) : [...allowed];
  if (!locations.length) throw new HttpError(403, 'You do not have access to any of the requested locations');
  return { current, compare, locations };
}

/** Runs one parameterized query for the current period and (optionally) the comparison period. */
async function bothPeriods(env, q, sql, extraBinds = []) {
  const inList = q.locations.map(() => '?').join(',');
  const text = sql.replaceAll('{LOCATIONS}', inList);
  const stmt = (period) => env.DB.prepare(text).bind(period.start, period.end, ...q.locations, ...extraBinds);
  const stmts = [stmt(q.current)];
  if (q.compare) stmts.push(stmt(q.compare));
  const res = await env.DB.batch(stmts);
  return { current: res[0].results, compare: q.compare ? res[1].results : null };
}

const RANGE = 'business_date BETWEEN ? AND ? AND location_id IN ({LOCATIONS})';

// Toast jobs left out of every labor figure (hours, cost, labor %, SPLH).
// Matched case-insensitively. The rows stay in D1, so removing a name here
// brings them back for all dates.
export const EXCLUDED_JOBS = ['register'];
const LABOR_RANGE = `${RANGE} AND LOWER(TRIM(job_title)) NOT IN (${EXCLUDED_JOBS.map((j) => `'${j}'`).join(', ')})`;

function stripDiscounts(rows) {
  return rows?.map(({ gross_sales, discounts, voids, void_count, ...rest }) => rest) ?? null;
}

export async function overview(env, url, user) {
  requireSection(user, 'sales');
  const q = readQuery(url, user);

  const [totals, daily] = await Promise.all([
    bothPeriods(
      env,
      q,
      `SELECT location_id, COUNT(*) AS days, SUM(orders) AS orders, SUM(checks) AS checks, SUM(guests) AS guests,
              SUM(gross_sales) AS gross_sales, SUM(discounts) AS discounts, SUM(net_sales) AS net_sales,
              SUM(voids) AS voids, SUM(void_count) AS void_count, SUM(tax) AS tax, SUM(tips) AS tips,
              SUM(service_charges) AS service_charges
         FROM daily_sales WHERE ${RANGE} GROUP BY location_id`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT business_date, location_id, orders, guests, gross_sales, discounts, net_sales, voids, void_count
         FROM daily_sales WHERE ${RANGE} ORDER BY business_date`,
    ),
  ]);

  let labor = null;
  let laborDaily = null;
  if (user.sections.labor) {
    [labor, laborDaily] = await Promise.all([
      bothPeriods(
        env,
        q,
        `SELECT location_id, SUM(regular_hours + overtime_hours) AS hours, SUM(overtime_hours) AS overtime_hours,
                SUM(regular_cost + overtime_cost) AS cost
           FROM labor_daily WHERE ${LABOR_RANGE} GROUP BY location_id`,
      ),
      bothPeriods(
        env,
        q,
        `SELECT business_date, location_id, SUM(regular_hours + overtime_hours) AS hours,
                SUM(regular_cost + overtime_cost) AS cost
           FROM labor_daily WHERE ${LABOR_RANGE} GROUP BY business_date, location_id ORDER BY business_date`,
      ),
    ]);
  }

  if (!user.sections.discounts) {
    for (const k of ['current', 'compare']) {
      totals[k] = stripDiscounts(totals[k]);
      daily[k] = stripDiscounts(daily[k]);
    }
  }
  return { query: q, totals, daily, labor, laborDaily };
}

export const MIX_DIMENSIONS = new Set(['dining_option', 'revenue_center', 'sales_category']);

export async function mix(env, url, user) {
  requireSection(user, 'sales');
  const q = readQuery(url, user);
  const dimension = url.searchParams.get('dimension') || 'hour';

  if (dimension === 'hour') {
    const r = await bothPeriods(
      env,
      q,
      `SELECT location_id, hour AS label, SUM(orders) AS orders, SUM(guests) AS guests, SUM(net_sales) AS net_sales
         FROM hourly_sales WHERE ${RANGE} GROUP BY location_id, hour ORDER BY hour`,
    );
    return { query: q, dimension, ...r };
  }
  if (dimension === 'weekday') {
    // 0 = Sunday. Days counted so the UI can show average per weekday.
    const r = await bothPeriods(
      env,
      q,
      `SELECT location_id, CAST(strftime('%w', business_date) AS INTEGER) AS label, COUNT(*) AS days,
              SUM(orders) AS orders, SUM(guests) AS guests, SUM(net_sales) AS net_sales
         FROM daily_sales WHERE ${RANGE} GROUP BY location_id, label ORDER BY label`,
    );
    return { query: q, dimension, ...r };
  }
  if (!MIX_DIMENSIONS.has(dimension)) throw new HttpError(400, 'Unknown dimension');
  // Labels an admin has grouped (Admin > Category groups) are merged here.
  const r = await bothPeriods(
    env,
    q,
    `SELECT location_id, COALESCE(g.group_name, m.label) AS label, m.label AS source_label, SUM(orders) AS orders,
            SUM(quantity) AS quantity, SUM(net_sales) AS net_sales
       FROM sales_mix m
       LEFT JOIN category_groups g ON g.dimension = m.dimension AND g.source_label = m.label
      WHERE ${RANGE} AND m.dimension = ?
      GROUP BY location_id, COALESCE(g.group_name, m.label), m.label ORDER BY net_sales DESC`,
    [dimension],
  );
  return { query: q, dimension, ...r };
}

// Discount names an admin has grouped (Admin > Category groups > Discounts) are merged here.
export async function discounts(env, url, user) {
  requireSection(user, 'discounts');
  const q = readQuery(url, user);
  const [byName, byLocation, byApprover, daily, approvals] = await Promise.all([
    bothPeriods(
      env,
      q,
      `SELECT COALESCE(g.group_name, d.discount_name) AS discount_name, d.discount_name AS source_name, SUM(uses) AS uses, SUM(amount) AS amount
         FROM discount_sales d LEFT JOIN category_groups g ON g.dimension = 'discount' AND g.source_label = d.discount_name
        WHERE ${RANGE} GROUP BY COALESCE(g.group_name, d.discount_name), d.discount_name ORDER BY amount DESC`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT location_id, COALESCE(g.group_name, d.discount_name) AS discount_name, d.discount_name AS source_name, SUM(uses) AS uses, SUM(amount) AS amount
         FROM discount_sales d LEFT JOIN category_groups g ON g.dimension = 'discount' AND g.source_label = d.discount_name
        WHERE ${RANGE} GROUP BY location_id, COALESCE(g.group_name, d.discount_name), d.discount_name`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT approver, COALESCE(g.group_name, d.discount_name) AS discount_name, SUM(uses) AS uses, SUM(amount) AS amount
         FROM discount_sales d LEFT JOIN category_groups g ON g.dimension = 'discount' AND g.source_label = d.discount_name
        WHERE ${RANGE} AND approver <> '' GROUP BY approver, COALESCE(g.group_name, d.discount_name) ORDER BY amount DESC`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT business_date, location_id, gross_sales, discounts, net_sales
         FROM daily_sales WHERE ${RANGE} ORDER BY business_date`,
    ),
    // Who approved each Toast discount, for the "Approved by" column.
    bothPeriods(
      env,
      { ...q, compare: null },
      `SELECT COALESCE(g.group_name, d.discount_name) AS discount_name, d.discount_name AS source_name, approver,
              SUM(uses) AS uses, SUM(amount) AS amount
         FROM discount_sales d LEFT JOIN category_groups g ON g.dimension = 'discount' AND g.source_label = d.discount_name
        WHERE ${RANGE} AND approver <> '' GROUP BY COALESCE(g.group_name, d.discount_name), d.discount_name, approver`,
    ),
  ]);
  return { query: q, byName, byLocation, byApprover, daily, approvals: approvals.current };
}

export async function labor(env, url, user) {
  requireSection(user, 'labor');
  const q = readQuery(url, user);
  const [byJob, byLocationJob, daily, sales] = await Promise.all([
    bothPeriods(
      env,
      q,
      `SELECT COALESCE(g.group_name, l.job_title) AS job_title, l.job_title AS source_name,
              SUM(regular_hours) AS regular_hours, SUM(overtime_hours) AS overtime_hours,
              SUM(regular_cost) AS regular_cost, SUM(overtime_cost) AS overtime_cost, SUM(shifts) AS shifts
         FROM labor_daily l LEFT JOIN category_groups g ON g.dimension = 'labor_job' AND g.source_label = l.job_title
        WHERE ${LABOR_RANGE} GROUP BY COALESCE(g.group_name, l.job_title), l.job_title ORDER BY SUM(regular_cost + overtime_cost) DESC`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT location_id, COALESCE(g.group_name, l.job_title) AS job_title, l.job_title AS source_name,
              SUM(regular_hours + overtime_hours) AS hours, SUM(overtime_hours) AS overtime_hours,
              SUM(regular_cost + overtime_cost) AS cost
         FROM labor_daily l LEFT JOIN category_groups g ON g.dimension = 'labor_job' AND g.source_label = l.job_title
        WHERE ${LABOR_RANGE} GROUP BY location_id, COALESCE(g.group_name, l.job_title), l.job_title`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT business_date, location_id, SUM(regular_hours + overtime_hours) AS hours,
              SUM(overtime_hours) AS overtime_hours, SUM(regular_cost + overtime_cost) AS cost
         FROM labor_daily WHERE ${LABOR_RANGE} GROUP BY business_date, location_id ORDER BY business_date`,
    ),
    bothPeriods(
      env,
      q,
      `SELECT business_date, location_id, net_sales, guests FROM daily_sales WHERE ${RANGE} ORDER BY business_date`,
    ),
  ]);
  // Labor % and SPLH need net sales; users with labor but not sales access
  // get hours and cost only.
  return { query: q, byJob, byLocationJob, daily, sales: user.sections.sales ? sales : null };
}

export async function items(env, url, user) {
  requireSection(user, 'items');
  const q = readQuery(url, user);
  const limit = Math.min(200, Math.max(5, Number(url.searchParams.get('limit')) || 50));
  const r = await bothPeriods(
    env,
    q,
    `SELECT item_name, COALESCE(g.group_name, i.sales_category) AS sales_category, SUM(quantity) AS quantity,
            SUM(gross_sales) AS gross_sales, SUM(net_sales) AS net_sales
       FROM item_sales i
       LEFT JOIN category_groups g ON g.dimension = 'sales_category' AND g.source_label = i.sales_category
      WHERE ${RANGE}
      GROUP BY item_name, COALESCE(g.group_name, i.sales_category) ORDER BY net_sales DESC LIMIT ?`,
    [limit],
  );
  return { query: q, limit, ...r };
}

const laDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' });

export async function locations(env, user) {
  if (!user.locations.length) return { locations: [] };
  // "Yesterday" in Pacific time, to report whether it was re-synced after the
  // day ended (a sync during service leaves the dinner rush missing).
  const today = laDate.format(new Date());
  const y = new Date(`${today}T12:00:00Z`);
  y.setUTCDate(y.getUTCDate() - 1);
  const yesterday = y.toISOString().slice(0, 10);
  const { results } = await env.DB.prepare(
    `SELECT l.id, l.name, l.timezone,
            (SELECT MAX(business_date) FROM daily_sales d WHERE d.location_id = l.id) AS last_business_date,
            (SELECT MIN(business_date) FROM daily_sales d WHERE d.location_id = l.id) AS first_business_date,
            (SELECT MAX(synced_at) FROM sync_log s WHERE s.location_id = l.id) AS last_synced_at,
            (SELECT synced_at FROM sync_log s WHERE s.location_id = l.id AND s.business_date = ?) AS yesterday_synced_at
       FROM locations l
      WHERE l.id IN (${user.locations.map(() => '?').join(',')})
      ORDER BY l.sort_order, l.name`,
  )
    .bind(yesterday, ...user.locations)
    .all();
  for (const r of results) {
    r.yesterday = yesterday;
    // Complete once synced on a later Pacific date than the day itself.
    r.yesterday_complete = !!r.yesterday_synced_at && laDate.format(new Date(r.yesterday_synced_at)) > yesterday;
  }
  return { locations: results };
}

const shiftDate = (s, n) => {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * 7shifts tab (users with the 7shifts permission, for their own locations): scheduled labor
 * (7shifts) against actual labor and sales (Toast) for the selected period,
 * plus the next 14 days of schedule with a sales projection from the last 4
 * weeks' same-weekday average. Toast labor needs the labor section and sales
 * figures the sales section, as on the other tabs.
 */
export async function sevenShifts(env, url, user) {
  requireSection(user, 'sevenshifts');
  const q = readQuery(url, user);
  const today = laDate.format(new Date());
  const upEnd = shiftDate(today, 13);
  const histStart = shiftDate(today, -28);
  const inList = q.locations.map(() => '?').join(',');
  const binds = (start, end) => [start, end, ...q.locations];
  const { start, end } = q.current;
  const stmt = (sql, b) => env.DB.prepare(sql.replaceAll('{LOCATIONS}', inList)).bind(...b);

  const res = await env.DB.batch([
    stmt(`SELECT business_date, location_id, SUM(hours) AS hours, SUM(cost) AS cost, SUM(shifts) AS shifts,
                 SUM(open_shifts) AS open_shifts, SUM(open_hours) AS open_hours
            FROM scheduled_labor WHERE ${RANGE} GROUP BY business_date, location_id ORDER BY business_date`, binds(start, end)),
    stmt(`SELECT business_date, location_id, SUM(regular_hours + overtime_hours) AS hours, SUM(regular_cost + overtime_cost) AS cost
            FROM labor_daily WHERE ${LABOR_RANGE} GROUP BY business_date, location_id ORDER BY business_date`, binds(start, end)),
    stmt(`SELECT business_date, location_id, net_sales FROM daily_sales WHERE ${RANGE} ORDER BY business_date`, binds(start, end)),
    stmt(`SELECT role AS name, SUM(hours) AS hours, SUM(cost) AS cost, SUM(shifts) AS shifts
            FROM scheduled_labor WHERE ${RANGE} GROUP BY role`, binds(start, end)),
    stmt(`SELECT COALESCE(g.group_name, l.job_title) AS name, l.job_title AS source_name,
                 SUM(regular_hours + overtime_hours) AS hours, SUM(regular_cost + overtime_cost) AS cost
            FROM labor_daily l LEFT JOIN category_groups g ON g.dimension = 'labor_job' AND g.source_label = l.job_title
           WHERE ${LABOR_RANGE} GROUP BY COALESCE(g.group_name, l.job_title), l.job_title`, binds(start, end)),
    stmt(`SELECT business_date, location_id, SUM(hours) AS hours, SUM(cost) AS cost, SUM(shifts) AS shifts,
                 SUM(open_shifts) AS open_shifts, SUM(open_hours) AS open_hours
            FROM scheduled_labor WHERE ${RANGE} GROUP BY business_date, location_id ORDER BY business_date`, binds(today, upEnd)),
    stmt(`SELECT location_id, CAST(strftime('%w', business_date) AS INTEGER) AS weekday, AVG(net_sales) AS net_sales
            FROM daily_sales WHERE ${RANGE} GROUP BY location_id, weekday`, binds(histStart, shiftDate(today, -1))),
    stmt(`SELECT location_id, synced_at, first_date, last_date FROM schedule_sync WHERE location_id IN ({LOCATIONS})`, q.locations),
  ]);
  const [scheduled, actual, sales, schedRoles, actualJobs, upcoming, weekdaySales, sync] = res.map((r) => r.results);
  return {
    query: q,
    today,
    upcomingEnd: upEnd,
    scheduled,
    actual: user.sections.labor ? actual : null,
    sales: user.sections.sales ? sales : null,
    schedRoles,
    actualJobs: user.sections.labor ? actualJobs : null,
    upcoming,
    weekdaySales: user.sections.sales ? weekdaySales : null,
    sync,
  };
}

const LOG_BOOK_LIMIT = 3000;

/** 7shifts log book entries for a date range, for the user's assigned locations. */
export async function logBook(env, url, user) {
  requireSection(user, 'sevenshifts');
  const q = readQuery(url, user);
  const { results: all } = await env.DB.prepare(
    `SELECT id, name, timezone FROM locations WHERE id IN (${user.locations.map(() => '?').join(',')}) ORDER BY sort_order, name`,
  )
    .bind(...user.locations)
    .all();
  const locs = q.locations;
  const { results } = await env.DB.prepare(
    `SELECT id, location_id, business_date, category, author, message, comments, attachment_count, attachments, created
       FROM log_book_posts
      WHERE business_date BETWEEN ? AND ? AND location_id IN (${locs.map(() => '?').join(',')})
      ORDER BY business_date DESC, location_id, category
      LIMIT ${LOG_BOOK_LIMIT + 1}`,
  )
    .bind(q.current.start, q.current.end, ...locs)
    .all();
  const truncated = results.length > LOG_BOOK_LIMIT;
  const posts = results.slice(0, LOG_BOOK_LIMIT).map((r) => {
    let comments = [];
    let files = [];
    try { comments = JSON.parse(r.comments || '[]'); } catch { /* keep empty */ }
    try { files = JSON.parse(r.attachments || '[]'); } catch { /* keep empty */ }
    // File paths stay server-side; the page asks for /api/logbook/file?post=&i=.
    return { ...r, comments, attachments: files.map((f, i) => ({ i, name: f.name, image: IMAGE_EXT.test(f.name) })) };
  });
  return { locations: all, posts, truncated };
}

const IMAGE_EXT = /\.(jpe?g|png|gif|webp)$/i;
const SAFE_INLINE = /^(image\/(jpeg|png|gif|webp)|application\/pdf)$/;
const FILE_HOST = 'files.7shifts.com';

/**
 * Streams one log book attachment from 7shifts, adding the 7shifts token
 * (Worker secret SEVENSHIFTS_ACCESS_TOKEN). Only for users assigned to the
 * post's location. Images and PDFs open inline; anything else downloads.
 */
export async function logBookFile(env, url, user) {
  requireSection(user, 'sevenshifts');
  const postId = Number(url.searchParams.get('post'));
  const index = Number(url.searchParams.get('i'));
  if (!Number.isInteger(postId) || !Number.isInteger(index) || index < 0) throw new HttpError(400, 'Bad attachment');
  const row = await env.DB.prepare('SELECT location_id, attachments FROM log_book_posts WHERE id = ?').bind(postId).first();
  if (!row || !user.locations.includes(row.location_id)) throw new HttpError(404, 'Not found');
  let files = [];
  try { files = JSON.parse(row.attachments || '[]'); } catch { /* none */ }
  const file = files[index];
  if (!file) throw new HttpError(404, 'Not found');
  const target = new URL(file.path);
  if (target.protocol !== 'https:' || target.host !== FILE_HOST) throw new HttpError(404, 'Not found');
  if (!env.SEVENSHIFTS_ACCESS_TOKEN) throw new HttpError(503, 'Attachments need the SEVENSHIFTS_ACCESS_TOKEN Worker secret');

  const upstream = await fetch(target, { headers: { Authorization: `Bearer ${env.SEVENSHIFTS_ACCESS_TOKEN}` } });
  if (!upstream.ok) throw new HttpError(upstream.status === 404 ? 404 : 502, `7shifts returned ${upstream.status} for this file`);
  const type = (upstream.headers.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase();
  const inline = SAFE_INLINE.test(type);
  const name = String(file.name || 'attachment').replace(/["\\\r\n]/g, '_');
  return new Response(upstream.body, {
    headers: {
      'Content-Type': inline ? type : 'application/octet-stream',
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${name}"`,
      'Cache-Control': 'private, max-age=3600',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    },
  });
}

// ---------------------------------------------------------------------------
// Labor/Kitchen tab: the weekly boards from the Fishshops-Labor report.
// ---------------------------------------------------------------------------
// That report leaves these Toast jobs out of every labor figure (Register is a
// POS role; GM and Chef are salaried). "Salaried" is this dashboard's own
// fixed-cost row, which the report doesn't have either.
export const KITCHEN_EXCLUDED_JOBS = ['register', 'general manager', 'chef', 'salaried'];
// Role buckets for "Labor hours by role" when a job isn't grouped in Admin.
const DEFAULT_ROLE_BUCKETS = { kitchen: 'Kitchen', staff: 'Staff', 'shift capt': 'Shift Capt/Lead', 'shift lead': 'Shift Capt/Lead' };

const dayShift = (s, n) => {
  const d = new Date(`${s}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/**
 * Weekly sales, transactions and labor by location, the latest full week's
 * hours by role, and average orders by weekday and hour. Needs Labor access;
 * sales figures and the orders heatmap also need Sales access.
 */
export async function kitchen(env, url, user) {
  requireSection(user, 'labor');
  const q = readQuery(url, user);
  const { start, end } = q.current;
  const excluded = `LOWER(TRIM(l.job_title)) NOT IN (${KITCHEN_EXCLUDED_JOBS.map((j) => `'${j}'`).join(', ')})`;

  // Latest complete Monday-Sunday week inside the range, for hours by role.
  const endDow = (new Date(`${end}T12:00:00Z`).getUTCDay() + 6) % 7; // Monday = 0
  const roleEnd = endDow === 6 ? end : dayShift(end, -endDow - 1);
  const roleStart = dayShift(roleEnd, -6);
  const roleWeek = roleStart >= start ? { start: roleStart, end: roleEnd } : null;

  const inList = q.locations.map(() => '?').join(',');
  const stmt = (sql, s = start, e = end) => env.DB.prepare(sql.replaceAll('{LOCATIONS}', inList)).bind(s, e, ...q.locations);
  const stmts = [
    stmt(`SELECT business_date, location_id, SUM(regular_hours + overtime_hours) AS hours, SUM(regular_cost + overtime_cost) AS cost
            FROM labor_daily l WHERE ${RANGE} AND ${excluded} GROUP BY business_date, location_id`),
    stmt(`SELECT business_date, location_id, net_sales, orders FROM daily_sales WHERE ${RANGE}`),
    stmt(`SELECT location_id, CAST(strftime('%w', business_date) AS INTEGER) AS weekday, hour,
                 SUM(orders) AS orders, COUNT(*) AS days
            FROM hourly_sales WHERE ${RANGE} AND orders > 0 GROUP BY location_id, weekday, hour`),
    stmt(`SELECT location_id, CAST(strftime('%w', business_date) AS INTEGER) AS weekday, COUNT(DISTINCT business_date) AS days
            FROM hourly_sales WHERE ${RANGE} AND orders > 0 GROUP BY location_id, weekday`),
  ];
  if (roleWeek) {
    stmts.push(stmt(
      `SELECT l.location_id, l.job_title, g.group_name, SUM(l.regular_hours + l.overtime_hours) AS hours
         FROM labor_daily l LEFT JOIN category_groups g ON g.dimension = 'labor_job' AND g.source_label = l.job_title
        WHERE l.business_date BETWEEN ? AND ? AND l.location_id IN ({LOCATIONS}) AND ${excluded}
        GROUP BY l.location_id, l.job_title, g.group_name`,
      roleWeek.start,
      roleWeek.end,
    ));
  }
  // Ticket times may run past the weekly window (?tend=) so a kitchen that
  // just started bumping on the KDS shows up before its first full week.
  const tendParam = url.searchParams.get('tend');
  const tend = tendParam && DATE_RE.test(tendParam) && tendParam > end && tendParam <= dayShift(end, 13) ? tendParam : end;
  stmts.push(stmt(`SELECT location_id, business_date, hour, channel, minutes FROM ticket_times WHERE ${RANGE}`, start, tend));
  const res = (await env.DB.batch(stmts)).map((r) => r.results);
  const [labor, sales, hourly, openDays] = res;
  const roleRows = roleWeek ? res[4] : [];
  const ticketRows = res.at(-1);

  const roles = new Map();
  for (const r of roleRows) {
    const role = r.group_name || DEFAULT_ROLE_BUCKETS[String(r.job_title).trim().toLowerCase()] || r.job_title;
    const k = `${r.location_id}|${role}`;
    roles.set(k, { location_id: r.location_id, role, hours: (roles.get(k)?.hours || 0) + r.hours });
  }

  // Average orders per weekday and hour: the hour's orders over the weekday's
  // open days, kept only for hours open on at least 40% (and 2) of those days.
  let heatmap = null;
  if (user.sections.sales) {
    const occ = new Map(openDays.map((r) => [`${r.location_id}|${r.weekday}`, r.days]));
    heatmap = [];
    for (const r of hourly) {
      const days = occ.get(`${r.location_id}|${r.weekday}`) || 0;
      if (!days || r.days < Math.max(2, days * 0.4)) continue;
      heatmap.push({ location_id: r.location_id, weekday: r.weekday, hour: r.hour, avg: Math.round((r.orders / days) * 10) / 10 });
    }
  }

  return {
    query: q,
    excludedJobs: KITCHEN_EXCLUDED_JOBS,
    tickets: ticketBoards(ticketRows, roleWeek, tend),
    labor,
    sales: user.sections.sales ? sales : null,
    roleWeek,
    roles: [...roles.values()],
    heatmap,
  };
}

const TICKET_CHANNELS = ['Dine-in', 'Online', 'Takeout'];
const quantile = (sorted, p) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
const median = (sorted) => {
  const n = sorted.length;
  return n % 2 ? sorted[(n - 1) / 2] : (sorted[n / 2 - 1] + sorted[n / 2]) / 2;
};
const r1 = (v) => Math.round(v * 10) / 10;
const mondayOf = (date) => {
  const dow = (new Date(`${date}T12:00:00Z`).getUTCDay() + 6) % 7;
  return dayShift(date, -dow);
};

/**
 * Kitchen ticket-time boards (as in the labor report): the latest full week's
 * stats by order type, weekly medians by order type, and median minutes by
 * weekday and hour (cells with 3+ tickets). Null when no kitchen bumps on the KDS.
 */
export function ticketBoards(rows, week, through = week?.end) {
  if (!rows?.length) return null;
  // Per location: when it started showing KDS times, and which period its
  // summary covers: the latest full week, or for a kitchen with no ticket
  // that week (new to the KDS), the days since the start of its latest week.
  const firstDate = new Map();
  const lastDate = new Map();
  for (const r of rows) {
    if (!firstDate.has(r.location_id) || r.business_date < firstDate.get(r.location_id)) firstDate.set(r.location_id, r.business_date);
    if (!lastDate.has(r.location_id) || r.business_date > lastDate.get(r.location_id)) lastDate.set(r.location_id, r.business_date);
  }
  const periodOf = new Map();
  for (const [loc, last] of lastDate) {
    const inWeek = week && rows.some((r) => r.location_id === loc && r.business_date >= week.start && r.business_date <= week.end);
    if (inWeek) periodOf.set(loc, { start: week.start, end: week.end, partial: false });
    else if (week && last > week.end) periodOf.set(loc, { start: mondayOf(last), end: through, partial: true });
  }
  const group = (keyOf) => {
    const m = new Map();
    for (const r of rows) {
      const k = keyOf(r);
      if (k === null) continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k).push(r.minutes);
    }
    for (const v of m.values()) v.sort((a, b) => a - b);
    return m;
  };
  const summary = [];
  {
    const inPeriod = (r) => {
      const p = periodOf.get(r.location_id);
      return p && r.business_date >= p.start && r.business_date <= p.end;
    };
    for (const [k, v] of group((r) => (inPeriod(r) ? `${r.location_id}|${r.channel}` : null))) {
      const [location_id, channel] = k.split('|');
      const p = periodOf.get(location_id);
      summary.push({ location_id, channel, period_start: p.start, period_end: p.end, partial: p.partial, n: v.length, median: r1(median(v)), mean: r1(v.reduce((a, b) => a + b, 0) / v.length), p90: r1(quantile(v, 0.9)) });
    }
  }
  const trend = [];
  for (const [k, v] of group((r) => `${r.location_id}|${r.channel}|${mondayOf(r.business_date)}`)) {
    const [location_id, channel, week_start] = k.split('|');
    trend.push({ location_id, channel, week_start, median: r1(median(v)), n: v.length });
  }
  const heat = [];
  for (const [k, v] of group((r) => (r.hour === null ? null : `${r.location_id}|${(new Date(`${r.business_date}T12:00:00Z`).getUTCDay() + 6) % 7}|${r.hour}`))) {
    if (v.length < 3) continue;
    const [location_id, wd, hour] = k.split('|');
    heat.push({ location_id, weekday: Number(wd), hour: Number(hour), median: r1(median(v)), n: v.length, over: Math.round((100 * v.filter((x) => x > 20).length) / v.length) });
  }
  const locations = [...firstDate.keys()].map((id) => ({ location_id: id, first_date: firstDate.get(id), last_date: lastDate.get(id) }));
  return { channels: TICKET_CHANNELS, week, through, locations, summary, trend, heat };
}
