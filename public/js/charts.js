// Thin wrappers over Apache ECharts (Apache-2.0) that read colours from the
// CSS tokens, so light/dark mode and the location palette stay consistent.

const registry = new Set();

export function theme() {
  const cs = getComputedStyle(document.documentElement);
  const v = (n) => cs.getPropertyValue(n).trim();
  return {
    surface: v('--surface'),
    text: v('--text'),
    text2: v('--text-2'),
    muted: v('--muted'),
    grid: v('--grid'),
    axis: v('--axis'),
    compare: v('--compare'),
    accent: v('--accent'),
    series: [1, 2, 3, 4, 5, 6, 7, 8].map((i) => v(`--s${i}`)),
  };
}

function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
}

function mount(el, build) {
  const inst = window.echarts.init(el, null, { renderer: 'svg' });
  const entry = { inst, apply: () => inst.setOption(build(theme()), true) };
  entry.apply();
  registry.add(entry);
  return inst;
}

export function disposeCharts() {
  for (const e of registry) e.inst.dispose();
  registry.clear();
}

/** Dispose one chart, such as before drawing another in its place. */
export function disposeChart(inst) {
  if (!inst) return;
  for (const e of registry) if (e.inst === inst) registry.delete(e);
  inst.dispose();
}

export function rethemeCharts() {
  for (const e of registry) e.apply();
}

let resizeTimer;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => registry.forEach((e) => e.inst.resize()), 120);
});

function baseAxis(t) {
  return {
    axisLine: { lineStyle: { color: t.axis } },
    axisTick: { show: false },
    axisLabel: { color: t.muted, fontSize: 11, hideOverlap: true },
    splitLine: { show: false },
  };
}
function valueAxis(t, formatter) {
  return {
    type: 'value',
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: t.muted, fontSize: 11, formatter },
    splitLine: { lineStyle: { color: t.grid, width: 1 } },
  };
}
function tooltipBase(t) {
  return {
    backgroundColor: t.surface,
    borderColor: t.axis,
    borderWidth: 1,
    padding: [8, 10],
    textStyle: { color: t.text, fontSize: 12 },
    className: 'ec-tip',
    confine: true,
  };
}
// Legend keys mirror the mark: a short stroke for lines, a small box for bars.
function legend(t, show, bars = false) {
  return show
    ? { top: 0, left: 0, icon: 'roundRect', itemWidth: bars ? 10 : 14, itemHeight: bars ? 10 : 3, textStyle: { color: t.text2, fontSize: 12 } }
    : { show: false };
}

/**
 * Line chart with crosshair tooltip.
 * series: [{ name, data: number[], colorIndex?: number, color?: 'compare', dashed?: bool, labels?: string[] }]
 * `labels` lets a comparison series show its own dates in the tooltip.
 */
/** Room above the plot for the legend, which wraps onto more lines on narrow screens. */
function legendTop(el, series) {
  if (series.length < 2) return 12;
  const chars = series.reduce((n, s) => n + String(s.name).length + 5, 0);
  const lines = Math.max(1, Math.ceil((chars * 7) / Math.max(200, (el.clientWidth || 600) - 24)));
  return 14 + lines * 20;
}

/**
 * `band` ({ name, lo, hi, colorIndex }) shades a range behind the lines, such as
 * a forecast's 80% range; `mark` ({ index, label }) draws a dashed line at one
 * category, such as today's week.
 */
