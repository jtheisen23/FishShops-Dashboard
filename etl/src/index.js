#!/usr/bin/env node
// Toast -> D1 sync.
//
//   node etl/src/index.js                       # yesterday + today (default)
//   node etl/src/index.js --days 7              # last 7 business dates
//   node etl/src/index.js --start 2025-01-01 --end 2025-12-31   # backfill
//   node etl/src/index.js --locations PL,PB --out .tmp/sync.sql  # write SQL instead of D1
//   node etl/src/index.js --backfill --from 2025-01-01 --max-rows 60000  # nightly history load
//   node etl/src/index.js --start 2026-02-01 --end 2026-10-10 --revenue-centers-only
//                                   # rewrite only revenue center sales (after a mapping fix)
//   node etl/src/index.js --backfill --half-hours-only --max-rows 8000
//                                   # nightly: re-pull hourly sales with their half-hours,
//                                   # back through the 14 months the forecast uses
//
// Environment: TOAST_CLIENT_ID, TOAST_CLIENT_SECRET, [TOAST_API_HOST],
//   CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN, D1_DATABASE_ID,
//   [LOCATIONS_JSON], [OVERTIME_MULTIPLIER]

import { parseArgs } from 'node:util';
import { addDays, eachDate, parseDate, todayIn, toToastDate } from './dates.js';
import { loadLocations } from './config.js';
import { ToastClient } from './toast.js';
import { aggregateLabor, aggregateOrders } from './transform.js';
import { dayStatements, hourlyStatements, mixStatements, upsertLocationsSql } from './sql.js';
import { D1Sink, FileSink } from './sink.js';

const { values: args } = parseArgs({
  options: {
    start: { type: 'string' },
    end: { type: 'string' },
    days: { type: 'string' },
    locations: { type: 'string' },
    out: { type: 'string' },
    'skip-labor': { type: 'boolean', default: false },
    'revenue-centers-only': { type: 'boolean', default: false },
    'half-hours-only': { type: 'boolean', default: false },
    backfill: { type: 'boolean', default: false },
    from: { type: 'string' },
    'max-rows': { type: 'string', default: '60000' },
    config: { type: 'string', default: 'config/locations.json' },
  },
});

const log = (...a) => console.error(new Date().toISOString(), ...a);

// The forecast's hour-by-hour card looks back to the same weeks a year earlier
// and the 8 weeks before them: half-hours are re-pulled that far by default.
const HALF_HOUR_HISTORY_DAYS = 430;

async function main() {
  // Backfill progress comes from sync_log, which a revenue-centers-only run doesn't update.
  if (args.backfill && args['revenue-centers-only']) throw new Error('--revenue-centers-only needs --start/--days, not --backfill');
  if (args['half-hours-only'] && args['revenue-centers-only']) throw new Error('--half-hours-only and --revenue-centers-only rewrite different tables: pick one');
  let locations = loadLocations(args.config);
  if (args.locations) {
    const want = new Set(args.locations.split(',').map((s) => s.trim().toUpperCase()));
    locations = locations.filter((l) => want.has(l.id.toUpperCase()));
    if (!locations.length) throw new Error(`No configured locations match --locations ${args.locations}`);
  }

  const toast = new ToastClient({
    clientId: process.env.TOAST_CLIENT_ID,
    clientSecret: process.env.TOAST_CLIENT_SECRET,
    host: process.env.TOAST_API_HOST || undefined,
    log,
  });
  const sink = args.out
    ? new FileSink(args.out)
    : new D1Sink({
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
        databaseId: process.env.D1_DATABASE_ID,
        apiToken: process.env.CLOUDFLARE_API_TOKEN,
        log,
      });
  const overtimeMultiplier = Number(process.env.OVERTIME_MULTIPLIER || 1.5);

  // Keep the locations table in step with config.
  await sink.write(upsertLocationsSql(locations));

  const syncDay = async (loc, date, lookups) => {
    const tz = loc.timezone || 'America/Los_Angeles';
    const toastDate = toToastDate(date);
    const orders = await toast.ordersForBusinessDate(loc.toastGuid, toastDate);
    const sales = aggregateOrders(orders, { timezone: tz, lookups });
    if (args['revenue-centers-only']) {
      await sink.write(mixStatements(loc.id, date, sales, 'revenue_center'));
      log(`  ${loc.id} ${date}: ${orders.length} orders, revenue centers rewritten`);
      return;
    }
    if (args['half-hours-only']) {
      await sink.write(hourlyStatements(loc.id, date, sales));
      log(`  ${loc.id} ${date}: ${orders.length} orders, hourly sales rewritten with half-hours`);
      return;
    }
    let entries = [];
    let labor = null;
    if (!args['skip-labor']) {
      entries = await toast.timeEntriesForBusinessDate(loc.toastGuid, toastDate);
      labor = aggregateLabor(entries, {
        lookups,
        overtimeMultiplier,
        salariedLaborPerDay: loc.salariedLaborPerDay,
      });
    }
    await sink.write(dayStatements(loc.id, date, sales, labor, { orders: orders.length, timeEntries: entries.length }));
    log(`  ${loc.id} ${date}: ${orders.length} orders, net $${sales.daily.net_sales.toFixed(2)}, ${entries.length} time entries`);
  };

  let failures = 0;
  if (args.backfill) {
    failures = await backfill({ locations, toast, sink, syncDay });
  } else {
    for (const loc of locations) {
      const tz = loc.timezone || 'America/Los_Angeles';
      const { start, end } = dateRange(tz);
      log(`${loc.id} (${loc.name}): syncing ${start} .. ${end}`);
      const lookups = await toast.lookups(loc.toastGuid);
      for (const date of eachDate(start, end)) {
        try {
          await syncDay(loc, date, lookups);
        } catch (err) {
          failures++;
          log(`  ${loc.id} ${date}: FAILED - ${err.message}`);
        }
      }
    }
  }
  await sink.close();
  if (sink.rowsWritten !== undefined) log(`D1 rows written: ${sink.rowsWritten}`);
  if (failures) {
    log(`Finished with ${failures} failed location-day(s)`);
    process.exitCode = 1;
  } else {
    log('Sync complete');
  }
}

