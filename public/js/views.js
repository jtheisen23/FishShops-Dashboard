// Dashboard tabs. Each view receives a context:
//   { q: {current, compare, locations, grain}, user, api(path, params), loc(id) -> {id,name,colorIndex} }
// and returns a DOM node.

import { barChart, disposeChart, lineChart } from './charts.js';
import { logFileHref, shareMenu } from './logshare.js';
import {
  addDays, bucketLabel, bucketize, bucketsFor, change, dataTable, daysBetween, deltaNode, div, eachDate, fmt, fmtDate, fmtDateLong, fmtRange,
  clockLabel, fmtStamp, fmtWeekday, h, ICON_DOWN, ICON_UP, lateHour, localToday, parseStamp, remainingShare, restOfSlot, sumBy, svgIcon, syncCut, toDate,
  totals, WEEKDAYS,
} from './util.js';

// ---------------------------------------------------------------------------
// Building blocks
// ---------------------------------------------------------------------------
function card(title, sub, tools, ...body) {
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' },
      h('div', {}, h('h2', {}, title), sub ? h('div', { class: 'sub' }, sub) : null),
      tools ? h('div', { class: 'card-tools' }, tools) : null),
    ...body);
}

function seg(options, value, onChange) {
  const wrap = h('div', { class: 'seg', role: 'group' });
  const buttons = options.map(([v, label]) =>
    h('button', { type: 'button', 'aria-pressed': String(v === value), onclick: () => {
      buttons.forEach((b) => b.setAttribute('aria-pressed', String(b === btnFor(v))));
      onChange(v);
    } }, label));
  const btnFor = (v) => buttons[options.findIndex(([o]) => o === v)];
  wrap.append(...buttons);
  return wrap;
}

function csvButton(getTable) {
  return h('button', { class: 'btn', type: 'button', onclick: () => getTable().exportCsv() }, 'Export CSV');
}

/**
 * KPI tile. `better`: 'up' (default), 'down' (e.g. labor %), or 'none'. `mode`: 'pct' change or 'pts' for rates.
 * `spark`: { cur: number[], cmp?: number[] } adds a small trend line (current solid, comparison dashed).
 * `metric`: makes the tile a button that picks that metric for the tab's trend chart (see kpiGroups).
 */
function kpi(label, value, prev, { format, better = 'up', mode = 'pct', hasCompare, spark, metric }) {
  let delta = null;
  if (hasCompare) {
    const d = mode === 'pts' ? (value !== null && prev !== null ? value - prev : null) : change(value, prev);
    if (d === null || !Number.isFinite(d)) {
      delta = h('span', { class: 'delta' }, h('span', { class: 'muted' }, 'no comparison data'));
    } else {
      const flat = Math.abs(d) < 0.0005;
      const good = better === 'none' || flat ? null : better === 'up' ? d > 0 : d < 0;
      const cls = good === null ? 'flat' : good ? 'good' : 'bad';
      delta = h('span', { class: 'delta' },
        h('span', { class: `chg ${cls}` }, flat ? null : svgIcon(d > 0 ? ICON_UP : ICON_DOWN), mode === 'pts' ? fmt.pts(d) : fmt.signedPct(d)),
        h('span', {}, `vs ${format(prev)}`));
    }
  }
  const parts = [
    h('span', { class: 'label' }, label),
    h('span', { class: 'value' }, format(value)),
    delta,
    spark ? sparkline(spark, format) : null,
  ];
  return metric
    ? h('button', { type: 'button', class: 'kpi selectable', dataset: { metric }, 'aria-pressed': 'false', title: `Chart ${label.toLowerCase()} below` }, parts)
    : h('div', { class: 'kpi' }, parts);
}

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(tag, attrs, ...children) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined) el.setAttribute(k, v);
  el.append(...children.filter(Boolean));
  return el;
}

/** A small trend line for a KPI tile; both lines share one scale. Null values leave gaps. */
function sparkline({ cur, cmp }, format) {
  const ok = (v) => v !== null && v !== undefined && Number.isFinite(v);
  const points = cur.filter(ok);
  if (points.length < 2) return null;
  const all = [...points, ...(cmp || []).filter(ok)];
  const min = Math.min(...all);
  const max = Math.max(...all);
  const n = cur.length;
  const x = (i) => ((i / (n - 1)) * 100).toFixed(2);
  const y = (v) => (max === min ? 16 : 3 + (1 - (v - min) / (max - min)) * 26).toFixed(2);
  const path = (data) => {
    let d = '';
    let pen = false;
    data.slice(0, n).forEach((v, i) => {
      if (!ok(v)) { pen = false; return; }
      d += `${pen ? 'L' : 'M'}${x(i)},${y(v)}`;
      pen = true;
    });
    return d;
  };
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const desc = `Trend over the period: low ${format(lo)}, high ${format(hi)}`;
  return svgEl('svg', { class: 'spark', viewBox: '0 0 100 32', preserveAspectRatio: 'none', role: 'img', 'aria-label': desc },
    svgEl('title', {}, desc),
    cmp ? svgEl('path', { class: 'spark-cmp', d: path(cmp) }) : null,
    svgEl('path', { class: 'spark-cur', d: path(cur) }));
}

// KPI panels lay their tiles out in as many columns as fit (all in one row,
// else two rows, else two per row), so tiles never end up too narrow.
const kpiCellSets = new Set();
const kpiObserver = new ResizeObserver((entries) => {
  for (const e of entries) {
    const el = e.target;
    const n = el.children.length;
    const w = e.contentRect.width;
    const cols = [n, Math.ceil(n / 2), 2].find((c) => c >= 1 && w / c >= 160) || 1;
    if (el.dataset.cols !== String(cols)) {
      el.dataset.cols = cols;
      el.style.setProperty('--cols', cols);
    }
  }
});

/**
 * KPI tiles in labelled panels: groups = [{ label?, tiles: [kpi()...] }].
 * `onSelect(metric)` runs when a selectable tile (one with a `metric`) is clicked.
 */
function kpiGroups(groups, { onSelect } = {}) {
  for (const el of kpiCellSets) if (!el.isConnected) { kpiObserver.unobserve(el); kpiCellSets.delete(el); }
  const wrap = h('div', {
    class: 'kpi-groups',
    onclick: onSelect ? (e) => { const b = e.target.closest('.kpi[data-metric]'); if (b) onSelect(b.dataset.metric); } : null,
  });
  for (const g of groups) {
    const tiles = g.tiles.filter(Boolean);
    if (!tiles.length) continue;
    const cells = h('div', { class: 'kpi-cells', dataset: { cols: tiles.length }, style: { '--cols': tiles.length } }, tiles);
    kpiObserver.observe(cells);
    kpiCellSets.add(cells);
    wrap.append(h('section', { class: 'kpi-group', style: { '--n': tiles.length }, 'aria-label': g.label || null },
      g.label ? h('h2', { class: 'kpi-group-label' }, g.label) : null,
      cells));
  }
  return wrap;
}

/** Marks the tile for `metric` as the one shown in the trend chart. */
function markKpi(root, metric) {
  for (const b of root.querySelectorAll('.kpi[data-metric]')) b.setAttribute('aria-pressed', String(b.dataset.metric === metric));
}

/** After a tile is clicked, bring its chart into view if it's mostly off screen. */
function reveal(el) {
  if (el.getBoundingClientRect().top < window.innerHeight * 0.55) return;
  const smooth = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  el.scrollIntoView({ behavior: smooth ? 'smooth' : 'auto', block: 'start' });
}

function locCell(ctx, id) {
  const l = ctx.loc(id);
  return h('span', {}, h('span', { class: 'swatch', style: { background: `var(--s${(l.colorIndex % 8) + 1})` } }), l.name);
}

function chartBox(tall) {
  return h('div', { class: tall ? 'chart tall' : 'chart' });
}

/** Mount a chart after the node is in the document (ECharts needs a sized element). */
function later(fn) {
  requestAnimationFrame(() => requestAnimationFrame(fn));
}

const SALES_FIELDS = ['orders', 'guests', 'gross_sales', 'discounts', 'net_sales', 'voids', 'void_count', 'checks', 'tips'];
const LABOR_FIELDS = ['hours', 'overtime_hours', 'cost'];

/** Joins daily sales and labor rows on (date, location). */
function mergeDaily(sales, labor) {
  const map = new Map();
  const key = (r) => `${r.business_date}|${r.location_id}`;
  for (const r of sales || []) map.set(key(r), { ...r });
  for (const r of labor || []) {
    const k = key(r);
    if (!map.has(k)) map.set(k, { business_date: r.business_date, location_id: r.location_id });
    Object.assign(map.get(k), { hours: r.hours, cost: r.cost, overtime_hours: r.overtime_hours });
  }
  return [...map.values()];
}

const METRICS = {
  net_sales: { label: 'Net sales', calc: (t) => t.net_sales, fmt: fmt.money, axis: fmt.moneyShort },
  orders: { label: 'Orders', calc: (t) => t.orders, fmt: fmt.int },
  avg_check: { label: 'Avg check', calc: (t) => div(t.net_sales, t.orders), fmt: fmt.money2, rate: true },
  guests: { label: 'Guests', calc: (t) => t.guests, fmt: fmt.int },
  discounts: { label: 'Discounts & comps', calc: (t) => t.discounts, fmt: fmt.money, axis: fmt.moneyShort, needs: 'discounts' },
  discount_pct: { label: 'Discount %', calc: (t) => div(t.discounts, t.gross_sales), fmt: fmt.pct, rate: true, needs: 'discounts' },
  labor_cost: { label: 'Labor $', calc: (t) => t.cost, fmt: fmt.money, axis: fmt.moneyShort, needs: 'labor' },
  labor_pct: { label: 'Labor %', calc: (t) => div(t.cost, t.net_sales), fmt: fmt.pct, rate: true, needs: 'labor' },
  splh: { label: 'Sales / labor hr', calc: (t) => div(t.net_sales, t.hours), fmt: fmt.money2, rate: true, needs: 'labor' },
};
// Labor-tab trend metrics that aren't on the other tabs.
const LABOR_ONLY = {
  hours: { label: 'Hours', calc: (t) => t.hours, fmt: fmt.int },
  overtime: { label: 'OT hours', calc: (t) => t.overtime_hours, fmt: fmt.dec1 },
  per_guest: { label: 'Labor $ / guest', calc: (t) => div(t.cost, t.guests), fmt: fmt.money2, rate: true },
};

/** Current and comparison values of a metric per time bucket, for a KPI sparkline. */
function sparkOf(ctx, rowsCur, rowsCmp, m) {
  const t = trendSeries(ctx, rowsCur, rowsCmp, m, false);
  return { cur: t.series[0].data, cmp: t.series[1]?.data };
}
const availableMetrics = (user) => Object.entries(METRICS).filter(([, m]) => !m.needs || user.sections[m.needs]);

/**
 * Current-vs-compare series for a metric over time buckets. Comparison
 * buckets are aligned by position (1st week vs 1st week, etc.).
 */
function trendSeries(ctx, rowsCur, rowsCmp, m, byLocation) {
  const { grain, current, compare } = ctx.q;
  const fields = [...SALES_FIELDS, ...LABOR_FIELDS];
  const keys = bucketsFor(current, grain);
  const categories = keys.map((k) => bucketLabel(k, grain));

  if (byLocation) {
    const b = bucketize(rowsCur, grain, 'location_id', fields);
    return {
      categories,
      series: ctx.q.locations.map((id) => ({
        name: ctx.loc(id).name,
        colorIndex: ctx.loc(id).colorIndex,
        data: keys.map((k) => {
          const t = b.get(k)?.get(id);
          return t ? m.calc(t) : null;
        }),
      })),
    };
  }
  const b = bucketize(rowsCur, grain, null, fields);
  const series = [{
    name: 'Current',
    colorIndex: 0,
    data: keys.map((k) => { const t = b.get(k)?.get('_all'); return t ? m.calc(t) : null; }),
  }];
  if (compare && rowsCmp) {
    const ckeys = bucketsFor(compare, grain);
    const cb = bucketize(rowsCmp, grain, null, fields);
    series.push({
      name: 'Comparison',
      color: 'compare',
      dashed: true,
      labels: keys.map((_, i) => (ckeys[i] ? bucketLabel(ckeys[i], grain) : '')),
      data: keys.map((_, i) => { const t = ckeys[i] && cb.get(ckeys[i])?.get('_all'); return t ? m.calc(t) : null; }),
    });
  }
  return { categories, series };
}