export function lineChart(el, { categories, series, format = (v) => v, axisFormat, area = false, zeroBased = true, band = null, mark = null }) {
  return mount(el, (t) => {
    const colorOf = (s) => (s.color === 'compare' ? t.compare : t.series[(s.colorIndex ?? 0) % 8]);
    const bandColor = band ? t.series[(band.colorIndex ?? 0) % 8] : null;
    return {
      animationDuration: 300,
      grid: { left: 8, right: 16, top: legendTop(el, series), bottom: 8, containLabel: true },
      legend: legend(t, series.length > 1),
      tooltip: {
        ...tooltipBase(t),
        trigger: 'axis',
        axisPointer: { type: 'line', lineStyle: { color: t.axis, width: 1 } },
        formatter: (params) => {
          const idx = params[0]?.dataIndex ?? 0;
          const rows = params
            .filter((p) => p.seriesIndex < series.length)
            .map((p) => {
              const s = series[p.seriesIndex];
              const lbl = s.labels?.[idx] ? ` · ${s.labels[idx]}` : '';
              return `<div class="row"><span><span class="key" style="background:${colorOf(s)}"></span>${escapeHtml(s.name)}<span style="color:${t.muted}">${escapeHtml(lbl)}</span></span><b>${escapeHtml(format(p.value))}</b></div>`;
            })
            .join('');
          const range = band && band.lo[idx] !== null && band.lo[idx] !== undefined
            ? `<div class="row"><span><span class="key" style="background:${bandColor};opacity:.4"></span>${escapeHtml(band.name)}</span><b>${escapeHtml(format(band.lo[idx]))} – ${escapeHtml(format(band.hi[idx]))}</b></div>`
            : '';
          return `<div style="color:${t.text2};margin-bottom:4px">${escapeHtml(categories[idx])}</div>${rows}${range}`;
        },
      },
      xAxis: { type: 'category', data: categories, boundaryGap: false, ...baseAxis(t) },
      // Rates (labor %, avg check...) read better zoomed to their range.
      yAxis: { ...valueAxis(t, axisFormat || format), scale: !zeroBased },
      series: [...series.map((s, i) => ({
        name: s.name,
        type: 'line',
        data: s.data,
        // Points with no neighbour on either side (a single week, a gap) get a
        // dot; otherwise the line alone carries them.
        showSymbol: true,
        symbol: 'circle',
        symbolSize: (v, p) => {
          const i = p.dataIndex;
          const has = (j) => s.data[j] !== null && s.data[j] !== undefined;
          return has(i) && !has(i - 1) && !has(i + 1) ? 8 : 0;
        },
        lineStyle: { width: 2, type: s.dashed ? [5, 4] : 'solid', color: colorOf(s) },
        itemStyle: { color: colorOf(s), borderColor: t.surface, borderWidth: 2 },
        areaStyle: area && !s.dashed ? { color: colorOf(s), opacity: 0.08 } : undefined,
        emphasis: { focus: 'none', scale: true },
        z: s.dashed ? 1 : 2,
        connectNulls: false,
        ...(mark && i === 0 ? { markLine: { silent: true, symbol: 'none', label: { formatter: mark.label, color: t.muted, fontSize: 11 }, lineStyle: { color: t.axis, type: [2, 3] }, data: [{ xAxis: mark.index }] } } : {}),
      })),
      // The band: an invisible lower edge, then the range stacked on it.
      ...(band ? [
        { type: 'line', data: band.lo, stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, silent: true, z: 0, tooltip: { show: false } },
        { type: 'line', data: band.hi.map((v, j) => (v === null || band.lo[j] === null ? null : v - band.lo[j])), stack: 'band', symbol: 'none', lineStyle: { opacity: 0 }, areaStyle: { color: bandColor, opacity: 0.16 }, silent: true, z: 0, tooltip: { show: false } },
      ] : [])],
    };
  });
}

/**
 * Bar chart (vertical or horizontal), grouped or stacked.
 * series: [{ name, data, colorIndex?, color?: 'compare' }]
 */
export function barChart(el, { categories, series, format = (v) => v, axisFormat, horizontal = false, stack = false, max }) {
  return mount(el, (t) => {
    const colorOf = (s) => (s.color === 'compare' ? t.compare : t.series[(s.colorIndex ?? 0) % 8]);
    const cat = { type: 'category', data: categories, ...baseAxis(t), inverse: horizontal };
    if (horizontal) cat.axisLabel = { ...cat.axisLabel, color: t.text2, width: 150, overflow: 'truncate' };
    const val = { ...valueAxis(t, axisFormat || format), max };
    return {
      animationDuration: 300,
      grid: { left: 8, right: 16, top: legendTop(el, series), bottom: 8, containLabel: true },
      legend: legend(t, series.length > 1, true),
      tooltip: {
        ...tooltipBase(t),
        trigger: 'axis',
        axisPointer: { type: 'shadow', shadowStyle: { color: t.grid, opacity: 0.4 } },
        formatter: (params) => {
          const idx = params[0]?.dataIndex ?? 0;
          const rows = params
            .map((p) => {
              const s = series[p.seriesIndex];
              return `<div class="row"><span><span class="key" style="background:${colorOf(s)}"></span>${escapeHtml(s.name)}</span><b>${escapeHtml(format(p.value))}</b></div>`;
            })
            .join('');
          return `<div style="color:${t.text2};margin-bottom:4px">${escapeHtml(categories[idx])}</div>${rows}`;
        },
      },
      xAxis: horizontal ? val : cat,
      yAxis: horizontal ? cat : val,
      series: series.map((s, i) => ({
        name: s.name,
        type: 'bar',
        data: s.data,
        stack: stack ? 'total' : undefined,
        barMaxWidth: 28,
        barGap: '10%',
        itemStyle: {
          color: colorOf(s),
          borderRadius: stack && i < series.length - 1 ? 0 : horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
          borderColor: stack ? t.surface : undefined,
          borderWidth: stack ? 1 : 0,
        },
        emphasis: { itemStyle: { opacity: 0.85 } },
      })),
    };
  });
}