/**
 * Loads history backwards from each location's earliest synced day toward
 * --from, round-robin across locations so they fill in evenly, and stops once
 * --max-rows D1 rows have been written (the free plan allows 100k/day and the
 * regular syncs need most of that). Safe to run every night: when every
 * location has reached --from it does nothing.
 *
 * With --half-hours-only it re-pulls hourly sales with their half-hours
 * instead: progress is the earliest day whose hours have them, and it goes
 * back --from (default: the 14 months the forecast uses) or to the location's
 * first day of sales, whichever is later.
 */
async function backfill({ locations, toast, sink, syncDay }) {
  if (!(sink instanceof D1Sink)) throw new Error('--backfill needs the D1 database (it reads its progress there)');
  const halfHours = args['half-hours-only'];
  const today = todayIn('America/Los_Angeles');
  const from = args.from || (halfHours ? addDays(today, -HALF_HOUR_HISTORY_DAYS) : '2025-01-01');
  parseDate(from);
  const maxRows = Number(args['max-rows']);
  if (!(maxRows > 0)) throw new Error('--max-rows must be a positive number');

  const rows = halfHours
    ? await sink.query(`SELECT location_id, MIN(CASE WHEN net_sales_h1 IS NOT NULL THEN business_date END) AS earliest,
                               MIN(business_date) AS first_sales FROM hourly_sales GROUP BY location_id`)
    : await sink.query('SELECT location_id, MIN(business_date) AS earliest FROM sync_log GROUP BY location_id');
  const earliest = new Map(rows.map((r) => [r.location_id, r.earliest]));
  // Half-hours stop at the location's first day of sales (Oceanside opened in 2026).
  const stopAt = new Map(rows.map((r) => [r.location_id, halfHours && r.first_sales > from ? r.first_sales : from]));
  const what = halfHours ? 'half-hours' : 'synced';
  const queue = [];
  for (const loc of locations) {
    const first = earliest.get(loc.id);
    const stop = stopAt.get(loc.id) ?? from;
    // A location with nothing yet starts from yesterday.
    const next = first ? addDays(first, -1) : addDays(todayIn(loc.timezone || 'America/Los_Angeles'), -1);
    if (next >= stop) queue.push({ loc, next, stop, lookups: null, done: 0 });
    log(`${loc.id}: earliest ${what} ${first ?? 'none'}; ${next >= stop ? `backfilling from ${next} toward ${stop}` : 'history complete'}`);
  }
  if (!queue.length) {
    log(`Backfill complete: every location has ${what} data back to ${from} (or its first day of sales)`);
    return 0;
  }

  let failures = 0;
  while (queue.length && sink.rowsWritten < maxRows) {
    for (const item of [...queue]) {
      if (sink.rowsWritten >= maxRows) break;
      item.lookups ??= await toast.lookups(item.loc.toastGuid);
      try {
        await syncDay(item.loc, item.next, item.lookups);
        item.done++;
        item.next = addDays(item.next, -1);
      } catch (err) {
        // Stop this location for tonight so a bad day is retried tomorrow
        // instead of being skipped over (progress is read from the database).
        failures++;
        log(`  ${item.loc.id} ${item.next}: FAILED - ${err.message}; stopping this location until the next run`);
        queue.splice(queue.indexOf(item), 1);
        continue;
      }
      if (item.next < item.stop) queue.splice(queue.indexOf(item), 1);
    }
  }
  for (const loc of locations) {
    const done = queue.find((q) => q.loc.id === loc.id);
    if (done) log(`${loc.id}: next run resumes at ${done.next}`);
  }
  log(queue.length ? `Stopped at the ${maxRows}-row budget; the next run continues` : `Backfill reached ${from}`);
  return failures;
}

function dateRange(tz) {
  if (args.start) {
    const start = args.start;
    const end = args.end || todayIn(tz);
    parseDate(start);
    parseDate(end);
    if (end < start) throw new Error('--end is before --start');
    return { start, end };
  }
  const days = Math.max(1, Number(args.days || 2));
  const end = todayIn(tz);
  return { start: addDays(end, -(days - 1)), end };
}

main().catch((err) => {
  log(err.stack || err.message);
  process.exit(1);
});