function subtitle(ctx) {
  return ctx.q.compare ? `${fmtRange(ctx.q.current)} vs ${fmtRange(ctx.q.compare)}` : fmtRange(ctx.q.current);
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------
const overviewState = { metric: 'net_sales', split: 'total' };

export async function overview(ctx) {
  const data = await ctx.api('/api/overview');
  const hasCmp = !!ctx.q.compare;
  const { user } = ctx;
  const T = totals(data.totals.current, SALES_FIELDS);
  const C = hasCmp ? totals(data.totals.compare, SALES_FIELDS) : null;
  const L = data.labor ? totals(data.labor.current, LABOR_FIELDS) : null;
  const LC = data.labor && hasCmp ? totals(data.labor.compare, LABOR_FIELDS) : null;
  const o = { hasCompare: hasCmp };

  const rowsCur = mergeDaily(data.daily.current, data.laborDaily?.current);
  const rowsCmp = hasCmp ? mergeDaily(data.daily.compare, data.laborDaily?.compare) : null;
  const spark = (k) => sparkOf(ctx, rowsCur, rowsCmp, METRICS[k]);
  const t = (k, label, value, prev, opts) => kpi(label, value, prev, { ...o, ...opts, metric: k, spark: spark(k) });

  const groups = [{
    label: 'Sales',
    tiles: [
      t('net_sales', 'Net sales', T.net_sales, C?.net_sales, { format: fmt.money }),
      t('orders', 'Orders', T.orders, C?.orders, { format: fmt.int }),
      t('avg_check', 'Avg check', div(T.net_sales, T.orders), C && div(C.net_sales, C.orders), { format: fmt.money2 }),
      t('guests', 'Guests', T.guests, C?.guests, { format: fmt.int }),
    ],
  }];
  if (user.sections.discounts) {
    groups.push({
      label: 'Discounts',
      tiles: [
        t('discounts', 'Discounts & comps', T.discounts, C?.discounts, { format: fmt.money, better: 'down' }),
        t('discount_pct', 'Discount % of gross', div(T.discounts, T.gross_sales), C && div(C.discounts, C.gross_sales), { format: fmt.pct, better: 'down', mode: 'pts' }),
      ],
    });
  }
  if (L) {
    groups.push({
      label: 'Labor',
      tiles: [
        t('labor_cost', 'Labor cost', L.cost, LC?.cost, { format: fmt.money, better: 'down' }),
        t('labor_pct', 'Labor % of net sales', div(L.cost, T.net_sales), LC && div(LC.cost, C.net_sales), { format: fmt.pct, better: 'down', mode: 'pts' }),
        t('splh', 'Sales per labor hour', div(T.net_sales, L.hours), LC && div(C.net_sales, LC.hours), { format: fmt.money2 }),
      ],
    });
  }

  // Trend chart. Clicking a KPI tile charts that metric.
  const chartEl = chartBox(true);
  const draw = () => {
    chartEl.replaceChildren();
    window.echarts.getInstanceByDom(chartEl)?.dispose();
    const m = METRICS[overviewState.metric];
    const { categories, series } = trendSeries(ctx, rowsCur, rowsCmp, m, overviewState.split === 'location');
    lineChart(chartEl, { categories, series, format: m.fmt, axisFormat: m.axis || m.fmt, area: overviewState.split === 'total' && !m.rate, zeroBased: !m.rate });
  };
  if (!METRICS[overviewState.metric] || (METRICS[overviewState.metric].needs && !user.sections[METRICS[overviewState.metric].needs])) {
    overviewState.metric = 'net_sales';
  }
  const pick = (k) => {
    overviewState.metric = k;
    metricSelect.value = k;
    markKpi(tiles, k);
    draw();
  };
  const metricSelect = h('select', { 'aria-label': 'Metric', onchange: (e) => pick(e.target.value) },
    availableMetrics(user).map(([k, m]) => h('option', { value: k, selected: k === overviewState.metric }, m.label)));
  const splitSeg = seg([['total', 'Total vs comparison'], ['location', 'By location']], overviewState.split, (v) => { overviewState.split = v; draw(); });
  const tiles = kpiGroups(groups, { onSelect: (k) => { pick(k); reveal(trendCard); } });
  markKpi(tiles, overviewState.metric);
  const trendCard = card('Trend', `${subtitle(ctx)} · by ${ctx.q.grain}`, [metricSelect, splitSeg], chartEl);

  // Location table
  const table = locationTable(ctx, data, { compact: true });

  const node = h('div', {},
    tiles,
    trendCard,
    card('Locations', subtitle(ctx), csvButton(() => table), table.el),
  );
  later(draw);
  return node;
}

/** Per-location scorecard used by Overview and Locations. */
function locationTable(ctx, data, { compact = false } = {}) {
  const { user } = ctx;
  const hasCmp = !!ctx.q.compare;
  const cur = new Map((data.totals.current || []).map((r) => [r.location_id, r]));
  const cmp = new Map((data.totals.compare || []).map((r) => [r.location_id, r]));
  const lab = new Map((data.labor?.current || []).map((r) => [r.location_id, r]));
  const labC = new Map((data.labor?.compare || []).map((r) => [r.location_id, r]));

  const build = (id, c, p, l, lp) => ({
    id,
    name: id ? ctx.loc(id).name : 'All selected',
    net: c?.net_sales ?? 0,
    netCmp: p?.net_sales ?? null,
    days: c?.days ?? null,
    orders: c?.orders ?? 0,
    guests: c?.guests ?? 0,
    avgCheck: div(c?.net_sales, c?.orders),
    avgCheckCmp: p ? div(p.net_sales, p.orders) : null,
    perGuest: div(c?.net_sales, c?.guests),
    discPct: div(c?.discounts, c?.gross_sales),
    discPctCmp: p ? div(p.discounts, p.gross_sales) : null,
    voids: c?.voids ?? null,
    laborCost: l?.cost ?? null,
    laborPct: div(l?.cost, c?.net_sales),
    laborPctCmp: lp && p ? div(lp.cost, p.net_sales) : null,
    splh: div(c?.net_sales, l?.hours),
    otHours: l?.overtime_hours ?? null,
  });
  const rows = ctx.q.locations.map((id) => build(id, cur.get(id), cmp.get(id), lab.get(id), labC.get(id)));
  const sum = (m, f) => [...m.values()].reduce((a, r) => a + (Number(r[f]) || 0), 0);
  const agg = (m, fields) => (m.size ? Object.fromEntries(fields.map((f) => [f, sum(m, f)])) : null);
  const total = build(null, agg(cur, SALES_FIELDS), hasCmp ? agg(cmp, SALES_FIELDS) : null, agg(lab, LABOR_FIELDS), hasCmp ? agg(labC, LABOR_FIELDS) : null);
  total.days = null;
  const totalNet = total.net || 0;

  const cols = [
    { key: 'name', label: 'Location', text: true, render: (r) => (r.id ? locCell(ctx, r.id) : r.name) },
    { key: 'net', label: 'Net sales', fmt: fmt.money },
  ];
  if (hasCmp) {
    cols.push({ key: 'netCmp', label: 'Comparison', fmt: fmt.money });
    cols.push({ key: 'netChg', label: 'Change', value: (r) => change(r.net, r.netCmp), render: (r) => deltaNode(change(r.net, r.netCmp)) });
  }
  cols.push({ key: 'share', label: 'Share', value: (r) => div(r.net, totalNet), fmt: fmt.pct });
  if (!compact) cols.push({ key: 'perDay', label: 'Net / day', value: (r) => div(r.net, r.days), fmt: fmt.money });
  cols.push({ key: 'orders', label: 'Orders', fmt: fmt.int });
  cols.push({ key: 'avgCheck', label: 'Avg check', fmt: fmt.money2 });
  if (hasCmp && !compact) cols.push({ key: 'avgCheckChg', label: 'Avg check chg', value: (r) => change(r.avgCheck, r.avgCheckCmp), render: (r) => deltaNode(change(r.avgCheck, r.avgCheckCmp)) });
  if (!compact) {
    cols.push({ key: 'guests', label: 'Guests', fmt: fmt.int });
    cols.push({ key: 'perGuest', label: 'Per guest', fmt: fmt.money2 });
  }
  if (user.sections.discounts) {
    cols.push({ key: 'discPct', label: 'Discount %', fmt: fmt.pct });
    if (!compact) cols.push({ key: 'voids', label: 'Voids', fmt: fmt.money });
  }
  if (user.sections.labor) {
    if (!compact) cols.push({ key: 'laborCost', label: 'Labor $', fmt: fmt.money });
    cols.push({ key: 'laborPct', label: 'Labor %', fmt: fmt.pct });
    if (hasCmp) cols.push({ key: 'laborPctChg', label: 'Labor % chg', value: (r) => (r.laborPct !== null && r.laborPctCmp !== null ? r.laborPct - r.laborPctCmp : null), render: (r) => deltaNode(r.laborPct !== null && r.laborPctCmp !== null ? r.laborPct - r.laborPctCmp : null, { invert: true, formatter: fmt.pts }) });
    cols.push({ key: 'splh', label: 'SPLH', fmt: fmt.money2 });
    if (!compact) cols.push({ key: 'otHours', label: 'OT hrs', fmt: fmt.dec1 });
  }
  return dataTable({ columns: cols, rows, total: rows.length > 1 ? total : null, sortKey: 'net', filename: 'locations' });
}

// ---------------------------------------------------------------------------
// Compare locations
// ---------------------------------------------------------------------------
const locationsState = { metric: 'net_sales', daypart: 'avg' };

export async function locations(ctx) {
  const [data, weekday, hourly] = await Promise.all([
    ctx.api('/api/overview'),
    ctx.api('/api/mix', { dimension: 'weekday' }),
    ctx.api('/api/mix', { dimension: 'hour' }),
  ]);
  const { user } = ctx;
  const hasCmp = !!ctx.q.compare;
  const ids = ctx.q.locations;

  // Metric by location: current vs comparison
  const perLoc = (tot, lab) => {
    const s = new Map((tot || []).map((r) => [r.location_id, r]));
    const l = new Map((lab || []).map((r) => [r.location_id, r]));
    return (id) => ({ ...(s.get(id) || {}), ...(l.get(id) ? { hours: l.get(id).hours, cost: l.get(id).cost } : {}) });
  };
  const cur = perLoc(data.totals.current, data.labor?.current);
  const cmp = hasCmp ? perLoc(data.totals.compare, data.labor?.compare) : null;

  const barEl = chartBox();
  const drawBars = () => {
    window.echarts.getInstanceByDom(barEl)?.dispose();
    const m = METRICS[locationsState.metric];
    const val = (t) => (t && Object.keys(t).length ? m.calc(t) : null);
    const series = [{ name: 'Current', colorIndex: 0, data: ids.map((id) => val(cur(id))) }];
    if (cmp) series.push({ name: 'Comparison', color: 'compare', data: ids.map((id) => val(cmp(id))) });
    barChart(barEl, { categories: ids.map((id) => ctx.loc(id).name), series, horizontal: true, format: m.fmt, axisFormat: m.axis || m.fmt });
  };
  const metricSelect = h('select', { 'aria-label': 'Metric', onchange: (e) => { locationsState.metric = e.target.value; drawBars(); } },
    availableMetrics(user).map(([k, m]) => h('option', { value: k, selected: k === locationsState.metric }, m.label)));

  // Average net sales by weekday, one bar series per location
  const wdEl = chartBox();
  const wd = new Map((weekday.current || []).map((r) => [`${r.location_id}|${r.label}`, r]));
  const order = [1, 2, 3, 4, 5, 6, 0];
  const wdSeries = ids.map((id) => ({
    name: ctx.loc(id).name,
    colorIndex: ctx.loc(id).colorIndex,
    data: order.map((d) => { const r = wd.get(`${id}|${d}`); return r ? div(r.net_sales, r.days) : null; }),
  }));

  // Average net sales by hour of day
  const hrEl = chartBox();
  const days = Math.max(1, (Date.parse(ctx.q.current.end) - Date.parse(ctx.q.current.start)) / 86400000 + 1);
  const hr = new Map((hourly.current || []).map((r) => [`${r.location_id}|${r.label}`, r]));
  const hoursPresent = [...new Set((hourly.current || []).map((r) => r.label))].sort((a, b) => a - b);
  const hourLabel = (x) => `${x % 12 || 12}${x < 12 ? 'a' : 'p'}`;
  const hrSeries = ids.map((id) => ({
    name: ctx.loc(id).name,
    colorIndex: ctx.loc(id).colorIndex,
    data: hoursPresent.map((x) => { const r = hr.get(`${id}|${x}`); return r ? r.net_sales / days : 0; }),
  }));

  const table = locationTable(ctx, data);
  const node = h('div', {},
    card('Scorecard', subtitle(ctx), csvButton(() => table), table.el),
    h('div', { class: 'grid two' },
      card('Location vs location', subtitle(ctx), metricSelect, barEl),
      card('Average day by weekday', `Net sales per ${ctx.q.current.start === ctx.q.current.end ? 'day' : 'weekday'} · ${fmtRange(ctx.q.current)}`, null, wdEl)),
    card('Average net sales by hour', `Per day, by hour the order was opened · ${fmtRange(ctx.q.current)}`, null, hrEl),
  );
  later(() => {
    drawBars();
    barChart(wdEl, { categories: order.map((d) => WEEKDAYS[d]), series: wdSeries, format: fmt.money, axisFormat: fmt.moneyShort });
    lineChart(hrEl, { categories: hoursPresent.map(hourLabel), series: hrSeries, format: fmt.money, axisFormat: fmt.moneyShort });
  });
  return node;
}

// ---------------------------------------------------------------------------
// Sales mix
// ---------------------------------------------------------------------------
const mixState = { dimension: 'sales_category' };

export async function mix(ctx) {
  const holder = h('div');
  const load = async () => {
    const data = await ctx.api('/api/mix', { dimension: mixState.dimension });
    holder.replaceChildren(renderMix(ctx, data));
  };
  const dimSeg = seg([['sales_category', 'Sales category'], ['dining_option', 'Dining option'], ['revenue_center', 'Revenue center']],
    mixState.dimension, async (v) => { mixState.dimension = v; holder.style.opacity = 0.55; await load(); holder.style.opacity = 1; });
  await load();
  return h('div', {}, h('div', { class: 'card-tools', style: { marginBottom: '12px' } }, dimSeg), holder);
}

function renderMix(ctx, data) {
  const hasCmp = !!ctx.q.compare;
  const ids = ctx.q.locations;
  const fields = ['net_sales', 'orders', 'quantity'];
  const cur = sumBy(data.current, 'label', fields);
  const cmp = hasCmp ? sumBy(data.compare, 'label', fields) : new Map();
  const curTotal = totals(data.current, fields).net_sales;
  const cmpTotal = hasCmp ? totals(data.compare, fields).net_sales : null;
  // Rows arrive per (location, group, Toast name). Charts use group totals;
  // the table expands a group into the Toast names inside it.
  const byLoc = sumBy(data.current, (r) => `${r.location_id}|${r.label}`, fields);
  const locTotals = sumBy(data.current, 'location_id', ['net_sales']);
  const srcKey = (r) => `${r.label}|${r.source_label ?? r.label}`;
  const curSrc = sumBy(data.current, srcKey, fields);
  const cmpSrc = hasCmp ? sumBy(data.compare, srcKey, fields) : new Map();
  const locSrc = sumBy(data.current, (r) => `${r.location_id}|${srcKey(r)}`, fields);
  const sourcesOf = new Map();
  for (const r of [...(data.current || []), ...(data.compare || [])]) {
    if (!sourcesOf.has(r.label)) sourcesOf.set(r.label, new Set());
    sourcesOf.get(r.label).add(r.source_label ?? r.label);
  }

  const labels = [...new Set([...cur.keys(), ...cmp.keys()])].sort((a, b) => (cur.get(b)?.net_sales || 0) - (cur.get(a)?.net_sales || 0));
  const makeRow = (label, c, p, locOf) => ({
    label,
    net: c?.net_sales ?? 0,
    share: div(c?.net_sales ?? 0, curTotal),
    netCmp: hasCmp ? p?.net_sales ?? 0 : null,
    shareCmp: hasCmp ? div(p?.net_sales ?? 0, cmpTotal) : null,
    orders: c?.orders ?? 0,
    ...Object.fromEntries(ids.map((id) => [`loc_${id}`, div(locOf(id)?.net_sales ?? 0, locTotals.get(id)?.net_sales)])),
  });
  const rows = labels.map((label) => {
    const row = makeRow(label, cur.get(label), cmp.get(label), (id) => byLoc.get(`${id}|${label}`));
    const sources = [...(sourcesOf.get(label) || [])];
    // Only groups (several Toast names, or a renamed one) get detail rows.
    if (sources.length > 1 || (sources.length === 1 && sources[0] !== label)) {
      row.children = sources.map((src) => {
        const k = `${label}|${src}`;
        return makeRow(src, curSrc.get(k), cmpSrc.get(k), (id) => locSrc.get(`${id}|${k}`));
      });
    }
    return row;
  });
  const dimLabel = { sales_category: 'Sales category', dining_option: 'Dining option', revenue_center: 'Revenue center' }[data.dimension];
  const cols = [
    { key: 'label', label: dimLabel, text: true },
    { key: 'net', label: 'Net sales', fmt: fmt.money },
    { key: 'share', label: 'Share', fmt: fmt.pct },
  ];
  if (hasCmp) {
    cols.push({ key: 'netCmp', label: 'Comparison', fmt: fmt.money });
    cols.push({ key: 'chg', label: 'Change', value: (r) => change(r.net, r.netCmp), render: (r) => deltaNode(change(r.net, r.netCmp)) });
    cols.push({ key: 'shareChg', label: 'Share chg', value: (r) => (r.shareCmp === null ? null : r.share - r.shareCmp), render: (r) => deltaNode(r.shareCmp === null ? null : r.share - r.shareCmp, { formatter: fmt.pts }) });
  }
  if (data.dimension !== 'sales_category') cols.push({ key: 'orders', label: 'Orders', fmt: fmt.int });
  if (ids.length > 1) for (const id of ids) cols.push({ key: `loc_${id}`, label: `${ctx.loc(id).name} share`, fmt: fmt.pct });
  const table = dataTable({ columns: cols, rows, sortKey: 'net', filename: `mix-${data.dimension}` });

  // Share of each location's sales, stacked to 100%
  const stackEl = chartBox();
  const top = labels.slice(0, 7);
  const rest = labels.slice(7);
  const stackSeries = top.map((label, i) => ({
    name: label,
    colorIndex: i,
    data: ids.map((id) => div(byLoc.get(`${id}|${label}`)?.net_sales ?? 0, locTotals.get(id)?.net_sales)),
  }));
  if (rest.length) {
    stackSeries.push({
      name: 'Other',
      color: 'compare',
      data: ids.map((id) => div(rest.reduce((a, l) => a + (byLoc.get(`${id}|${l}`)?.net_sales ?? 0), 0), locTotals.get(id)?.net_sales)),
    });
  }
  const barEl = chartBox();
  const barSeries = [{ name: 'Current', colorIndex: 0, data: labels.slice(0, 12).map((l) => cur.get(l)?.net_sales ?? 0) }];
  if (hasCmp) barSeries.push({ name: 'Comparison', color: 'compare', data: labels.slice(0, 12).map((l) => cmp.get(l)?.net_sales ?? 0) });

  const node = h('div', {},
    h('div', { class: 'grid two' },
      card(`Net sales by ${dimLabel.toLowerCase()}`, subtitle(ctx), null, barEl),
      card('Mix by location', `Share of each location's net sales · ${fmtRange(ctx.q.current)}`, null, stackEl)),
    card(dimLabel, `${subtitle(ctx)}${table.expander ? ' · click a group to see the Toast names in it' : ''}`, [table.expander, csvButton(() => table)], table.el),
  );
  later(() => {
    barChart(barEl, { categories: labels.slice(0, 12), series: barSeries, horizontal: true, format: fmt.money, axisFormat: fmt.moneyShort });
    barChart(stackEl, { categories: ids.map((id) => ctx.loc(id).name), series: stackSeries, horizontal: true, stack: true, max: 1, format: fmt.pct, axisFormat: (v) => `${Math.round(v * 100)}%` });
  });
  return node;
}

// ---------------------------------------------------------------------------
// Discounts
// ---------------------------------------------------------------------------
const approverState = { view: 'discount' };

export async function discounts(ctx) {
  const data = await ctx.api('/api/discounts');
  const hasCmp = !!ctx.q.compare;
  const ids = ctx.q.locations;
  const f = ['gross_sales', 'discounts', 'net_sales'];
  const T = totals(data.daily.current, f);
  const C = hasCmp ? totals(data.daily.compare, f) : null;
  const U = totals(data.byName.current, ['uses', 'amount']);
  const UC = hasCmp ? totals(data.byName.compare, ['uses', 'amount']) : null;
  const o = { hasCompare: hasCmp };

  const dSpark = (m) => sparkOf(ctx, data.daily.current, data.daily.compare, m);
  const tiles = kpiGroups([{
    tiles: [
      kpi('Discounts & comps', T.discounts, C?.discounts, { ...o, format: fmt.money, better: 'down', spark: dSpark(METRICS.discounts) }),
      kpi('% of gross sales', div(T.discounts, T.gross_sales), C && div(C.discounts, C.gross_sales), { ...o, format: fmt.pct, better: 'down', mode: 'pts', spark: dSpark(METRICS.discount_pct) }),
      kpi('Times applied', U.uses, UC?.uses, { ...o, format: fmt.int, better: 'none' }),
      kpi('Avg discount', div(U.amount, U.uses), UC && div(UC.amount, UC.uses), { ...o, format: fmt.money2, better: 'none' }),
    ],
  }]);

  // By discount name. Rows arrive per (group, Toast name); the table shows one
  // row per group that expands into its Toast names, and charts use groups only.
  const nf = ['uses', 'amount'];
  const srcKey = (r) => `${r.discount_name}|${r.source_name ?? r.discount_name}`;
  const byGroup = sumBy(data.byName.current, 'discount_name', nf);
  const cmpByName = sumBy(data.byName.compare, 'discount_name', nf);
  const locByName = sumBy(data.byLocation.current, (r) => `${r.location_id}|${r.discount_name}`, nf);
  const bySrc = sumBy(data.byName.current, srcKey, nf);
  const cmpBySrc = sumBy(data.byName.compare, srcKey, nf);
  const locBySrc = sumBy(data.byLocation.current, (r) => `${r.location_id}|${srcKey(r)}`, nf);
  const sourcesOf = new Map();
  for (const r of [...(data.byName.current || []), ...(data.byName.compare || [])]) {
    if (!sourcesOf.has(r.discount_name)) sourcesOf.set(r.discount_name, new Set());
    sourcesOf.get(r.discount_name).add(r.source_name ?? r.discount_name);
  }
  // Approvers per Toast discount and per group, biggest amount first.
  const apprBySrc = new Map();
  const apprByGroup = new Map();
  const addAppr = (map, k, r) => {
    if (!map.has(k)) map.set(k, new Map());
    const m = map.get(k);
    const e = m.get(r.approver) || { name: r.approver, uses: 0, amount: 0 };
    e.uses += r.uses;
    e.amount += r.amount;
    m.set(r.approver, e);
  };
  for (const r of data.approvals || []) {
    addAppr(apprBySrc, srcKey(r), r);
    addAppr(apprByGroup, r.discount_name, r);
  }
  const approversOf = (m) => [...(m?.values() || [])].sort((a, b) => b.amount - a.amount);
  const apprText = (list) => list.map((a) => (a.uses > 1 ? `${a.name} (${a.uses})` : a.name)).join(', ');
  const apprCell = (list) => {
    if (!list.length) return h('span', { class: 'muted' }, '—');
    const shown = list.slice(0, 3);
    const more = list.length - shown.length;
    return h('span', { title: apprText(list), style: { whiteSpace: 'normal' } }, apprText(shown), more ? h('span', { class: 'muted' }, ` +${more} more`) : null);
  };
  const discountRow = (name, c, p, locOf, appr = []) => ({
    name,
    approvers: appr,
    uses: c?.uses ?? 0,
    amount: c?.amount ?? 0,
    share: div(c?.amount ?? 0, T.discounts),
    pctGross: div(c?.amount ?? 0, T.gross_sales),
    amountCmp: hasCmp ? p?.amount ?? 0 : null,
    ...Object.fromEntries(ids.map((id) => [`loc_${id}`, locOf(id)?.amount ?? 0])),
  });
  const rows = [...byGroup.keys()]
    .map((name) => {
      const row = discountRow(name, byGroup.get(name), cmpByName.get(name), (id) => locByName.get(`${id}|${name}`), approversOf(apprByGroup.get(name)));
      const sources = [...(sourcesOf.get(name) || [])];
      if (sources.length > 1 || (sources.length === 1 && sources[0] !== name)) {
        row.children = sources.map((src) => {
          const k = `${name}|${src}`;
          return discountRow(src, bySrc.get(k), cmpBySrc.get(k), (id) => locBySrc.get(`${id}|${k}`), approversOf(apprBySrc.get(k)));
        });
      }
      return row;
    })
    .sort((a, b) => b.amount - a.amount);
  const cols = [
    { key: 'name', label: 'Discount', text: true },
    { key: 'approvedBy', label: 'Approved by', text: true, value: (r) => apprText(r.approvers), render: (r) => apprCell(r.approvers) },
    { key: 'uses', label: 'Uses', fmt: fmt.int },
    { key: 'amount', label: 'Amount', fmt: fmt.money },
    { key: 'share', label: 'Share', fmt: fmt.pct },
    { key: 'pctGross', label: '% of gross', fmt: fmt.pct },
  ];
  if (hasCmp) {
    cols.push({ key: 'amountCmp', label: 'Comparison', fmt: fmt.money });
    cols.push({ key: 'chg', label: 'Change', value: (r) => change(r.amount, r.amountCmp), render: (r) => deltaNode(change(r.amount, r.amountCmp), { invert: true }) });
  }
  if (ids.length > 1) for (const id of ids) cols.push({ key: `loc_${id}`, label: ctx.loc(id).name, fmt: fmt.money });
  const nameTable = dataTable({ columns: cols, rows, sortKey: 'amount', filename: 'discounts' });

  // By approver (manager comps): one row per manager, expanding into the
  // discount groups they approved.
  const apprRows = [];
  for (const r of data.byApprover.current || []) {
    let row = apprRows.find((a) => a.label === r.approver);
    if (!row) apprRows.push((row = { label: r.approver, uses: 0, amount: 0, children: [] }));
    row.uses += r.uses;
    row.amount += r.amount;
    row.children.push({ label: r.discount_name, uses: r.uses, amount: r.amount });
  }
  const apprTotal = apprRows.reduce((a, r) => a + r.amount, 0);
  const apprTable = dataTable({
    columns: [
      { key: 'label', label: 'Approved by', text: true },
      { key: 'uses', label: 'Uses', fmt: fmt.int },
      { key: 'amount', label: 'Amount', fmt: fmt.money },
      { key: 'share', label: 'Share of comps', value: (r) => div(r.amount, apprTotal), fmt: fmt.pct },
    ],
    rows: apprRows,
    sortKey: 'amount',
    filename: 'discounts-by-approver',
  });

  // Comps by approver chart: one bar per approver (top 15 by amount), either
  // split by discount type or compared with the comparison period.
  const apprTotals = sumBy(data.byApprover.current, 'approver', ['amount', 'uses']);
  const apprCmp = hasCmp ? sumBy(data.byApprover.compare, 'approver', ['amount']) : null;
  const approvers = [...apprTotals.entries()].sort((a, b) => b[1].amount - a[1].amount).slice(0, 15).map(([name]) => name);
  const apprEl = chartBox();
  apprEl.style.height = `${Math.max(220, approvers.length * 34 + 70)}px`;
  const drawApprovers = () => {
    window.echarts.getInstanceByDom(apprEl)?.dispose();
    if (approverState.view === 'compare' && hasCmp) {
      barChart(apprEl, {
        categories: approvers,
        series: [
          { name: 'Current', colorIndex: 0, data: approvers.map((a) => apprTotals.get(a)?.amount ?? 0) },
          { name: 'Comparison', color: 'compare', data: approvers.map((a) => apprCmp.get(a)?.amount ?? 0) },
        ],
        horizontal: true, format: fmt.money, axisFormat: fmt.moneyShort,
      });
      return;
    }
    // Stack by discount type: the 5 biggest types get their own colour, the rest fold into Other.
    const types = [...sumBy(data.byApprover.current, 'discount_name', ['amount']).entries()]
      .sort((a, b) => b[1].amount - a[1].amount).map(([t]) => t);
    const shown = types.slice(0, 5);
    const cell = new Map((data.byApprover.current || []).map((r) => [`${r.approver}|${r.discount_name}`, r.amount]));
    const series = shown.map((t, i) => ({ name: t, colorIndex: i, data: approvers.map((a) => cell.get(`${a}|${t}`) ?? 0) }));
    if (types.length > shown.length) {
      const rest = types.slice(5);
      series.push({ name: 'Other', color: 'compare', data: approvers.map((a) => rest.reduce((sum, t) => sum + (cell.get(`${a}|${t}`) ?? 0), 0)) });
    }
    barChart(apprEl, { categories: approvers, series, horizontal: true, stack: true, format: fmt.money, axisFormat: fmt.moneyShort });
  };
  const apprTools = [
    hasCmp ? seg([['discount', 'By discount'], ['compare', 'vs comparison']], approverState.view, (v) => { approverState.view = v; drawApprovers(); }) : null,
    apprTable.expander,
    csvButton(() => apprTable),
  ];

  const barEl = chartBox();
  const top = rows.slice(0, 10);
  const barSeries = [{ name: 'Current', colorIndex: 0, data: top.map((r) => r.amount) }];
  if (hasCmp) barSeries.push({ name: 'Comparison', color: 'compare', data: top.map((r) => r.amountCmp) });

  const trendEl = chartBox();
  const trend = trendSeries(ctx, data.daily.current, data.daily.compare, METRICS.discount_pct, false);

  const locEl = chartBox();
  const locT = sumBy(data.daily.current, 'location_id', f);
  const locC = hasCmp ? sumBy(data.daily.compare, 'location_id', f) : null;
  const locSeries = [{ name: 'Current', colorIndex: 0, data: ids.map((id) => div(locT.get(id)?.discounts, locT.get(id)?.gross_sales)) }];
  if (locC) locSeries.push({ name: 'Comparison', color: 'compare', data: ids.map((id) => div(locC.get(id)?.discounts, locC.get(id)?.gross_sales)) });

  const node = h('div', {},
    tiles,
    h('div', { class: 'grid two' },
      card('Top discounts', subtitle(ctx), null, barEl),
      card('Discount % of gross by location', subtitle(ctx), null, locEl)),
    card('Discount % trend', `${subtitle(ctx)} · by ${ctx.q.grain}`, null, trendEl),
    card('All discounts', `${subtitle(ctx)}${nameTable.expander ? ' · click a group to see the Toast discounts in it' : ''}`, [nameTable.expander, csvButton(() => nameTable)],
      rows.length ? nameTable.el : h('div', { class: 'empty' }, 'No discounts in this period')),
    card('Comps by approver', `Discounts that required a manager approval · ${subtitle(ctx)}${approvers.length === 15 && apprTotals.size > 15 ? ' · top 15 shown' : ''}`, apprTools,
      apprRows.length ? [apprEl, apprTable.el] : h('div', { class: 'empty' }, 'No approved comps in this period')),
  );
  later(() => {
    barChart(barEl, { categories: top.map((r) => r.name), series: barSeries, horizontal: true, format: fmt.money, axisFormat: fmt.moneyShort });
    barChart(locEl, { categories: ids.map((id) => ctx.loc(id).name), series: locSeries, horizontal: true, format: fmt.pct, axisFormat: fmt.pct });
    lineChart(trendEl, { ...trend, format: fmt.pct, zeroBased: false });
    if (apprRows.length) drawApprovers();
  });
  return node;
}

// ---------------------------------------------------------------------------
// Labor
// ---------------------------------------------------------------------------
const laborState = { metric: 'labor_pct' };

export async function labor(ctx) {
  const data = await ctx.api('/api/labor');
  const hasCmp = !!ctx.q.compare;
  const ids = ctx.q.locations;
  const hasSales = !!data.sales;
  const lf = ['hours', 'overtime_hours', 'cost'];
  const L = totals(data.daily.current, lf);
  const LC = hasCmp ? totals(data.daily.compare, lf) : null;
  const S = hasSales ? totals(data.sales.current, ['net_sales', 'guests']) : null;
  const SC = hasSales && hasCmp ? totals(data.sales.compare, ['net_sales', 'guests']) : null;
  const o = { hasCompare: hasCmp };

  // Trend by location or total. Clicking a KPI tile charts that metric.
  const rowsCur = mergeDaily(data.sales?.current, data.daily.current);
  const rowsCmp = hasCmp ? mergeDaily(data.sales?.compare, data.daily.compare) : null;
  const trendMetrics = {
    ...(hasSales ? { labor_pct: METRICS.labor_pct } : {}),
    labor_cost: METRICS.labor_cost,
    hours: LABOR_ONLY.hours,
    overtime: LABOR_ONLY.overtime,
    ...(hasSales ? { splh: METRICS.splh, per_guest: LABOR_ONLY.per_guest } : {}),
  };
  if (!trendMetrics[laborState.metric]) laborState.metric = Object.keys(trendMetrics)[0];
  const t = (k, label, value, prev, opts) => kpi(label, value, prev, { ...o, ...opts, metric: k, spark: sparkOf(ctx, rowsCur, rowsCmp, trendMetrics[k]) });

  const tiles = [
    hasSales && t('labor_pct', 'Labor % of net sales', div(L.cost, S.net_sales), SC && div(LC.cost, SC.net_sales), { format: fmt.pct, better: 'down', mode: 'pts' }),
    t('labor_cost', 'Labor cost', L.cost, LC?.cost, { format: fmt.money, better: 'down' }),
    t('hours', 'Hours', L.hours, LC?.hours, { format: fmt.int, better: 'none' }),
    t('overtime', 'Overtime hours', L.overtime_hours, LC?.overtime_hours, { format: fmt.dec1, better: 'down' }),
    hasSales && t('splh', 'Sales per labor hour', div(S.net_sales, L.hours), SC && div(SC.net_sales, LC.hours), { format: fmt.money2 }),
    hasSales && t('per_guest', 'Labor $ per guest', div(L.cost, S.guests), SC && div(LC.cost, SC.guests), { format: fmt.money2, better: 'down' }),
  ];

  const trendEl = chartBox(true);
  const split = { v: 'location' };
  const drawTrend = () => {
    window.echarts.getInstanceByDom(trendEl)?.dispose();
    const m = trendMetrics[laborState.metric];
    const tr = trendSeries(ctx, rowsCur, rowsCmp, m, split.v === 'location');
    lineChart(trendEl, { ...tr, format: m.fmt, axisFormat: m.axis || m.fmt, zeroBased: !m.rate });
  };
  const pick = (k) => {
    laborState.metric = k;
    metricSelect.value = k;
    markKpi(kpiNode, k);
    drawTrend();
  };
  const metricSelect = h('select', { 'aria-label': 'Metric', onchange: (e) => pick(e.target.value) },
    Object.entries(trendMetrics).map(([k, m]) => h('option', { value: k, selected: k === laborState.metric }, m.label)));
  const splitSeg = seg([['location', 'By location'], ['total', 'Total vs comparison']], split.v, (v) => { split.v = v; drawTrend(); });
  const kpiNode = kpiGroups([{ tiles }], { onSelect: (k) => { pick(k); reveal(trendCard); } });
  markKpi(kpiNode, laborState.metric);
  const trendCard = card('Labor trend', `${subtitle(ctx)} · by ${ctx.q.grain}`, [metricSelect, splitSeg], trendEl);

  // Location table
  const lt = sumBy(data.daily.current, 'location_id', lf);
  const ltc = hasCmp ? sumBy(data.daily.compare, 'location_id', lf) : null;
  const st = hasSales ? sumBy(data.sales.current, 'location_id', ['net_sales', 'guests']) : null;
  const stc = hasSales && hasCmp ? sumBy(data.sales.compare, 'location_id', ['net_sales', 'guests']) : null;
  const locRow = (id, l, lc, s, sc) => ({
    id,
    cost: l?.cost ?? 0,
    costCmp: lc?.cost ?? null,
    hours: l?.hours ?? 0,
    ot: l?.overtime_hours ?? 0,
    laborPct: div(l?.cost, s?.net_sales),
    laborPctCmp: lc && sc ? div(lc.cost, sc.net_sales) : null,
    splh: div(s?.net_sales, l?.hours),
    perGuest: div(l?.cost, s?.guests),
  });
  const locRows = ids.map((id) => locRow(id, lt.get(id), ltc?.get(id), st?.get(id), stc?.get(id)));
  const locTotal = { ...locRow(null, L, LC, S, SC), id: null };
  const locCols = [
    { key: 'id', label: 'Location', text: true, value: (r) => (r.id ? ctx.loc(r.id).name : 'All selected'), render: (r) => (r.id ? locCell(ctx, r.id) : 'All selected') },
    { key: 'cost', label: 'Labor $', fmt: fmt.money },
  ];
  if (hasCmp) locCols.push({ key: 'costChg', label: 'Change', value: (r) => change(r.cost, r.costCmp), render: (r) => deltaNode(change(r.cost, r.costCmp), { invert: true }) });
  locCols.push({ key: 'hours', label: 'Hours', fmt: fmt.int }, { key: 'ot', label: 'OT hours', fmt: fmt.dec1 });
  if (hasSales) {
    locCols.push({ key: 'laborPct', label: 'Labor %', fmt: fmt.pct });
    if (hasCmp) locCols.push({ key: 'laborPctChg', label: 'Labor % chg', value: (r) => (r.laborPct !== null && r.laborPctCmp !== null ? r.laborPct - r.laborPctCmp : null), render: (r) => deltaNode(r.laborPct !== null && r.laborPctCmp !== null ? r.laborPct - r.laborPctCmp : null, { invert: true, formatter: fmt.pts }) });
    locCols.push({ key: 'splh', label: 'SPLH', fmt: fmt.money2 }, { key: 'perGuest', label: 'Labor $/guest', fmt: fmt.money2 });
  }
  const locTable = dataTable({ columns: locCols, rows: locRows, total: locRows.length > 1 ? locTotal : null, sortKey: 'cost', filename: 'labor-by-location' });

  // Job table + chart. Rows arrive per (group, Toast job); jobs mapped to a
  // 7shifts role in Admin > Category groups roll up under it and expand.
  const jf = ['regular_hours', 'overtime_hours', 'regular_cost', 'overtime_cost'];
  const byGroup = sumBy(data.byJob.current, 'job_title', jf);
  const cmpByGroup = sumBy(data.byJob.compare, 'job_title', jf);
  const srcKey = (r) => `${r.job_title}|${r.source_name ?? r.job_title}`;
  const bySrc = sumBy(data.byJob.current, srcKey, jf);
  const cmpBySrc = sumBy(data.byJob.compare, srcKey, jf);
  const locByGroup = sumBy(data.byLocationJob.current, (r) => `${r.location_id}|${r.job_title}`, ['cost']);
  const locBySrc = sumBy(data.byLocationJob.current, (r) => `${r.location_id}|${srcKey(r)}`, ['cost']);
  const sourcesOf = new Map();
  for (const r of data.byJob.current || []) {
    if (!sourcesOf.has(r.job_title)) sourcesOf.set(r.job_title, new Set());
    sourcesOf.get(r.job_title).add(r.source_name ?? r.job_title);
  }
  const jobRow = (job, r, c, locOf) => {
    const cost = (r?.regular_cost ?? 0) + (r?.overtime_cost ?? 0);
    const hours = (r?.regular_hours ?? 0) + (r?.overtime_hours ?? 0);
    return {
      job,
      cost,
      costCmp: c ? c.regular_cost + c.overtime_cost : hasCmp ? 0 : null,
      hours,
      ot: r?.overtime_hours ?? 0,
      otCost: r?.overtime_cost ?? 0,
      avgRate: div(cost, hours),
      pctSales: hasSales ? div(cost, S.net_sales) : null,
      ...Object.fromEntries(ids.map((id) => [`loc_${id}`, locOf(id)?.cost ?? 0])),
    };
  };
  const jobRows = [...byGroup.keys()]
    .map((g) => {
      const row = jobRow(g, byGroup.get(g), cmpByGroup.get(g), (id) => locByGroup.get(`${id}|${g}`));
      const sources = [...(sourcesOf.get(g) || [])];
      if (sources.length > 1 || (sources.length === 1 && sources[0] !== g)) {
        row.children = sources
          .map((src) => {
            const k = `${g}|${src}`;
            return jobRow(src, bySrc.get(k), cmpBySrc.get(k), (id) => locBySrc.get(`${id}|${k}`));
          })
          .sort((a, b) => b.cost - a.cost);
      }
      return row;
    })
    .sort((a, b) => b.cost - a.cost);
  const jobCols = [
    { key: 'job', label: 'Job / role', text: true },
    { key: 'cost', label: 'Labor $', fmt: fmt.money },
  ];
  if (hasCmp) jobCols.push({ key: 'chg', label: 'Change', value: (r) => change(r.cost, r.costCmp), render: (r) => deltaNode(change(r.cost, r.costCmp), { invert: true }) });
  jobCols.push(
    { key: 'hours', label: 'Hours', fmt: fmt.int },
    { key: 'ot', label: 'OT hours', fmt: fmt.dec1 },
    { key: 'otCost', label: 'OT $', fmt: fmt.money },
    { key: 'avgRate', label: 'Avg $/hr', fmt: fmt.money2 },
  );
  if (hasSales) jobCols.push({ key: 'pctSales', label: '% of sales', fmt: fmt.pct });
  if (ids.length > 1) for (const id of ids) jobCols.push({ key: `loc_${id}`, label: ctx.loc(id).name, fmt: fmt.money });
  const jobTable = dataTable({ columns: jobCols, rows: jobRows, sortKey: 'cost', filename: 'labor-by-job' });

  const jobEl = chartBox();
  const jobSeries = [{ name: 'Current', colorIndex: 0, data: jobRows.map((r) => r.cost) }];
  if (hasCmp) jobSeries.push({ name: 'Comparison', color: 'compare', data: jobRows.map((r) => r.costCmp) });

  const node = h('div', {},
    hasSales ? null : h('div', { class: 'notice' }, 'Labor % and sales per labor hour are hidden because your account does not include sales access.'),
    kpiNode,
    trendCard,
    card('Labor by location', subtitle(ctx), csvButton(() => locTable), locTable.el),
    card('Labor cost by job', subtitle(ctx), null, jobEl),
    card('Jobs', subtitle(ctx), csvButton(() => jobTable), jobTable.el),
  );
  later(() => {
    drawTrend();
    barChart(jobEl, { categories: jobRows.map((r) => r.job), series: jobSeries, horizontal: true, format: fmt.money, axisFormat: fmt.moneyShort });
  });
  return node;
}

// ---------------------------------------------------------------------------
// Menu items
// ---------------------------------------------------------------------------
const itemsState = { limit: 50 };

export async function items(ctx) {
  const holder = h('div');
  const load = async () => {
    const data = await ctx.api('/api/items', { limit: itemsState.limit });
    holder.replaceChildren(renderItems(ctx, data));
  };
  const limitSeg = seg([[25, 'Top 25'], [50, 'Top 50'], [200, 'Top 200']], itemsState.limit, async (v) => {
    itemsState.limit = v; holder.style.opacity = 0.55; await load(); holder.style.opacity = 1;
  });
  await load();
  return h('div', {}, h('div', { class: 'card-tools', style: { marginBottom: '12px' } }, limitSeg), holder);
}

function renderItems(ctx, data) {
  const hasCmp = !!ctx.q.compare;
  const key = (r) => `${r.item_name}|${r.sales_category}`;
  const cmp = new Map((data.compare || []).map((r) => [key(r), r]));
  const total = totals(data.current, ['net_sales']).net_sales;
  const rows = (data.current || []).map((r, i) => ({
    rank: i + 1,
    item: r.item_name,
    category: r.sales_category,
    qty: r.quantity,
    net: r.net_sales,
    avgPrice: div(r.gross_sales, r.quantity),
    share: div(r.net_sales, total),
    netCmp: hasCmp ? cmp.get(key(r))?.net_sales ?? null : null,
    qtyCmp: hasCmp ? cmp.get(key(r))?.quantity ?? null : null,
  }));
  const cols = [
    { key: 'rank', label: '#', fmt: fmt.int },
    { key: 'item', label: 'Item', text: true },
    { key: 'category', label: 'Category', text: true },
    { key: 'qty', label: 'Qty', fmt: fmt.int },
  ];
  if (hasCmp) cols.push({ key: 'qtyChg', label: 'Qty chg', value: (r) => change(r.qty, r.qtyCmp), render: (r) => deltaNode(change(r.qty, r.qtyCmp)) });
  cols.push({ key: 'net', label: 'Net sales', fmt: fmt.money });
  if (hasCmp) {
    cols.push({ key: 'netCmp', label: 'Comparison', fmt: fmt.money });
    cols.push({ key: 'chg', label: 'Change', value: (r) => change(r.net, r.netCmp), render: (r) => deltaNode(change(r.net, r.netCmp)) });
  }
  cols.push({ key: 'avgPrice', label: 'Avg price', fmt: fmt.money2 }, { key: 'share', label: 'Share of top', fmt: fmt.pct });
  const table = dataTable({ columns: cols, rows, sortKey: 'net', filename: 'items' });

  const barEl = chartBox(true);
  const top = rows.slice(0, 15);
  const series = [{ name: 'Current', colorIndex: 0, data: top.map((r) => r.net) }];
  if (hasCmp) series.push({ name: 'Comparison', color: 'compare', data: top.map((r) => r.netCmp ?? 0) });

  const node = h('div', {},
    card('Top items by net sales', subtitle(ctx), null, barEl),
    card(`Top ${data.limit} items`, `${subtitle(ctx)} · check-level discounts are spread across the items on the check`, csvButton(() => table),
      rows.length ? table.el : h('div', { class: 'empty' }, 'No item sales in this period')),
  );
  later(() => barChart(barEl, { categories: top.map((r) => r.item), series, horizontal: true, format: fmt.money, axisFormat: fmt.moneyShort }));
  return node;
}

// ---------------------------------------------------------------------------
// 7shifts (users with the 7shifts permission): scheduled vs actual labor, upcoming schedule.
// Toast labor needs labor access and sales figures sales access.
// ---------------------------------------------------------------------------
const shiftsState = { metric: 'hours' };

export async function sevenShifts(ctx) {
  const data = await ctx.api('/api/sevenshifts');
  const ids = ctx.q.locations;
  const sf = ['hours', 'cost', 'shifts', 'open_shifts', 'open_hours'];
  const hasActual = !!data.actual;
  const hasSales = !!data.sales;
  const S = totals(data.scheduled, sf);
  const A = hasActual ? totals(data.actual, ['hours', 'cost']) : null;
  const N = hasSales ? totals(data.sales, ['net_sales']) : null;
  const variance = (a, s) => (a !== null && s !== null ? a - s : null);

  if (!data.sync.length) {
    return h('div', { class: 'notice' }, 'No 7shifts schedule has been loaded for these locations yet.');
  }

  // Daily sparklines over the selected dates.
  const days = eachDate(ctx.q.current.start, ctx.q.current.end);
  const sumDay = (rows, field) => {
    const m = new Map();
    for (const r of rows) m.set(r.business_date, (m.get(r.business_date) || 0) + (r[field] || 0));
    return m;
  };
  const daily = (rows, field) => { const m = sumDay(rows || [], field); return { cur: days.map((d) => m.get(d) ?? null) }; };
  const dailyPct = (rows) => {
    const c = sumDay(rows || [], 'cost');
    const n = sumDay(data.sales || [], 'net_sales');
    return { cur: days.map((d) => (c.has(d) ? div(c.get(d), n.get(d)) : null)) };
  };
  const tiles = kpiGroups([
    {
      label: 'Hours',
      tiles: [
        kpi('Scheduled hours', S.hours, null, { format: fmt.int, spark: daily(data.scheduled, 'hours') }),
        hasActual && kpi('Actual hours (Toast)', A.hours, null, { format: fmt.int, spark: daily(data.actual, 'hours') }),
        hasActual && kpi('Hours over schedule', variance(A.hours, S.hours), null, { format: (v) => (v === null ? '—' : `${v > 0 ? '+' : ''}${fmt.int(v)}`) }),
      ],
    },
    {
      label: 'Labor cost',
      tiles: [
        kpi('Scheduled labor $', S.cost, null, { format: fmt.money, spark: daily(data.scheduled, 'cost') }),
        hasActual && kpi('Actual labor $', A.cost, null, { format: fmt.money, spark: daily(data.actual, 'cost') }),
        hasSales && kpi('Scheduled labor %', div(S.cost, N.net_sales), null, { format: fmt.pct, spark: dailyPct(data.scheduled) }),
        hasSales && hasActual && kpi('Actual labor %', div(A.cost, N.net_sales), null, { format: fmt.pct, spark: dailyPct(data.actual) }),
      ],
    },
  ]);

  // Daily scheduled vs actual
  const dailyEl = chartBox(true);
  const drawDaily = () => {
    window.echarts.getInstanceByDom(dailyEl)?.dispose();
    const f = shiftsState.metric;
    const sm = sumDay(data.scheduled, f);
    const am = hasActual ? sumDay(data.actual, f) : null;
    const money = f === 'cost';
    barChart(dailyEl, {
      categories: days.map((d) => `${fmtWeekday(d)} ${fmtDate(d)}`),
      series: [
        { name: 'Scheduled (7shifts)', color: 'compare', data: days.map((d) => sm.get(d) ?? null) },
        ...(am ? [{ name: 'Actual (Toast)', colorIndex: 0, data: days.map((d) => am.get(d) ?? null) }] : []),
      ],
      format: money ? fmt.money : fmt.dec1,
      axisFormat: money ? fmt.moneyShort : fmt.int,
    });
  };
  const metricSeg = seg([['hours', 'Hours'], ['cost', 'Labor $']], shiftsState.metric, (v) => { shiftsState.metric = v; drawDaily(); });

  // By location
  const sl = sumBy(data.scheduled, 'location_id', sf);
  const al = hasActual ? sumBy(data.actual, 'location_id', ['hours', 'cost']) : new Map();
  const nl = hasSales ? sumBy(data.sales, 'location_id', ['net_sales']) : new Map();
  const locRow = (id, s, a, n) => ({
    id,
    sHours: s?.hours ?? 0,
    aHours: a?.hours ?? 0,
    vHours: (a?.hours ?? 0) - (s?.hours ?? 0),
    vPct: div((a?.hours ?? 0) - (s?.hours ?? 0), s?.hours),
    sCost: s?.cost ?? 0,
    aCost: a?.cost ?? 0,
    vCost: (a?.cost ?? 0) - (s?.cost ?? 0),
    sPct: div(s?.cost, n?.net_sales),
    aPct: div(a?.cost, n?.net_sales),
    open: s?.open_shifts ?? 0,
  });
  const signed = (f) => (v) => (v === null || v === undefined ? '—' : `${v > 0 ? '+' : ''}${f(v)}`);
  const overCls = (v) => h('span', { class: v > 0.5 ? 'neg' : v < -0.5 ? 'pos' : '' }, signed(fmt.dec1)(v));
  const locRows = ids.map((id) => locRow(id, sl.get(id), al.get(id), nl.get(id)));
  const locCols = [
    { key: 'id', label: 'Location', text: true, value: (r) => (r.id ? ctx.loc(r.id).name : 'All selected'), render: (r) => (r.id ? locCell(ctx, r.id) : 'All selected') },
    { key: 'sHours', label: 'Sched hrs', fmt: fmt.int },
    hasActual && { key: 'aHours', label: 'Actual hrs', fmt: fmt.int },
    hasActual && { key: 'vHours', label: 'Hrs over', render: (r) => overCls(r.vHours) },
    hasActual && { key: 'vPct', label: '% over', fmt: (v) => (v === null ? '—' : fmt.signedPct(v)) },
    { key: 'sCost', label: 'Sched $', fmt: fmt.money },
    hasActual && { key: 'aCost', label: 'Actual $', fmt: fmt.money },
    hasActual && { key: 'vCost', label: '$ over', fmt: signed(fmt.money) },
    hasSales && { key: 'sPct', label: 'Sched labor %', fmt: fmt.pct },
    hasSales && hasActual && { key: 'aPct', label: 'Actual labor %', fmt: fmt.pct },
    { key: 'open', label: 'Open shifts', fmt: fmt.int },
  ].filter(Boolean);
  const locTable = dataTable({
    columns: locCols,
    rows: locRows,
    total: locRows.length > 1 ? { ...locRow(null, S, A, N), id: null } : null,
    sortKey: hasActual ? 'aHours' : 'sHours',
    filename: 'scheduled-vs-actual-by-location',
  });

  // By role. Toast jobs count toward the 7shifts role they're mapped to in
  // Admin > Category groups > Labor jobs (else matched by name) and expand.
  const key = (n) => String(n || '').trim().toLowerCase();
  const roles = new Map();
  for (const r of data.schedRoles) roles.set(key(r.name), { name: r.name, sHours: r.hours, sCost: r.cost, aHours: null, aCost: null, jobs: [] });
  for (const j of data.actualJobs || []) {
    let e = roles.get(key(j.name));
    if (!e) roles.set(key(j.name), (e = { name: j.name, sHours: null, sCost: null, aHours: null, aCost: null, jobs: [] }));
    e.aHours = (e.aHours ?? 0) + j.hours;
    e.aCost = (e.aCost ?? 0) + j.cost;
    e.jobs.push(j);
  }
  const roleRows = [...roles.values()].map(({ jobs, ...r }) => {
    const row = {
      ...r,
      vHours: r.sHours !== null && r.aHours !== null ? r.aHours - r.sHours : null,
      source: r.sHours === null ? 'Toast only' : r.aHours === null ? '7shifts only' : 'Both',
    };
    if (jobs.length > 1 || (jobs.length === 1 && key(jobs[0].source_name) !== key(r.name))) {
      row.children = jobs
        .map((j) => ({ name: j.source_name, sHours: null, sCost: null, aHours: j.hours, aCost: j.cost, vHours: null, source: 'Toast job' }))
        .sort((a, b) => b.aHours - a.aHours);
    }
    return row;
  });
  const unmapped = hasActual ? roleRows.filter((r) => r.source === 'Toast only').length : 0;
  const roleTable = dataTable({
    columns: [
      { key: 'name', label: 'Role / job', text: true },
      { key: 'sHours', label: 'Sched hrs', fmt: fmt.int },
      hasActual && { key: 'aHours', label: 'Actual hrs', fmt: fmt.int },
      hasActual && { key: 'vHours', label: 'Hrs over', render: (r) => (r.vHours === null ? '—' : overCls(r.vHours)) },
      { key: 'sCost', label: 'Sched $', fmt: fmt.money },
      hasActual && { key: 'aCost', label: 'Actual $', fmt: fmt.money },
      hasActual && { key: 'source', label: 'In', text: true },
    ].filter(Boolean),
    rows: roleRows,
    sortKey: hasActual ? 'aHours' : 'sHours',
    filename: 'scheduled-vs-actual-by-role',
  });

  // Upcoming two weeks
  const upDays = eachDate(data.today, data.upcomingEnd);
  const upMap = new Map(data.upcoming.map((r) => [`${r.business_date}|${r.location_id}`, r]));
  const wk = new Map((data.weekdaySales || []).map((r) => [`${r.location_id}|${r.weekday}`, r.net_sales]));
  const upRows = upDays.map((d) => {
    const wd = toDate(d).getUTCDay();
    const row = { date: d, hours: 0, cost: 0, open: 0, sales: 0, hasSales: false };
    for (const id of ids) {
      const u = upMap.get(`${d}|${id}`);
      row[`h_${id}`] = u?.hours ?? 0;
      row.hours += u?.hours ?? 0;
      row.cost += u?.cost ?? 0;
      row.open += u?.open_shifts ?? 0;
      const f = wk.get(`${id}|${wd}`);
      if (f) { row.sales += f; row.hasSales = true; }
    }
    row.sales = row.hasSales ? row.sales : null;
    row.laborPct = div(row.cost, row.sales);
    return row;
  });
  const upCols = [
    { key: 'date', label: 'Day', text: true, value: (r) => r.date, render: (r) => (/^\d{4}-/.test(r.date) ? `${fmtWeekday(r.date)} ${fmtDate(r.date)}` : r.date) },
  ];
  if (ids.length > 1) for (const id of ids) upCols.push({ key: `h_${id}`, label: `${ctx.loc(id).name} hrs`, fmt: fmt.int });
  upCols.push(
    { key: 'hours', label: 'Sched hrs', fmt: fmt.int },
    { key: 'cost', label: 'Sched $', fmt: fmt.money },
    hasSales && { key: 'sales', label: 'Projected sales', fmt: fmt.money },
    hasSales && { key: 'laborPct', label: 'Projected labor %', fmt: fmt.pct },
    { key: 'open', label: 'Open shifts', fmt: fmt.int },
  );
  upCols.splice(0, upCols.length, ...upCols.filter(Boolean));
  const upTot = totals(upRows, ['hours', 'cost', 'open', 'sales']);
  const upTable = dataTable({
    columns: upCols,
    rows: upRows,
    total: { date: 'Next 14 days', ...upTot, laborPct: div(upTot.cost, upTot.sales), ...Object.fromEntries(ids.map((id) => [`h_${id}`, upRows.reduce((s, r) => s + r[`h_${id}`], 0)])) },
    sortKey: 'date',
    sortDir: 'asc',
    filename: 'upcoming-schedule',
  });
  const upEl = chartBox();

  const synced = data.sync.map((r) => r.synced_at).sort().pop();
  const node = h('div', {},
    h('div', { class: 'notice' },
      `Scheduled = published 7shifts shifts (open shifts counted separately; GMs add hours but no $, in any role).${hasActual ? ' Actual = Toast time entries. Register is left out of both.' : ''} Last 7shifts sync ${new Date(synced).toLocaleString()}.`),
    tiles,
    card(hasActual ? 'Scheduled vs actual by day' : 'Scheduled by day', fmtRange(ctx.q.current), metricSeg, dailyEl),
    card('By location', fmtRange(ctx.q.current), csvButton(() => locTable), locTable.el),
    card('By role', hasActual ? `${fmtRange(ctx.q.current)} · Toast jobs roll up under the 7shifts role they're mapped to` : fmtRange(ctx.q.current), csvButton(() => roleTable), 
      unmapped && ctx.user.isAdmin ? h('div', { class: 'notice' }, `${unmapped} Toast job${unmapped === 1 ? ' isn\'t' : 's aren\'t'} mapped to a 7shifts role yet. Map them in Admin → Category groups → Labor jobs.`) : null,
      roleTable.el),
    await logBookCard(ctx),
    card('Upcoming schedule', hasSales ? 'Next 14 days · projected sales = average of the same weekday over the last 4 weeks' : 'Next 14 days', csvButton(() => upTable), upEl, upTable.el),
  );
  later(() => {
    drawDaily();
    barChart(upEl, {
      categories: upDays.map((d) => `${fmtWeekday(d)} ${fmtDate(d)}`),
      series: ids.map((id) => ({ name: ctx.loc(id).name, colorIndex: ctx.loc(id).colorIndex, data: upRows.map((r) => r[`h_${id}`]) })),
      stack: true,
      format: fmt.dec1,
      axisFormat: fmt.int,
    });
  });
  return node;
}

// ---------------------------------------------------------------------------
// 7shifts log book (each user's assigned locations)
// ---------------------------------------------------------------------------
const logState = { locs: null, category: '', search: '', files: false, shown: 100 };

/** Thumbnails for images, links for other files; both open the file in a new tab. */
function attachmentsRow(p) {
  return h('div', { class: 'log-files' }, p.attachments.map((a) => {
    const href = logFileHref(p, a);
    return h('a', { href, target: '_blank', rel: 'noopener', title: a.name, class: a.image ? 'log-thumb' : 'log-file' },
      a.image ? h('img', { src: href, alt: a.name, loading: 'lazy' }) : `📎 ${a.name}`);
  }));
}

async function logBookCard(ctx) {
  const body = h('div');
  const status = h('span', { class: 'muted small' });
  const params = (locs) => ({ locations: locs.join(',') });
  let data = await ctx.api('/api/logbook', params(logState.locs || []));
  logState.locs ??= data.locations.map((l) => l.id);

  const chipRow = h('div', { class: 'chips' });
  const drawChips = () => chipRow.replaceChildren(...data.locations.map((l) => {
    const on = logState.locs.includes(l.id);
    return h('button', {
      type: 'button',
      class: 'chip',
      'aria-pressed': String(on),
      onclick: async () => {
        logState.locs = on ? logState.locs.filter((x) => x !== l.id) : [...logState.locs, l.id];
        drawChips();
        if (!logState.locs.length) { data = { ...data, posts: [] }; draw(); return; }
        status.textContent = 'Loading…';
        data = await ctx.api('/api/logbook', params(logState.locs));
        status.textContent = '';
        draw();
      },
    }, h('span', { class: 'dot', style: { '--dot': `var(--s${(ctx.loc(l.id).colorIndex % 8) + 1})` } }), l.name);
  }));

  const catSelect = h('select', { 'aria-label': 'Category', onchange: () => { logState.category = catSelect.value; logState.shown = 100; draw(); } });
  const search = h('input', { type: 'text', placeholder: 'Search notes', value: logState.search, 'aria-label': 'Search log book' });
  const filesOnly = h('input', { type: 'checkbox', checked: logState.files, onchange: () => { logState.files = filesOnly.checked; logState.shown = 100; draw(); } });
  const filesLabel = h('label', { class: 'checks small', style: { gap: '6px' } }, filesOnly, 'Has attachments');
  let t;
  search.addEventListener('input', () => { clearTimeout(t); t = setTimeout(() => { logState.search = search.value; logState.shown = 100; draw(); }, 200); });

  const nameOf = new Map(data.locations.map((l) => [l.id, l.name]));
  const tzOf = new Map(data.locations.map((l) => [l.id, l.timezone]));
  const para = (text) => h('div', { class: 'log-msg' }, text);
  // When it was posted, in the location's time zone (hover shows the zone).
  const stamp = (value, loc) => {
    const text = fmtStamp(value, tzOf.get(loc));
    return text
      ? h('time', { class: 'muted small', datetime: parseStamp(value).toISOString(), title: `Posted ${fmtStamp(value, tzOf.get(loc), { withZone: true })}` }, text)
      : null;
  };
  // The 7shifts tab for one day, for links in shared entries.
  const dayLink = (d) => `${location.origin}/#${new URLSearchParams({ tab: 'sevenshifts', preset: 'custom', start: d, end: d, grain: 'day' })}`;
  /** 'Name · time', leaving out whichever is missing. */
  const byline = (...parts) => {
    const xs = parts.filter(Boolean);
    return xs.length ? h('span', { class: 'muted small' }, xs.flatMap((x, i) => (i ? [' · ', x] : [x]))) : null;
  };

  function draw() {
    const cats = [...new Set(data.posts.map((p) => p.category))].sort();
    catSelect.replaceChildren(h('option', { value: '' }, 'All categories'), ...cats.map((c) => h('option', { value: c, selected: c === logState.category }, c)));
    const q = logState.search.trim().toLowerCase();
    const posts = data.posts.filter((p) =>
      (!logState.category || p.category === logState.category) &&
      (!logState.files || p.attachment_count > 0) &&
      (!q || `${p.message} ${p.author} ${p.category} ${p.comments.map((c) => c.message).join(' ')}`.toLowerCase().includes(q)));
    const shown = posts.slice(0, logState.shown);
    const groups = [];
    for (const p of shown) {
      const k = `${p.business_date}|${p.location_id}`;
      if (groups.at(-1)?.k !== k) groups.push({ k, date: p.business_date, loc: p.location_id, posts: [] });
      groups.at(-1).posts.push(p);
    }
    body.replaceChildren(...[
      posts.length ? null : h('div', { class: 'muted', style: { padding: '12px 0' } }, 'No log book entries for these dates and filters.'),
      ...groups.map((g) => h('div', { class: 'log-day' },
        h('div', { class: 'log-day-head' }, h('b', {}, `${fmtWeekday(g.date)} ${fmtDate(g.date)}`), ' · ', nameOf.get(g.loc) || g.loc),
        ...g.posts.map((p) => h('div', { class: 'log-post' },
          h('div', { class: 'log-meta' },
            h('div', { class: 'log-meta-info' },
              h('span', { class: 'pill on' }, p.category),
              byline(p.author, stamp(p.created, p.location_id)),
              p.attachment_count && !p.attachments?.length ? h('span', { class: 'muted small' }, `📎 ${p.attachment_count}`) : null),
            shareMenu(p, { locName: nameOf.get(p.location_id) || p.location_id, tz: tzOf.get(p.location_id), link: dayLink(p.business_date) })),
          para(p.message),
          p.attachments?.length ? attachmentsRow(p) : null,
          ...p.comments.map((c) => {
            const when = stamp(c.created, p.location_id);
            return h('div', { class: 'log-comment' }, h('span', { class: 'muted small' }, c.author || 'Comment', when ? [' · ', when] : null, ': '), c.message);
          }))))),
      posts.length > shown.length
        ? h('button', { class: 'btn', type: 'button', style: { marginTop: '8px' }, onclick: () => { logState.shown += 200; draw(); } }, `Show more (${posts.length - shown.length} left)`)
        : null,
      data.truncated ? h('div', { class: 'muted small', style: { marginTop: '8px' } }, 'Showing the latest 3,000 entries; pick a shorter date range to see older ones.') : null,
    ].filter(Boolean));
  }
  drawChips();
  draw();
  return card('Log book', `${fmtRange(ctx.q.current)} · from 7shifts`, [filesLabel, catSelect, search, status],
    h('div', { style: { margin: '0 0 12px' } }, chipRow), body);
}

// ---------------------------------------------------------------------------
// Labor/Kitchen: the weekly boards from the Fishshops-Labor report. Weeks are
// complete Monday-Sunday weeks inside the selected range.
// ---------------------------------------------------------------------------
const KITCHEN_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
const hourLabel = (hr) => `${hr % 12 === 0 ? 12 : hr % 12}${hr < 12 ? 'a' : 'p'}`;
const hoursMinutes = (v) => {
  const m = Math.round((v || 0) * 60);
  return `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m`;
};

/** Monday of the week containing `date`. */
function weekOf(date) {
  const dow = (toDate(date).getUTCDay() + 6) % 7;
  return addDaysIso(date, -dow);
}
function addDaysIso(s, n) {
  const d = toDate(s);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Full Monday-Sunday weeks from `start` through `end`. */
function fullWeeks(start, end) {
  const weeks = [];
  for (let w = weekOf(start) === start ? start : addDaysIso(weekOf(start), 7); addDaysIso(w, 6) <= end; w = addDaysIso(w, 7)) weeks.push(w);
  return weeks;
}

export async function kitchen(ctx) {
  const ids = ctx.q.locations;
  // Weekly boards need several full weeks to draw lines. When the picked range
  // has fewer than 4, use the 8 full weeks ending with the range's last full
  // week (as the labor report does).
  let { start, end } = ctx.q.current;
  const pickedEnd = end;
  let weeks = fullWeeks(start, end);
  let widened = false;
  if (weeks.length < 4) {
    const lastSunday = addDaysIso(weekOf(addDaysIso(end, 1)), -1);
    end = lastSunday;
    start = addDaysIso(lastSunday, -55);
    weeks = fullWeeks(start, end);
    widened = true;
  }
  // Ticket times run to the picked end date, past the last full week, so a
  // kitchen new to the KDS shows up before its first full week.
  const data = await ctx.api('/api/kitchen', { start, end, tend: pickedEnd > end ? pickedEnd : end });
  const hasSales = !!data.sales;
  const span = `${weeks.length} weeks, ${fmtDate(start)} – ${fmtDate(end)}`;
  const excludedLabel = 'Register, GM, Chef & salaried excluded';

  // Per (week, location) totals.
  const cell = new Map();
  const at = (w, id) => {
    const k = `${w}|${id}`;
    if (!cell.has(k)) cell.set(k, { week: w, id, net: 0, orders: 0, hours: 0, cost: 0 });
    return cell.get(k);
  };
  const inWeeks = new Set(weeks);
  for (const r of data.sales || []) {
    const w = weekOf(r.business_date);
    if (!inWeeks.has(w)) continue;
    const c = at(w, r.location_id);
    c.net += r.net_sales;
    c.orders += r.orders;
  }
  for (const r of data.labor) {
    const w = weekOf(r.business_date);
    if (!inWeeks.has(w)) continue;
    const c = at(w, r.location_id);
    c.hours += r.hours;
    c.cost += r.cost;
  }
  const value = (w, id, f) => {
    const c = cell.get(`${w}|${id}`);
    return c ? f(c) : null;
  };
  const weekCats = weeks.map((w) => w.slice(5));

  const lineCard = (title, sub, f, format, axis) => {
    const el = chartBox();
    later(() => lineChart(el, {
      categories: weekCats,
      series: ids.map((id) => ({ name: ctx.loc(id).name, colorIndex: ctx.loc(id).colorIndex, data: weeks.map((w) => value(w, id, f)) })),
      format,
      axisFormat: axis || format,
    }));
    return card(title, sub, null, el);
  };

  const parts = [];
  if (widened) parts.push(h('div', { class: 'notice' }, `The selected dates hold fewer than 4 full Monday–Sunday weeks, so this tab shows the last 8 full weeks (${fmtDate(start)} – ${fmtDate(end)}). Pick a longer range to change it.`));
  {
    // Weekly trend charts
    if (hasSales) parts.push(lineCard('Net sales week over week by location', `Weekly net sales (pre-tax) · ${span}.`, (c) => c.net, fmt.money, fmt.moneyShort));
    if (hasSales) parts.push(lineCard('Labor cost % of sales week over week', `Labor cost as a share of net sales — lower is more efficient. ${excludedLabel} · ${span}.`, (c) => div(c.cost, c.net), fmt.pct));
    if (hasSales) parts.push(lineCard('Transactions week over week by location', `Weekly order/ticket counts · ${span}.`, (c) => c.orders, fmt.int));

    // Sales per labor hour by location: each week, the average and first-to-last change.
    if (hasSales) {
      const splhRows = ids.map((id) => {
        const vals = weeks.map((w) => value(w, id, (c) => div(c.net, c.hours)));
        const got = vals.filter((v) => v !== null);
        const row = { id, avg: got.length ? got.reduce((s, v) => s + v, 0) / got.length : null, chg: got.length >= 2 && got[0] ? (got.at(-1) - got[0]) / got[0] : null };
        weeks.forEach((w, i) => { row[`w_${w}`] = vals[i]; });
        return row;
      });
      const splhTable = dataTable({
        columns: [
          { key: 'id', label: 'Location', text: true, value: (r) => ctx.loc(r.id).name, render: (r) => locCell(ctx, r.id) },
          ...weeks.map((w) => ({ key: `w_${w}`, label: fmtDate(w), fmt: fmt.money2 })),
          { key: 'avg', label: 'Average', fmt: fmt.money2 },
          { key: 'chg', label: 'Change', render: (r) => deltaNode(r.chg) },
        ],
        rows: splhRows,
        sortKey: 'avg',
        filename: 'sales-per-labor-hour',
      });
      parts.push(card('Sales per labor hour by location', `Weekly SPLH by location, with the multi-week average and first-to-last change. ${excludedLabel}.`, csvButton(() => splhTable), splhTable.el));
    }
  }

  // Labor hours by role (latest full week)
  if (data.roleWeek) {
    const byLoc = new Map();
    const roleTotals = new Map();
    for (const r of data.roles) {
      byLoc.set(`${r.location_id}|${r.role}`, r.hours);
      roleTotals.set(r.role, (roleTotals.get(r.role) || 0) + r.hours);
    }
    const locTotal = new Map(ids.map((id) => [id, data.roles.filter((r) => r.location_id === id).reduce((s, r) => s + r.hours, 0)]));
    const order = ['Kitchen', 'Staff', 'Shift Capt/Lead'];
    const roleNames = [...roleTotals.keys()].sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99) || roleTotals.get(b) - roleTotals.get(a));
    const roleRows = roleNames.map((role) => ({ role, ...Object.fromEntries(ids.map((id) => [`l_${id}`, byLoc.get(`${id}|${role}`) || 0])) }));
    const roleTable = dataTable({
      columns: [
        { key: 'role', label: 'Role', text: true },
        ...ids.map((id) => ({
          key: `l_${id}`,
          label: ctx.loc(id).name,
          csv: (r) => (r[`l_${id}`] || 0).toFixed(2),
          render: (r) => (r.isTotal
            ? `${fmt.dec1(r[`l_${id}`])}h`
            : h('div', {}, hoursMinutes(r[`l_${id}`]), h('div', { class: 'muted small' }, fmt.pct(div(r[`l_${id}`], locTotal.get(id)))))),
        })),
      ],
      rows: roleRows,
      total: { role: 'Total (ex-Register, GM & Chef)', isTotal: true, ...Object.fromEntries(ids.map((id) => [`l_${id}`, locTotal.get(id)])) },
      filename: 'labor-hours-by-role',
    });
    parts.push(card('Labor hours by role', `Week of ${fmtDate(data.roleWeek.start)} · ${excludedLabel} · jobs roll up by Admin → Category groups → Labor jobs`, csvButton(() => roleTable), roleTable.el));
  }

  // Average orders by hour & day
  if (data.heatmap?.length) {
    const max = Math.max(...data.heatmap.map((c) => c.avg)) || 1;
    const blocks = ids.filter((id) => data.heatmap.some((c) => c.location_id === id)).map((id) => {
      const cells = new Map(data.heatmap.filter((c) => c.location_id === id).map((c) => [`${(c.weekday + 6) % 7}-${c.hour}`, c.avg]));
      const hours = [...new Set(data.heatmap.filter((c) => c.location_id === id).map((c) => c.hour))].sort((a, b) => a - b);
      return h('div', { class: 'heat-block' },
        h('div', { class: 'heat-name' }, locCell(ctx, id)),
        h('div', { class: 'table-wrap' }, h('table', { class: 'heat' },
          h('thead', {}, h('tr', {}, h('th', { class: 'text' }, 'Day'), hours.map((hr) => h('th', {}, hourLabel(hr))))),
          h('tbody', {}, KITCHEN_DAYS.map((day, wd) => h('tr', {},
            h('td', { class: 'text' }, day),
            hours.map((hr) => {
              const v = cells.get(`${wd}-${hr}`);
              if (v === undefined) return h('td', { class: 'heat-cell empty' });
              const t = Math.min(4, Math.floor((v / max) * 5));
              return h('td', { class: `heat-cell b${t}`, title: `${ctx.loc(id).name} · ${day} ${hourLabel(hr)} · ${v} avg orders` }, String(v));
            })))))));
    });
    parts.push(card('Average orders by hour & day', `Average number of orders in each hour of the week (${span}, local time). Darker = busier; the lightest cells are the slowest hours. Blank = closed / too few.`, null,
      ...blocks,
      h('div', { class: 'heat-legend' }, h('span', { class: 'muted small' }, 'Fewer'), [0, 1, 2, 3, 4].map((b) => h('span', { class: `heat-swatch b${b}` })), h('span', { class: 'muted small' }, 'More orders'))));
  }

  // Kitchen ticket time (KDS)
  const tk = data.tickets;
  if (tk) {
    const mins = (v) => (v === null || v === undefined ? '—' : `${fmt.dec1(v)} min`);
    const tkLocs = ids.filter((id) => tk.trend.some((r) => r.location_id === id));
    const periodText = (r) => `${r.period_start === r.period_end ? fmtDate(r.period_start) : `${fmtDate(r.period_start)} – ${fmtDate(r.period_end)}`}${r.partial ? ' (so far)' : ''}`;
    if (tk.summary.length) {
      const rows = tk.summary
        .map((r) => ({ ...r, loc: ctx.loc(r.location_id).name, order: tk.channels.indexOf(r.channel), period: periodText(r) }))
        .sort((a, b) => a.loc.localeCompare(b.loc) || a.order - b.order);
      const anyPartial = rows.some((r) => r.partial);
      const table = dataTable({
        columns: [
          ...(tkLocs.length > 1 ? [{ key: 'loc', label: 'Location', text: true, render: (r) => locCell(ctx, r.location_id) }] : []),
          ...(anyPartial ? [{ key: 'period', label: 'Period', text: true }] : []),
          { key: 'channel', label: 'Order type', text: true },
          { key: 'n', label: 'Tickets', fmt: fmt.int },
          { key: 'median', label: 'Median', render: (r) => h('b', {}, mins(r.median)), csv: (r) => r.median },
          { key: 'mean', label: 'Avg', fmt: mins, csv: (r) => r.mean },
          { key: 'p90', label: '90th pct', fmt: mins, csv: (r) => r.p90 },
        ],
        rows,
        filename: 'kitchen-ticket-times',
      });
      const newKds = (tk.locations || []).filter((l) => ids.includes(l.location_id) && rows.some((r) => r.location_id === l.location_id && r.partial));
      parts.push(card('Kitchen ticket time (estimated)', `${anyPartial ? 'Latest full week (or this week so far for kitchens new to the KDS)' : `Week of ${fmtDate(tk.week.start)}`} · time from first item fired to last item ready on the KDS`, csvButton(() => table),
        newKds.length ? h('div', { class: 'notice' }, `New on the KDS: ${newKds.map((l) => `${ctx.loc(l.location_id).name} (since ${fmtDate(l.first_date)})`).join(', ')}. Their numbers cover the days so far; trends fill in week by week.`) : null,
        table.el,
        h('div', { class: 'muted small', style: { marginTop: '10px' } },
          'Estimated from item-level timestamps; only tickets the kitchen bumped to "ready" are included. Median: the typical ticket. Avg: pulled up by a few slow tickets. 90th pct: 9 of 10 tickets were ready within this time.')));
    }

    // Weekly median by order type, one line per location (or per order type for one location).
    const trendEl = chartBox();
    const tState = { channel: 'Dine-in' };
    const drawTrend = () => {
      window.echarts.getInstanceByDom(trendEl)?.dispose();
      const at = new Map(tk.trend.map((r) => [`${r.location_id}|${r.channel}|${r.week_start}`, r.median]));
      // The week in progress (after the last full week) is added as "so far".
      const tWeeks = [...weeks, ...[...new Set(tk.trend.map((r) => r.week_start))].filter((w) => w > (weeks.at(-1) || '')).sort()];
      const tCats = tWeeks.map((w) => (weeks.includes(w) ? w.slice(5) : `${w.slice(5)}*`));
      const series = tkLocs.length === 1
        ? tk.channels.filter((c) => tk.trend.some((r) => r.channel === c)).map((c, i) => ({ name: c, colorIndex: i, data: tWeeks.map((w) => at.get(`${tkLocs[0]}|${c}|${w}`) ?? null) }))
        : tkLocs.map((id) => ({ name: ctx.loc(id).name, colorIndex: ctx.loc(id).colorIndex, data: tWeeks.map((w) => at.get(`${id}|${tState.channel}|${w}`) ?? null) }));
      lineChart(trendEl, { categories: tCats, series, format: mins, axisFormat: (v) => `${Math.round(v)}m` });
    };
    const tTools = tkLocs.length > 1 ? seg(tk.channels.map((c) => [c, c]), tState.channel, (v) => { tState.channel = v; drawTrend(); }) : null;
    const soFar = [...new Set(tk.trend.map((r) => r.week_start))].some((w) => w > (weeks.at(-1) || ''));
    parts.push(card('Kitchen ticket time trend (estimated)', `Weekly median minutes from first item fired to last item ready${tkLocs.length > 1 ? '' : ', by order type'} · ${span}${soFar ? ' · * = this week so far' : ''}.`, tTools, trendEl));
    later(drawTrend);

    // Median minutes by weekday and hour.
    const heatLocs = ids.filter((id) => tk.heat.some((c) => c.location_id === id));
    if (heatLocs.length) {
      const band = (v) => (v <= 10 ? 't0' : v <= 14 ? 't1' : v <= 18 ? 't2' : v <= 22 ? 't3' : 't4');
      const blocks = heatLocs.map((id) => {
        const mine = tk.heat.filter((c) => c.location_id === id);
        const cells = new Map(mine.map((c) => [`${c.weekday}-${c.hour}`, c]));
        const hours = [...new Set(mine.map((c) => c.hour))].sort((a, b) => a - b);
        return h('div', { class: 'heat-block' },
          heatLocs.length > 1 ? h('div', { class: 'heat-name' }, locCell(ctx, id)) : null,
          h('div', { class: 'table-wrap' }, h('table', { class: 'heat' },
            h('thead', {}, h('tr', {}, h('th', { class: 'text' }, 'Day'), hours.map((hr) => h('th', {}, hourLabel(hr))))),
            h('tbody', {}, KITCHEN_DAYS.map((day, wd) => h('tr', {},
              h('td', { class: 'text' }, day),
              hours.map((hr) => {
                const c = cells.get(`${wd}-${hr}`);
                if (!c) return h('td', { class: 'heat-cell empty' });
                return h('td', { class: `heat-cell ${band(c.median)}`, title: `${day} ${hourLabel(hr)} · median ${c.median}m · ${c.over}% over 20 min · ${c.n} tickets` }, String(Math.round(c.median)));
              })))))));
      });
      parts.push(card('Ticket time by day & hour (estimated)', `Median minutes from first item fired to last item ready, by weekday and hour (${fmtDate(start)} – ${fmtDate(tk.through || end)}). Redder = slower; blank = too few tickets (under 3).`, null,
        ...blocks,
        h('div', { class: 'heat-legend' }, ['≤10', '≤14', '≤18', '≤22', '22+'].map((l, i) => h('span', { class: 'heat-key' }, h('span', { class: `heat-swatch t${i}` }), l)))));
    }
  } else {
    parts.push(card('Kitchen ticket time', null, null, h('div', { class: 'muted' },
      'No KDS ticket times for these locations and weeks yet. They appear for kitchens that bump tickets to "ready" on the Toast KDS.')));
  }

  // Full data table
  if (weeks.length) {
    const rows = [];
    for (const w of weeks) for (const id of ids) {
      const c = cell.get(`${w}|${id}`);
      if (!c) continue;
      rows.push({ week: w, id, net: c.net, orders: c.orders, avgCheck: div(c.net, c.orders), hours: c.hours, cost: c.cost, pct: div(c.cost, c.net), splh: div(c.net, c.hours) });
    }
    const cols = [
      { key: 'week', label: 'Week of', text: true },
      { key: 'id', label: 'Location', text: true, value: (r) => ctx.loc(r.id).name },
    ];
    if (hasSales) cols.push({ key: 'net', label: 'Net sales', fmt: fmt.money2 }, { key: 'orders', label: 'Transactions', fmt: fmt.int }, { key: 'avgCheck', label: 'Avg check', fmt: fmt.money2 });
    cols.push({ key: 'hours', label: 'Labor hours', fmt: fmt.dec1 }, { key: 'cost', label: 'Labor cost', fmt: fmt.money2 });
    if (hasSales) cols.push({ key: 'pct', label: 'Labor %', fmt: fmt.pct }, { key: 'splh', label: 'SPLH', fmt: fmt.money2 });
    const full = dataTable({ columns: cols, rows, sortKey: 'week', sortDir: 'asc', filename: 'labor-kitchen-weekly' });
    parts.push(h('section', { class: 'card' },
      h('details', {},
        h('summary', { class: 'details-summary' }, h('h2', {}, 'Full data table')),
        h('div', { class: 'card-tools', style: { margin: '8px 0' } }, csvButton(() => full)),
        full.el)));
  }

  if (!hasSales) parts.unshift(h('div', { class: 'notice' }, 'Sales, labor %, SPLH and the orders heatmap are hidden because your account does not include sales access.'));
  return h('div', { class: 'stack' }, ...parts);
}

