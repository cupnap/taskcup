import type {AnalyticsChart} from './analytics-layout';
import {compact, type Paint} from './pdf-drawing';

const colors = ['#2563eb', '#14846c', '#ae4f18', '#7957b5', '#b24169', '#276984', '#596931', '#6b606f'];
const palette = (index: number) => colors[index % colors.length]!;
const ticks = {size: 12, color: '#4b5768'};
const legendFont = {size: 13};
type Bounds = {x: number; width: number};

function drawPie(paint: Paint, chart: AnalyticsChart, {x, width}: Bounds, y: number) {
  const values = chart.values.map(row => Math.max(0, row[0] ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  const radius = Math.min(78, width * .22);
  const center = x + 14 + radius;
  const middle = y + 100;
  let start = -Math.PI / 2;
  const point = (angle: number) => `${center + Math.cos(angle) * radius} ${middle + Math.sin(angle) * radius}`;
  values.forEach((value, index) => {
    if (!value) return;
    const delta = 2 * Math.PI * value / total;
    const end = start + delta;
    const arc = (to: number, large: boolean) => `A${radius} ${radius} 0 ${Number(large)} 1 ${point(to)}`;
    const path = value === total ? arc(start + Math.PI, false) + ' ' + arc(end, false) : arc(end, delta > Math.PI);
    paint.path(`M${center} ${middle} L${point(start)} ${path} Z`, {fill: palette(index)});
    start = end;
  });
  const legendX = center + radius + 18;
  chart.series.slice(0, 8).forEach((name, index) => {
    const row = y + 30 + index * 21;
    paint.rect(legendX, row - 11, 12, 12, palette(index));
    paint.text(legendX + 18, row, compact(name, x + width - legendX - 24, legendFont, paint.measure), legendFont);
  });
}

const legendColumns = (width: number) => Math.min(4, Math.max(1, Math.floor(width / 150)));
const maxSeries = 24;

export function chartHeight(chart: AnalyticsChart | undefined, width: number) {
  if (!chart?.values.length || !chart.series.length) return 0;
  return chart.kind === 'pie' ? 199 : 190 + 21 * Math.ceil(Math.min(chart.series.length, maxSeries) / legendColumns(width));
}

function drawPlot(paint: Paint, chart: AnalyticsChart, {x, width}: Bounds, y: number, number: Intl.NumberFormat) {
  const max = Math.max(1, ...chart.values.map(row => chart.kind === 'stack'
    ? row.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : Math.max(0, ...row.map(value => value ?? 0))));
  const labelWidth = Math.min(width / 4, Math.max(40, paint.measure(number.format(max), ticks) + 9));
  const graph = {x: x + labelWidth, y: y + 18, width: width - labelWidth - 8, height: 139};
  const at = (value: number) => graph.y + graph.height - value / max * graph.height;
  const step = graph.width / chart.values.length;
  for (const value of [0, max / 2, max]) {
    const row = at(value);
    paint.rect(graph.x, row, graph.width, 1, '#d9e0e9');
    paint.text(graph.x - 8, row + 4, number.format(value), {...ticks, anchor: 'end'});
  }
  const series = chart.series.slice(0, maxSeries);
  if (chart.kind === 'line') {
    series.forEach((_, s) => {
      let previous = false;
      const points = chart.values.map((row, i) => {
        const value = row[s];
        if (value == null) {
          previous = false;
          return '';
        }
        const point = `${previous ? 'L' : 'M'}${graph.x + step * (i + .5)} ${at(value)}`;
        previous = true;
        return point;
      }).join(' ');
      if (points.trim()) paint.path(points, {stroke: palette(s), strokeWidth: 2.5});
      const firstValue = chart.values[0]?.[s];
      if (chart.values.length === 1 && firstValue != null)
        paint.rect(graph.x + step / 2 - 3, at(firstValue) - 3, 6, 6, palette(s));
    });
  } else {
    const stacked = chart.kind === 'stack';
    const groupWidth = Math.min(96, step * .9);
    const bar = stacked ? groupWidth : groupWidth / series.length;
    chart.values.forEach((row, index) => {
      let subtotal = 0;
      const start = graph.x + step * (index + .5) - groupWidth / 2;
      series.forEach((_, s) => {
        const value = row[s] ?? 0;
        if (value > 0) paint.rect(start + (stacked ? 0 : s * bar), at(subtotal + value), Math.max(.3, bar),
          Math.max(0, at(subtotal) - at(subtotal + value)), palette(s));
        if (stacked) subtotal += value;
      });
    });
  }

  const categories = chart.categories ?? [];
  const marks = Math.min(6, categories.length, Math.max(1, Math.floor(graph.width / 65)));
  for (let i = 0; i < marks; i++) {
    const index = marks === 1 ? 0 : Math.round(i * (chart.values.length - 1) / (marks - 1));
    const label = compact(categories[index] ?? '', graph.width / marks - 8, ticks, paint.measure);
    const anchor = marks === 1 || (i !== 0 && i !== marks - 1) ? 'middle' : i === 0 ? undefined : 'end';
    paint.text(graph.x + step * (index + .5), graph.y + graph.height + 17, label, {...ticks, anchor});
  }
  const columns = legendColumns(width);
  series.forEach((label, i) => {
    const left = x + i % columns * (width / columns);
    const row = y + 198 + Math.floor(i / columns) * 21;
    paint.rect(left, row - 11, 12, 12, palette(i));
    paint.text(left + 18, row, compact(label, width / columns - 22, legendFont, paint.measure), legendFont);
  });
}

export function drawChart(paint: Paint, chart: AnalyticsChart, bounds: Bounds, y: number, number: Intl.NumberFormat) {
  if (chart.kind === 'pie') drawPie(paint, chart, bounds, y);
  else drawPlot(paint, chart, bounds, y, number);
}
