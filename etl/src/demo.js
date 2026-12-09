#!/usr/bin/env node
// Generates realistic-looking DEMO data so the dashboard can be explored
// before Toast credentials are connected. Never run this against production.
//
//   node etl/src/demo.js --out .tmp/demo.sql [--start 2024-07-01] [--end 2026-09-24]
//   npx wrangler d1 execute fishshops --local --file .tmp/demo.sql

import { parseArgs } from 'node:util';
import { addDays, eachDate, parseDate, todayIn } from './dates.js';
import { dayStatements, lit, upsertLocationsSql } from './sql.js';
import { FileSink } from './sink.js';

const { values: args } = parseArgs({
  options: {
    out: { type: 'string', default: '.tmp/demo.sql' },
    start: { type: 'string' },
    end: { type: 'string' },
  },
});

const LOCATIONS = [
  { id: 'PL', name: 'Point Loma (demo)', base: 9500, tz: 'America/Los_Angeles' },
  { id: 'PB', name: 'Pacific Beach (demo)', base: 11500, tz: 'America/Los_Angeles' },
  { id: 'EN', name: 'Encinitas (demo)', base: 7200, tz: 'America/Los_Angeles' },
];

const ITEMS = [
  ['Fish Taco', 'Food', 5.5],
  ['Shrimp Taco', 'Food', 6],
  ['Grilled Fish Plate', 'Food', 19],
  ['Fish & Chips', 'Food', 17.5],
  ['Poke Bowl', 'Food', 18],
  ['Clam Chowder', 'Food', 8.5],
  ['Seafood Salad', 'Food', 16],
  ['Lobster Roll', 'Food', 26],
  ['Kids Fish Sticks', 'Food', 9],
  ['Fries', 'Food', 5],
  ['Draft Beer', 'Alcohol', 8],
  ['Margarita', 'Alcohol', 12],
  ['House Wine', 'Alcohol', 11],
  ['Michelada', 'Alcohol', 10],
  ['Fountain Soda', 'Beverage', 3.5],
  ['Agua Fresca', 'Beverage', 4.5],
];
const ITEM_WEIGHTS = [16, 10, 7, 8, 6, 5, 3, 3, 3, 9, 9, 5, 3, 2, 8, 4];

const DISCOUNTS = [
  ['Happy Hour', 0.012],
  ['Employee Meal', 0.006],
  ['Manager Comp', 0.005],
  ['Military 10%', 0.004],
  ['Loyalty Reward', 0.003],
];
const MANAGERS = ['Alex R.', 'Jordan M.', 'Sam T.', 'Casey L.'];

const JOBS = [
  // title, share of hours, wage
  ['Line Cook', 0.32, 21],
  ['Prep Cook', 0.14, 19.5],
  ['Cashier', 0.22, 18],
  ['Server', 0.12, 17],
  ['Bartender', 0.1, 18],
  ['Dishwasher', 0.1, 18],
];

// Deterministic PRNG so the demo looks the same every run.
let seed = 42;
const rand = () => {
  seed = (seed * 1664525 + 1013904223) % 4294967296;
  return seed / 4294967296;
};
const jitter = (spread) => 1 + (rand() * 2 - 1) * spread;
const round2 = (v) => Math.round(v * 100) / 100;

const DOW = [0.95, 0.78, 0.82, 0.88, 0.98, 1.28, 1.31]; // Sun..Sat
const HOURS = { 11: 0.07, 12: 0.12, 13: 0.11, 14: 0.07, 15: 0.06, 16: 0.08, 17: 0.13, 18: 0.14, 19: 0.11, 20: 0.07, 21: 0.04 };
// Share of each hour in its first half (:00-:29): rushes build into lunch and
// dinner and tail off at close.
const FIRST_HALF = { 11: 0.38, 12: 0.52, 13: 0.55, 14: 0.53, 15: 0.48, 16: 0.42, 17: 0.46, 18: 0.52, 19: 0.54, 20: 0.56, 21: 0.66 };

function seasonal(date) {
  const d = parseDate(date);
  const dayOfYear = (d - Date.UTC(d.getUTCFullYear(), 0, 1)) / 86400000;
  return 1 + 0.18 * Math.sin(((dayOfYear - 100) / 365) * 2 * Math.PI);
}

function growth(date) {
  const years = (parseDate(date) - parseDate('2024-07-01')) / (365 * 86400000);
  return 1 + 0.06 * years;
}