// ---------------------------------------------------------------------------
// Forecasting
// ---------------------------------------------------------------------------
// The stored forecast (loaded by forecast/export_sql.py) for the coming
// Monday–Sunday week by day and store, how this week and the fiscal year are
// tracking, and how past forecasts compared with what Toast recorded. The
// date-range filters don't apply here; the location chips do.
const forecastState = { week: null, day: null, driverGroup: 'All' };

/** Fiscal calendar: Monday–Sunday weeks, the year starts on the Monday nearest Jan 1, 4-4-5 quarters. */
export function fiscalStart(year) {
  const jan1 = `${year}-01-01`;
  const dow = (toDate(jan1).getUTCDay() + 6) % 7; // Monday = 0
  const monday = addDays(jan1, -dow);
  return dow <= 3 ? monday : addDays(monday, 7);
}
const PERIOD_ENDS = [4, 8, 13, 17, 21, 26, 30, 34, 39, 43, 47, 52];
export function fiscalOf(date) {
  let year = Number(date.slice(0, 4)) + 1;
  while (fiscalStart(year) > date) year -= 1;
  const start = fiscalStart(year);
  const week = Math.floor(daysBetween(start, date) / 7) + 1;
  const period = PERIOD_ENDS.findIndex((e) => Math.min(week, 52) <= e) + 1;
  return { year, week, period, start, end: addDays(fiscalStart(year + 1), -1) };
}
const mondayOf = (d) => addDays(d, -((toDate(d).getUTCDay() + 6) % 7));

function forecastKpi(label, value, deltaValue, deltaText, sub) {
  let delta = null;
  if (deltaValue !== null && deltaValue !== undefined && Number.isFinite(deltaValue)) {
    const flat = Math.abs(deltaValue) < 0.0005;
    delta = h('span', { class: 'delta' },
      h('span', { class: `chg ${flat ? 'flat' : deltaValue > 0 ? 'good' : 'bad'}` }, flat ? null : svgIcon(deltaValue > 0 ? ICON_UP : ICON_DOWN), fmt.signedPct(deltaValue)),
      h('span', {}, deltaText));
  }
  return h('div', { class: 'kpi' }, h('span', { class: 'label' }, label), h('span', { class: 'value' }, fmt.money(value)), delta,
    sub ? h('span', { class: 'delta' }, h('span', {}, sub)) : null);
}

/** A slot's label: 11 -> "11a–12p" by the hour; 11.5 -> "11:30a–12:00p" by the half-hour. */
const slotSpan = (start, hours) => (hours === 1
  ? `${hourLabel(start)}–${hourLabel((start + 1) % 24)}`
  : `${clockLabel(start)}–${clockLabel((start + hours) % 24)}`);
const storeList = (names) => (names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/**
 * Through the day: one day of the picked week, each store's day forecast
 * spread over its half-hours (hours, until Toast's history has half-hours) by
 * the shapes /api/forecast/hours returns, with the sales Toast has recorded
 * in each so far. Today matches the week table: booked slots, the current
 * slot so far plus the rest of its forecast, then forecast.
 */
function hourByHour(ctx, { ids, week, today, fcDay, closedOn, syncedAt }) {
  const days = eachDate(week, addDays(week, 6));
  if (!days.includes(forecastState.day)) forecastState.day = days.includes(today) ? today : week;
  const sub = h('span', {});
  const body = h('div', {}, h('div', { class: 'muted small' }, 'Loading the hourly forecast…'));
  const ref = { data: null, table: null, chart: null };
  const listeners = [];
  const select = h('select', { 'aria-label': 'Day', onchange: (e) => show(e.target.value) },
    days.map((d) => h('option', { value: d, selected: d === forecastState.day },
      `${fmtWeekday(d)} ${fmtDate(d)}${d === today ? ' (today)' : ''}${closedOn(d) ? ' · closed' : ''}`)));
  const title = h('span', {}, 'Hour by hour');
  const el = card(title, sub, [select, csvButton(() => ref.table || { exportCsv: () => {} })], body);

  function show(d) {
    forecastState.day = d;
    select.value = d;
    for (const fn of listeners) fn(d);
    draw();
  }

  function draw() {
    const d = forecastState.day;
    const data = ref.data;
    if (!data) return;
    disposeChart(ref.chart);
    ref.chart = null;
    ref.table = null;
    const info = data.days?.[d] || { stores: {} };
    const intro = `${fmtWeekday(d)} ${fmtDateLong(d)}`;
    const len = data.slotMinutes === 30 ? 0.5 : 1; // slot length in hours
    const halves = len === 0.5;
    title.textContent = halves ? 'By the half-hour' : 'Hour by hour';
    if (closedOn(d)) {
      sub.replaceChildren(intro);
      body.replaceChildren(h('div', { class: 'muted small' }, 'Closed.'));
      return;
    }

    // Toast's sales for the day by slot, per store.
    const actual = Object.fromEntries(ids.map((id) => [id, {}]));
    for (const r of data.actual || []) {
      if (r.business_date === d && actual[r.location_id]) actual[r.location_id][r.slot] = (actual[r.location_id][r.slot] || 0) + r.net_sales;
    }
    const hasActual = (id) => d <= today && Object.keys(actual[id]).length > 0;
    // How much of the day is booked: a past day with sales all of it, today up to the last read from Toast.
    const cut = Object.fromEntries(ids.map((id) => [id,
      d < today ? (hasActual(id) ? Infinity : -Infinity) : d === today ? syncCut(syncedAt?.[id], today) : -Infinity]));
    const shapeOf = (id) => info.stores?.[id]?.shape || null;
    // A booked slot with no sales (an empty half-hour) only shows inside the forecast's hours.
    const slots = [...new Set(ids.flatMap((id) => [...Object.keys(shapeOf(id) || {}),
      ...Object.keys(actual[id]).filter((k) => actual[id][k] !== 0)]))]
      .map(Number).sort((a, b) => lateHour(a) - lateHour(b));

    const cellFor = (id, slot) => {
      const f = fcDay(id, d);
      const shape = shapeOf(id);
      const fc = f !== null && shape ? f * (shape[slot] ?? 0) : null;
      const rest = restOfSlot(slot, cut[id], len);
      const a = actual[id][slot] ?? 0;
      if (rest === 0) return { value: a, kind: 'actual', fc };
      if (rest === 1 && !a) return { value: fc, kind: 'forecast', fc };
      return { value: a + (fc ?? 0) * rest, kind: 'partial', soFar: a, rest: (fc ?? 0) * rest, fc };
    };
    const total = (vals) => (vals.some((v) => v !== null && v !== undefined) ? vals.reduce((s, v) => s + (v ?? 0), 0) : null);
    const rows = slots.map((slot) => {
      const cells = Object.fromEntries(ids.map((id) => [id, cellFor(id, slot)]));
      const list = Object.values(cells);
      const done = list.every((c) => c.kind === 'actual');
      const fcTotal = total(list.map((c) => c.fc));
      const sum = total(list.map((c) => c.value));
      return {
        slot, label: slotSpan(slot, len), sort: lateHour(slot), cells, total: sum, fcTotal,
        kind: done ? 'actual' : list.some((c) => c.kind !== 'forecast') ? 'partial' : 'forecast',
        soFar: total(list.map((c) => (c.kind === 'forecast' ? null : c.kind === 'actual' ? c.value : c.soFar))),
        diff: done && fcTotal ? change(sum, fcTotal) : null,
      };
    });
    const dayCells = Object.fromEntries(ids.map((id) => {
      const list = rows.map((r) => r.cells[id]);
      const kinds = new Set(list.map((c) => c.kind));
      return [id, {
        value: total(list.map((c) => c.value)),
        kind: kinds.size === 1 && kinds.has('actual') ? 'actual' : kinds.has('actual') || kinds.has('partial') ? 'partial' : 'forecast',
        soFar: total(list.map((c) => (c.kind === 'forecast' ? null : c.kind === 'actual' ? c.value : c.soFar))),
      }];
    }));
    const dayList = Object.values(dayCells);
    const dayDone = dayList.every((c) => c.kind === 'actual');
    const dayTotal = total(dayList.map((c) => c.value));
    const dayFc = total(rows.map((r) => r.fcTotal));
    const footer = {
      label: 'Day total', sort: null, cells: dayCells, total: dayTotal, fcTotal: dayFc,
      kind: dayDone ? 'actual' : dayList.some((c) => c.kind !== 'forecast') ? 'partial' : 'forecast',
      soFar: total(dayList.map((c) => c.soFar)),
      diff: dayDone && dayFc ? change(dayTotal, dayFc) : null,
    };

    const booked = ids.some(hasActual);
    const cellNode = (c) => {
      if (!c || c.value === null || c.value === undefined) return '—';
      if (c.kind === 'actual') return h('b', {}, fmt.money(c.value));
      if (c.kind === 'partial') {
        return h('div', { title: `${fmt.money(c.soFar)} so far + ${fmt.money(c.value - c.soFar)} forecast for the rest` },
          fmt.money(c.value), h('div', { class: 'muted small' }, h('b', {}, fmt.money(c.soFar)), ' so far'));
      }
      return fmt.money(c.value);
    };
    const money = (v) => (v === null || v === undefined ? null : Math.round(v));
    const table = dataTable({
      columns: [
        { key: 'slot', label: halves ? 'Half-hour' : 'Hour', text: true, value: (r) => r.sort, render: (r) => r.label, csv: (r) => r.label },
        ...ids.map((id) => ({ key: id, label: ctx.loc(id).name, value: (r) => r.cells[id]?.value ?? null, render: (r) => cellNode(r.cells[id]), csv: (r) => money(r.cells[id]?.value) })),
        ...(ids.length > 1 ? [{ key: 'total', label: 'Total', render: (r) => cellNode({ value: r.total, kind: r.kind, soFar: r.soFar }), csv: (r) => money(r.total) }] : []),
        ...(booked ? [
          { key: 'fcTotal', label: 'Forecast', fmt: fmt.money, csv: (r) => money(r.fcTotal) },
          { key: 'diff', label: 'Actual vs forecast', render: (r) => deltaNode(r.diff), csv: (r) => (r.diff === null ? null : Math.round(r.diff * 1000) / 1000) },
        ] : []),
      ],
      rows,
      total: footer,
      sortKey: 'slot',
      sortDir: 'asc',
      filename: `forecast-by-${halves ? 'half-hour' : 'hour'}-${d}`,
    });
    ref.table = table;

    // What the shapes are built from.
    const names = (basis) => ids.filter((id) => info.stores?.[id]?.basis === basis).map((id) => ctx.loc(id).name);
    const recent = names('recent');
    const none = ids.filter((id) => !shapeOf(id) && fcDay(id, d) !== null).map((id) => ctx.loc(id).name);
    const notes = [`each store's day forecast spread over its ${halves ? 'half-hours' : 'hours'} the way the same weeks went last year`];
    if (info.holiday) notes.push(`${info.holiday.name} follows last year's ${info.holiday.name} (${fmtWeekday(info.holiday.lastYear)} ${fmtDateLong(info.holiday.lastYear)})`);
    if (recent.length) notes.push(`${storeList(recent)} had no sales a year ago, so ${recent.length === 1 ? 'it follows its' : 'they follow their'} last 8 weeks, shifted for the season`);
    if (none.length) notes.push(`no hourly sales yet for ${storeList(none)}`);
    if (booked) notes.push(d === today ? `bold = booked in Toast; the current ${halves ? 'half-hour' : 'hour'} is sales so far + forecast for the rest of it` : 'bold = booked in Toast');
    sub.replaceChildren(`${intro} · ${notes.join(' · ')}`);

    const chartEl = chartBox(false);
    body.replaceChildren(chartEl, table.el);
    const series = [
      booked ? { name: 'Actual', colorIndex: 0, data: rows.map((r) => (r.kind === 'forecast' ? null : r.soFar)) } : null,
      { name: 'Forecast', colorIndex: 1, data: rows.map((r) => r.fcTotal) },
    ].filter(Boolean);
    later(() => {
      if (!chartEl.isConnected) return;
      ref.chart = barChart(chartEl, { categories: rows.map((r) => (halves ? clockLabel(r.slot, true) : hourLabel(r.slot))), series, format: fmt.money, axisFormat: fmt.moneyShort });
    });
  }

  ctx.api('/api/forecast/hours', { week }).then(
    (data) => { ref.data = data; draw(); },
    (err) => body.replaceChildren(h('div', { class: 'error' }, err.message)),
  );
  return { el, show, onShow: (fn) => listeners.push(fn) };
}

export async function forecast(ctx) {
  const data = await ctx.api('/api/forecast');
  if (!data.daily.length) {
    return h('div', { class: 'notice' }, 'No forecast has been loaded yet.');
  }
  const ids = data.locations;
  const today = localToday();
  const thisMon = mondayOf(today);
  const comingMon = addDays(thisMon, 7); // next week; on a Monday this week has just started
  const lastDate = data.daily[data.daily.length - 1].business_date;
  const run = data.meta.run || {};

  const key = (id, d) => `${id}|${d}`;
  const fc = new Map(data.daily.map((r) => [key(r.location_id, r.business_date), r]));
  const act = new Map(data.actual.filter((r) => r.net_sales > 0).map((r) => [key(r.location_id, r.business_date), r.net_sales]));
  const wk = new Map(data.weekly.map((r) => [key(r.location_id, r.week_of), r]));
  const days7 = (m) => eachDate(m, addDays(m, 6));
  const fcDay = (id, d) => fc.get(key(id, d))?.forecast ?? null;
  // A day counts as booked once it has passed and Toast has sales for it; otherwise the forecast.
  // Today: sales so far (as of the last hourly read from Toast) plus the
  // forecast for the hours still to come, from the store's usual hourly shape.
  const todayInfo = data.today || {};
  const restToday = (id) => {
    const f = fcDay(id, today);
    if (f === null) return null;
    const share = remainingShare(todayInfo.slotShare?.[id], todayInfo.syncedAt?.[id], today, todayInfo.slotMinutes === 30 ? 0.5 : 1);
    const soFar = act.get(key(id, today)) ?? 0;
    return share === null ? Math.max(0, f - soFar) : f * share;
  };
  /** Sales Toast has recorded for a day (today: so far), or null. */
  const bookedPart = (id, d) => (d <= today && act.has(key(id, d)) ? act.get(key(id, d)) : null);
  /** The forecast part of a day: all of a future day, the rest of today, none of a past day with sales. */
  const restPart = (id, d) => (d === today ? restToday(id) : d < today && act.has(key(id, d)) ? null : fcDay(id, d));
  const dayValue = (id, d) => {
    const b = bookedPart(id, d);
    const r = restPart(id, d);
    return b === null && r === null ? null : (b ?? 0) + (r ?? 0);
  };
  const sum = (vals) => (vals.some((v) => v !== null) ? vals.reduce((s, v) => s + (v ?? 0), 0) : null);
  const actualWeek = (id, m) => sum(days7(m).map((d) => act.get(key(id, d)) ?? null));
  const forecastWeek = (id, m) => sum(days7(m).map((d) => fcDay(id, d)));

  // ---- Week picker: this week and every later week the forecast fully covers
  const weeks = [];
  for (let m = thisMon; addDays(m, 6) <= lastDate; m = addDays(m, 7)) weeks.push(m);
  if (!weeks.length) {
    return h('div', { class: 'notice' }, `The loaded forecast ends ${fmtDateLong(lastDate)}. A new forecast is needed for the weeks ahead.`);
  }
  if (!weeks.includes(forecastState.week)) forecastState.week = weeks.includes(comingMon) ? comingMon : weeks[0];
  const weekLabel = (m) => {
    const f = fiscalOf(m);
    const tag = m === thisMon ? 'This week: ' : m === comingMon ? 'Next week: ' : '';
    return `${tag}${fmtDate(m)} – ${fmtDate(addDays(m, 6))} (P${f.period} wk ${f.week})`;
  };
  const weekSelect = h('select', { 'aria-label': 'Week', onchange: (e) => { forecastState.week = e.target.value; ctx.rerender(); } },
    weeks.map((m) => h('option', { value: m, selected: m === forecastState.week }, weekLabel(m))));

  // ---- Selected week by day and store
  const W = forecastState.week;
  const comp = addDays(W, -364);
  const storeTotals = Object.fromEntries(ids.map((id) => [id, sum(days7(W).map((d) => dayValue(id, d)))]));
  const lyTotals = Object.fromEntries(ids.map((id) => [id, actualWeek(id, comp)]));
  const weekTotal = sum(ids.map((id) => storeTotals[id]));
  const sameStores = ids.filter((id) => lyTotals[id]);
  const lyTotal = sum(sameStores.map((id) => lyTotals[id]));
  const sameStoreChange = lyTotal ? change(sum(sameStores.map((id) => storeTotals[id])), lyTotal) : null;
  const allRange = data.combinedRange ? wk.get(key('ALL', W)) : null;
  const booked = (id, d) => d < today && act.has(key(id, d));
  const partial = (id, d) => d === today && act.has(key(id, d));
  const closedOn = (d) => ids.every((id) => String(fc.get(key(id, d))?.drivers || '').split('; ').includes('Closed'));
  const hourly = hourByHour(ctx, { ids, week: W, today, fcDay, closedOn, syncedAt: todayInfo.syncedAt });
  const byWhat = todayInfo.slotMinutes === 30 ? 'by the half-hour' : 'hour by hour';
  const dayRow = new Map();
  hourly.onShow((day) => dayRow.forEach((tr, d) => tr.classList.toggle('picked', d === day)));

  // This week also shows each day's booked sales beside the day's forecast, and
  // for finished days how far off the forecast was. Later weeks are all forecast.
  const showSplit = W === thisMon;
  const bookedDay = (d) => sum(ids.map((id) => bookedPart(id, d)));
  const forecastDay = (d) => sum(ids.map((id) => fcDay(id, d)));
  // Finished days only, on the stores that have both (a store missing from Toast doesn't skew it).
  const vsForecast = (days) => {
    const pairs = ids.flatMap((id) => days.filter((d) => booked(id, d) && fcDay(id, d) !== null).map((d) => [id, d]));
    if (!pairs.length) return null;
    return change(sum(pairs.map(([id, d]) => act.get(key(id, d)))), sum(pairs.map(([id, d]) => fcDay(id, d))));
  };
  const splitHead = showSplit ? [
    h('th', { title: 'Sales Toast has recorded (today: so far)' }, 'Booked'),
    h('th', { title: "The day's forecast" }, 'Forecast'),
    h('th', { title: 'Booked vs forecast, for finished days' }, 'vs forecast'),
  ] : [];
  const splitBlank = () => (showSplit ? [h('td', {}), h('td', {}), h('td', {})] : []);
  const headRow = h('tr', {}, h('th', { class: 'text' }, 'Day'), ids.map((id) => h('th', {}, ctx.loc(id).name)), splitHead,
    h('th', { title: showSplit ? 'Booked days, plus today so far and the forecast for the rest' : null }, 'Total'), h('th', { class: 'text' }, "What's moving it"));
  const dayRows = days7(W).map((d) => {
    const vals = ids.map((id) => dayValue(id, d));
    const tags = new Set();
    for (const id of ids) String(fc.get(key(id, d))?.drivers || '').split('; ').filter(Boolean).forEach((t) => tags.add(t));
    const closed = tags.has('Closed');
    const tr = h('tr', {
      class: `pick-row${d === forecastState.day ? ' picked' : ''}`,
      title: `Show this day ${byWhat}`,
      onclick: () => { hourly.show(d); hourly.el.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); },
    },
      h('td', { class: 'text' }, `${fmtWeekday(d)} ${fmtDate(d)}`),
      ids.map((id, i) => h('td', { title: booked(id, d) ? 'Booked (Toast)' : partial(id, d) ? `${fmt.money(bookedPart(id, d))} so far + ${fmt.money(restPart(id, d))} forecast for the rest of the day` : 'Forecast' },
        closed ? 'Closed'
          : booked(id, d) ? h('b', {}, fmt.money(vals[i]))
            : partial(id, d) ? h('div', {}, fmt.money(vals[i]), h('div', { class: 'muted small' }, h('b', {}, fmt.money(bookedPart(id, d))), ' so far'))
              : fmt.money(vals[i]))),
      showSplit ? [
        h('td', { title: d === today ? 'Sales so far today (Toast)' : 'Booked (Toast)' }, closed ? '—' : fmt.money(bookedDay(d))),
        h('td', { title: "The day's forecast" }, closed ? '—' : fmt.money(forecastDay(d))),
        h('td', { title: d < today ? 'Booked vs forecast' : d === today ? 'Today is still going' : '' }, d < today && !closed ? deltaNode(vsForecast([d])) : ''),
      ] : [],
      h('td', {}, closed ? '—' : fmt.money(sum(vals))),
      h('td', { class: 'text muted', style: { whiteSpace: 'normal', minWidth: '14em' } }, [...tags].filter((t) => t !== 'Closed').join('; ')));
    dayRow.set(d, tr);
    return tr;
  });
  const rangeCell = (r, f) => h('td', {}, r ? fmt.money(r[f]) : '—');
  const footRows = [
    h('tr', { class: 'total' }, h('td', { class: 'text' }, 'Week total'), ids.map((id) => h('td', {}, fmt.money(storeTotals[id]))),
      showSplit ? [
        h('td', {}, fmt.money(sum(days7(W).map(bookedDay)))),
        h('td', { title: "The week's forecast" }, fmt.money(sum(days7(W).map(forecastDay)))),
        h('td', { title: 'Finished days so far: booked vs forecast' }, deltaNode(vsForecast(days7(W).filter((d) => d < today)))),
      ] : [],
      h('td', {}, fmt.money(weekTotal)), h('td', {})),
    h('tr', { class: 'child-row' }, h('td', { class: 'text' }, 'Low (80%)'), ids.map((id) => rangeCell(wk.get(key(id, W)), 'lo80')), splitBlank(), rangeCell(allRange, 'lo80'), h('td', {})),
    h('tr', { class: 'child-row' }, h('td', { class: 'text' }, 'High (80%)'), ids.map((id) => rangeCell(wk.get(key(id, W)), 'hi80')), splitBlank(), rangeCell(allRange, 'hi80'), h('td', {})),
    h('tr', { class: 'child-row' }, h('td', { class: 'text' }, sameStores.length < ids.length ? 'Same week last year (stores open then)' : 'Same week last year'),
      ids.map((id) => h('td', {}, fmt.money(lyTotals[id]))), splitBlank(), h('td', {}, fmt.money(lyTotal)), h('td', {})),
    h('tr', { class: 'child-row' }, h('td', { class: 'text' }, 'Change vs last year'),
      ids.map((id) => h('td', {}, deltaNode(change(storeTotals[id], lyTotals[id])))), splitBlank(), h('td', {}, deltaNode(sameStoreChange)), h('td', {})),
  ];
  const weekTable = h('div', { class: 'table-wrap' }, h('table', {}, h('thead', {}, headRow), h('tbody', {}, dayRows), h('tfoot', {}, footRows)));
  const fw = fiscalOf(W);
  const weekSub = `${fmtDateLong(W)} – ${fmtDateLong(addDays(W, 6))} · fiscal ${fw.year}, period ${fw.period}, week ${fw.week}${showSplit ? ' · Booked = sales in Toast (today: so far); vs forecast = how far finished days landed from the forecast' : ''} · pick a day to see it ${byWhat}`;

  // ---- KPI tiles
  const comingTotal = weeks.includes(comingMon) ? sum(ids.map((id) => forecastWeek(id, comingMon))) : null;
  const comingLy = Object.fromEntries(ids.map((id) => [id, actualWeek(id, addDays(comingMon, -364))]));
  const comingSame = ids.filter((id) => comingLy[id]);
  const comingChange = comingSame.length ? change(sum(comingSame.map((id) => forecastWeek(id, comingMon))), sum(comingSame.map((id) => comingLy[id]))) : null;
  const thisBooked = sum(ids.map((id) => sum(days7(thisMon).map((d) => bookedPart(id, d)))));
  const thisRest = sum(ids.map((id) => sum(days7(thisMon).map((d) => restPart(id, d)))));
  const comingLyTotal = comingSame.length ? sum(comingSame.map((id) => comingLy[id])) : null;
  // Last full week: what Toast recorded vs the forecast loaded for it (made at the start of that week).
  const lastMon = addDays(thisMon, -7);
  // Compared on the days that have both, so a day missing from Toast doesn't skew it.
  const matched = (m) => ids.flatMap((id) => days7(m).filter((d) => act.has(key(id, d)) && fcDay(id, d) !== null).map((d) => [id, d]));
  const lastPairs = matched(lastMon);
  const lastActual = sum(ids.map((id) => actualWeek(id, lastMon)));
  const lastForecast = lastPairs.length ? sum(lastPairs.map(([id, d]) => fcDay(id, d))) : null;
  const lastActualSame = lastPairs.length ? sum(lastPairs.map(([id, d]) => act.get(key(id, d)))) : null;
  const tiles = [
    lastActual !== null && forecastKpi(`Last week (${fmtDate(lastMon)} – ${fmtDate(addDays(lastMon, 6))})`, lastActual,
      lastForecast ? change(lastActualSame, lastForecast) : null,
      lastForecast ? `vs forecast (${fmt.money(lastForecast)})${lastPairs.length < ids.length * 7 ? `, ${lastPairs.length} store-days with both` : ''}` : null,
      lastForecast ? null : 'No forecast was loaded for that week'),
    forecastKpi('This week (Monday–Sunday)', (thisBooked ?? 0) + (thisRest ?? 0), null, null, `${fmt.money(thisBooked ?? 0)} booked + ${fmt.money(thisRest ?? 0)} forecast`),
    comingTotal !== null && forecastKpi(`Next week (${fmtDate(comingMon)} – ${fmtDate(addDays(comingMon, 6))})`, comingTotal, comingChange,
      `vs same week last year${comingSame.length < ids.length ? ', same stores' : ''}${comingLyTotal ? ` (${fmt.money(comingLyTotal)})` : ''}`),
  ];
  let fyTotal = null;
  let fyChange = null;
  const fy = fiscalOf(today);
  if (lastDate >= fy.end) {
    const fyDays = eachDate(fy.start, fy.end);
    const fyBooked = sum(ids.map((id) => sum(fyDays.map((d) => bookedPart(id, d)))));
    const fyRest = sum(ids.map((id) => sum(fyDays.map((d) => restPart(id, d)))));
    // Year over year on 52 weeks for the stores open all of last fiscal year.
    const prev = fiscalOf(addDays(fy.start, -1));
    const prevDays = eachDate(prev.start, addDays(prev.start, 363));
    const fullYear = ids.filter((id) => act.has(key(id, prev.start)) || act.has(key(id, addDays(prev.start, 1))));
    const cur52 = sum(fullYear.map((id) => sum(eachDate(fy.start, addDays(fy.start, 363)).map((d) => dayValue(id, d)))));
    const prev52 = sum(fullYear.map((id) => sum(prevDays.map((d) => act.get(key(id, d)) ?? null))));
    const weeksInYear = Math.round((daysBetween(fy.start, fy.end) + 1) / 7);
    fyTotal = (fyBooked ?? 0) + (fyRest ?? 0);
    fyChange = prev52 ? change(cur52, prev52) : null;
    tiles.push(forecastKpi(`Fiscal ${fy.year} finish (${weeksInYear} weeks, to ${fmtDate(fy.end)})`, fyTotal,
      fyChange, `vs fiscal ${prev.year}, same stores, 52 weeks`, `${fmt.moneyShort(fyBooked)} booked + ${fmt.moneyShort(fyRest)} forecast`));
  }

  // ---- Weekly chart: actuals since the start of last fiscal year, the forecast
  // to its end, and the forecast's 80% range (for one store, or for all stores
  // when the combined range is available).
  const chartWeeks = [];
  for (let m = fiscalOf(addDays(fiscalOf(today).start, -1)).start; m <= addDays(lastDate, -6); m = addDays(m, 7)) chartWeeks.push(m);
  const rangeRow = (m) => (ids.length === 1 ? wk.get(key(ids[0], m)) : data.combinedRange ? wk.get(key('ALL', m)) : null);
  const showBand = chartWeeks.some((m) => m >= thisMon && rangeRow(m));
  const chartEl = chartBox(true);
  const drawChart = () => {
    window.echarts.getInstanceByDom(chartEl)?.dispose();
    const todayIdx = chartWeeks.indexOf(thisMon);
    lineChart(chartEl, {
      categories: chartWeeks.map((m) => `Wk of ${fmtDate(m)}`),
      series: [
        { name: 'Actual', colorIndex: 0, data: chartWeeks.map((m) => (m < thisMon ? sum(ids.map((id) => actualWeek(id, m))) : null)) },
        { name: 'Forecast', colorIndex: 1, dashed: true, data: chartWeeks.map((m) => (m >= thisMon ? sum(ids.map((id) => forecastWeek(id, m))) : null)) },
      ],
      band: showBand ? {
        name: '80% range',
        colorIndex: 1,
        lo: chartWeeks.map((m) => (m >= thisMon ? rangeRow(m)?.lo80 ?? null : null)),
        hi: chartWeeks.map((m) => (m >= thisMon ? rangeRow(m)?.hi80 ?? null : null)),
      } : null,
      mark: todayIdx >= 0 ? { index: todayIdx, label: 'Today' } : null,
      format: fmt.money,
      axisFormat: fmt.moneyShort,
    });
  };

  // ---- Forecast vs actual for weeks that have closed since the forecast was made
  const firstFc = data.daily[0].business_date;
  const trackFrom = toDate(firstFc).getUTCDay() === 1 ? firstFc : addDays(mondayOf(firstFc), 7);
  const trackRows = [];
  for (let m = trackFrom; m < thisMon && addDays(m, 6) <= lastDate; m = addDays(m, 7)) {
    const pairs = matched(m);
    if (!pairs.length) continue;
    const f = sum(pairs.map(([id, d]) => fcDay(id, d)));
    const a = sum(pairs.map(([id, d]) => act.get(key(id, d))));
    trackRows.push({ week: m, forecast: f, actual: a, diff: change(a, f) });
  }
  const trackTable = dataTable({
    columns: [
      { key: 'week', label: 'Week of', text: true, fmt: (v) => fmtDateLong(v) },
      { key: 'forecast', label: 'Forecast', fmt: fmt.money },
      { key: 'actual', label: 'Actual', fmt: fmt.money },
      { key: 'diff', label: 'Actual vs forecast', render: (r) => deltaNode(r.diff) },
    ],
    rows: trackRows,
    sortKey: 'week',
    filename: 'forecast-vs-actual',
  });

  // ---- What drives the model
  const pct = (v) => (v === null || v === undefined ? '—' : fmt.signedPct(v));
  const tourism = dataTable({
    columns: [
      { key: 'locationId', label: 'Store', text: true, value: (r) => ctx.loc(r.locationId).name, render: (r) => locCell(ctx, r.locationId) },
      { key: 'summer_vs_offseason', label: 'Summer vs off-season', fmt: pct },
      { key: 'summer_weekday_lift', label: 'Extra on summer weekdays', fmt: pct },
      { key: 'summer_weekend_lift', label: 'Extra on summer weekends', fmt: pct },
      { key: 'spring_break_lift', label: 'Spring break weeks', fmt: (v) => (v === null || v === undefined ? 'Not enough history' : pct(v)) },
      { key: 'weekday_ratio_offseason', label: 'Mon–Thu vs Fri–Sun, off-season', fmt: (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`) },
      { key: 'weekday_ratio_summer', label: 'Mon–Thu vs Fri–Sun, summer', fmt: (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`) },
    ],
    rows: data.meta.tourism || [],
    sortKey: 'summer_weekday_lift',
    filename: 'tourism-by-store',
  });
  const windows = dataTable({
    columns: [
      { key: 'market', label: 'Market', text: true },
      { key: 'kind', label: 'Break', text: true },
      { key: 'start', label: 'From', text: true, fmt: (v) => `${fmtWeekday(v)} ${fmtDateLong(v)}` },
      { key: 'end', label: 'To', text: true, fmt: (v) => `${fmtWeekday(v)} ${fmtDateLong(v)}` },
    ],
    rows: data.meta.windows || [],
    sortKey: 'start',
    sortDir: 'asc',
    filename: 'school-breaks',
  });
  const driverGroups = ['All', ...['Holiday', 'Lent', 'Weather', 'Local event'].filter((g) => (data.meta.drivers || []).some((r) => r.group === g))];
  if (!driverGroups.includes(forecastState.driverGroup)) forecastState.driverGroup = 'All';
  const driverHolder = h('div');
  const drawDrivers = () => {
    const rows = (data.meta.drivers || []).filter((r) => forecastState.driverGroup === 'All' || r.group === forecastState.driverGroup);
    const table = dataTable({
      columns: [
        { key: 'driver', label: 'Holiday, event or weather', text: true },
        { key: 'group', label: 'Type', text: true },
        { key: 'applies_to', label: 'Stores', text: true },
        { key: 'effect', label: 'Effect on the day', render: (r) => deltaNode(r.effect) },
      ],
      rows,
      sortKey: 'effect',
      filename: 'forecast-drivers',
    });
    driverHolder.replaceChildren(table.el);
    driversRef.table = table;
  };
  const driversRef = { table: null };
  const driverSeg = seg(driverGroups.map((g) => [g, g === 'All' ? 'Everything' : g === 'Local event' ? 'Local events' : g === 'Holiday' ? 'Holidays' : g]), forecastState.driverGroup,
    (v) => { forecastState.driverGroup = v; drawDrivers(); });
  drawDrivers();
  const accuracy = dataTable({
    columns: [
      { key: 'locationId', label: 'Store', text: true, value: (r) => ctx.loc(r.locationId).name, render: (r) => locCell(ctx, r.locationId) },
      { key: 'weekly_error', label: 'Typical weekly miss', fmt: fmt.pct },
      { key: 'naive_weekly_error', label: 'Last-year benchmark, weekly miss', fmt: fmt.pct },
      { key: 'daily_error', label: 'Typical daily miss', fmt: fmt.pct },
      { key: 'year_ahead_monthly_error', label: 'Monthly miss, 12 months ahead', fmt: (v) => (v === null || v === undefined ? 'Not enough history' : fmt.pct(v)) },
    ],
    rows: data.meta.accuracy || [],
    sortKey: 'weekly_error',
    sortDir: 'asc',
    filename: 'forecast-accuracy',
  });

  const allStores = !!data.combinedRange;
  const takeaway = h('p', { class: 'forecast-take' },
    `Next week (${fmtDate(comingMon)} – ${fmtDate(addDays(comingMon, 6))}) is forecast at `, h('b', {}, fmt.money(comingTotal)),
    ` ${ids.length === 1 ? `at ${ctx.loc(ids[0]).name}` : allStores ? `across all ${ids.length} locations` : `across the ${ids.length} selected locations`}`,
    comingChange !== null ? [', ', h('b', {}, fmt.signedPct(comingChange)), ` vs the same week last year${comingSame.length < ids.length ? ' for the stores open then' : ''}`] : null,
    '.',
    fyTotal !== null ? [` Fiscal ${fy.year} is on track to finish at `, h('b', {}, fmt.money(fyTotal)), ` over ${Math.round((daysBetween(fy.start, fy.end) + 1) / 7)} weeks`,
      fyChange !== null ? [', ', h('b', {}, fmt.signedPct(fyChange)), ` vs fiscal ${fy.year - 1} for the same stores over 52 weeks`] : null, '.'] : null);
  const node = h('div', {},
    comingTotal !== null ? takeaway : null,
    kpiGroups([{ tiles: tiles.filter(Boolean) }]),
    card('Week by day and store', weekSub, weekSelect, weekTable),
    hourly.el,
    card('Weekly net sales', `Actual and forecast, Monday–Sunday weeks, to ${fmtDateLong(lastDate)}${showBand ? ' · the shaded band is the range sales should land in 8 weeks out of 10' : ''}`, null, chartEl),
    card('Forecast vs actual', 'Closed weeks, each against the forecast loaded at its start', trackRows.length ? csvButton(() => trackTable) : null,
      trackRows.length ? trackTable.el : h('div', { class: 'muted small' }, `The first week to compare closes Sunday, ${fmtDateLong(addDays(trackFrom, 6))}.`)),
    h('div', { class: 'grid two' },
      card('Tourism by store', 'Extra sales when Los Angeles, Phoenix and San Diego schools are on break, beyond the normal seasonal curve. "Summer vs off-season" compares an average day from June 15 to August 15 with an average day in January, February, October and November; the weekday columns compare an average Monday–Thursday day with an average Friday–Sunday day.', csvButton(() => tourism), tourism.el),
      card('How accurate it is', 'Recent months held back and forecast, then compared with Toast. The benchmark is last year\u2019s same weekday scaled by recent growth.', null, accuracy.el)),
    (data.meta.windows || []).length ? card('Feeder-market school breaks in the forecast', 'Spring breaks and summer vacations in the visitor markets the model tracks', csvButton(() => windows), windows.el) : null,
    card('What moves daily sales', 'Effect on a day vs a normal day of the same weekday and season, learned from 2025–2026 Toast sales', [driverSeg, csvButton(() => driversRef.table)], driverHolder),
    h('div', { class: 'notice' },
      h('b', {}, 'How the forecast works. '),
      'One model across the stores learns each store’s weekday pattern and the seasonal curve from Toast daily net sales, then adds holidays, Lent (especially Fridays), rain and heat (NOAA, San Diego airport), local events and school breaks in the main visitor markets. Days after the next week use normal weather for the month. Menu price changes and new programs aren’t included. Through the day, each day is spread over its half-hours (hours, for days before Toast’s half-hours were recorded) the way the same weekday went around the same date last year (a holiday: the same holiday last year), because evenings move with daylight. ',
      run.made ? `Made ${fmtDateLong(run.made)}; ` : '',
      `forecast loaded through ${fmtDateLong(lastDate)}.`,
      run.note ? ` ${run.note}` : ''),
  );
  later(drawChart);
  return node;
}