function day(loc, date) {
  const dow = parseDate(date).getUTCDay();
  const gross = loc.base * DOW[dow] * seasonal(date) * growth(date) * jitter(0.12);
  const avgCheck = 31 * jitter(0.06);
  const orders = Math.round(gross / avgCheck);
  const guests = Math.round(orders * 1.9 * jitter(0.05));

  const discounts = DISCOUNTS.map(([name, rate]) => {
    const amount = round2(gross * rate * jitter(0.6));
    const uses = Math.max(1, Math.round(amount / (name === 'Happy Hour' ? 3 : 12)));
    return { discount_name: name, approver: name === 'Manager Comp' ? MANAGERS[Math.floor(rand() * MANAGERS.length)] : '', uses, amount };
  }).filter((d) => d.amount > 0);
  const discTotal = discounts.reduce((a, d) => a + d.amount, 0);
  const net = gross - discTotal;

  const totalWeight = ITEM_WEIGHTS.reduce((a, b) => a + b, 0);
  const items = ITEMS.map(([name, cat, price], i) => {
    const g = (gross * ITEM_WEIGHTS[i]) / totalWeight * jitter(0.15);
    return {
      item_name: name,
      sales_category: cat,
      quantity: Math.max(1, Math.round(g / price)),
      gross_sales: round2(g),
      net_sales: round2(g * (net / gross)),
    };
  });
  const mixFrom = (dimension, parts) =>
    parts.map(([label, share]) => ({
      dimension,
      label,
      orders: Math.round(orders * share),
      quantity: 0,
      gross_sales: round2(gross * share),
      discounts: round2(discTotal * share),
      net_sales: round2(net * share),
    }));
  const catShare = {};
  for (const it of items) catShare[it.sales_category] = (catShare[it.sales_category] || 0) + it.gross_sales / gross;
  const mix = [
    ...mixFrom('dining_option', [['Dine In', 0.58], ['Take Out', 0.24], ['Online Ordering', 0.11], ['DoorDash', 0.07]]),
    ...mixFrom('revenue_center', [['Dining Room', 0.62], ['Bar', 0.2], ['Patio', 0.18]]),
    ...mixFrom('sales_category', Object.entries(catShare)),
  ];

  const hourly = Object.entries(HOURS).map(([h, share]) => {
    const r = { hour: Number(h), orders: Math.round(orders * share), guests: Math.round(guests * share), net_sales: round2(net * share * jitter(0.1)) };
    const half = Math.min(0.9, FIRST_HALF[h] * jitter(0.08));
    return { ...r, orders_h1: Math.round(r.orders * half), net_sales_h1: round2(r.net_sales * half) };
  });

  const laborCostTarget = net * 0.27 * jitter(0.08);
  const avgWage = JOBS.reduce((a, [, share, wage]) => a + share * wage, 0);
  const hours = laborCostTarget / avgWage;
  const labor = JOBS.map(([title, share, wage]) => {
    const h = hours * share * jitter(0.1);
    const ot = rand() < 0.15 ? round2(h * 0.05) : 0;
    return {
      job_title: title,
      employees: Math.max(1, Math.round(h / 7)),
      shifts: Math.max(1, Math.round(h / 6.5)),
      regular_hours: round2(h - ot),
      overtime_hours: ot,
      regular_cost: round2((h - ot) * wage),
      overtime_cost: round2(ot * wage * 1.5),
    };
  });
  labor.push({ job_title: 'Salaried', employees: 0, shifts: 0, regular_hours: 0, overtime_hours: 0, regular_cost: 420, overtime_cost: 0 });

  // Kitchen ticket times (KDS bumps): busier hours run slower.
  const tickets = [];
  const channels = [['Dine-in', 0.6], ['Takeout', 0.25], ['Online', 0.15]];
  for (const hr of hourly) {
    const n = Math.round(hr.orders * 0.6);
    for (let i = 0; i < n; i++) {
      const r = rand();
      const channel = r < channels[0][1] ? 'Dine-in' : r < channels[0][1] + channels[1][1] ? 'Takeout' : 'Online';
      tickets.push({ order_guid: `${hr.hour}-${i}`, hour: hr.hour, channel, minutes: round2(7 + hr.orders * 0.12 + rand() * 9 + (channel === 'Dine-in' ? 2 : 0)) });
    }
  }

  const voids = round2(gross * 0.004 * jitter(0.8));
  return {
    sales: {
      daily: {
        orders,
        checks: orders,
        guests,
        gross_sales: round2(gross),
        discounts: round2(discTotal),
        net_sales: round2(net),
        voids,
        void_count: Math.round(voids / 12),
        service_charges: 0,
        tax: round2(net * 0.0775),
        tips: round2(net * 0.12),
      },
      hourly,
      mix,
      items,
      discounts,
      tickets,
    },
    labor,
  };
}

async function main() {
  const end = args.end || addDays(todayIn('America/Los_Angeles'), -1);
  const start = args.start || '2024-07-01';
  const sink = new FileSink(args.out);
  await sink.write(upsertLocationsSql(LOCATIONS.map((l) => ({ ...l, toastGuid: null, timezone: l.tz }))));
  for (const date of eachDate(start, end)) {
    for (const loc of LOCATIONS) {
      const { sales, labor } = day(loc, date);
      await sink.write(dayStatements(loc.id, date, sales, labor, { orders: sales.daily.orders, syncedAt: `${end}T12:00:00Z` }));
    }
  }
  // A demo manager who can only see Pacific Beach sales + labor, to try out permissions.
  await sink.write([
    `INSERT INTO users (email,name,role,all_locations,can_sales,can_discounts,can_labor,can_items) VALUES (${lit('pb.manager@example.com')},${lit('PB Manager (demo)')},'viewer',0,1,1,1,1) ON CONFLICT(email) DO NOTHING;`,
    `INSERT INTO user_locations (email,location_id) VALUES ('pb.manager@example.com','PB') ON CONFLICT DO NOTHING;`,
  ]);
  console.error(`Wrote demo data ${start} .. ${end} to ${args.out}`);
}

main();
