import { useEffect, useRef } from 'react';
import { useText } from '../../i18n';

export type ChartRow = { position: number; label: string; values: (number | null)[]; band?: [number, number] };
export type ChartSeries = { label: string; mark: 'line' | 'step' | 'dashed' | 'bar' | 'area' | 'point'; endpoint?: boolean };
type ChartProps = {
  title: string;
  x: string;
  y: string;
  series: ChartSeries[];
  rows: ChartRow[];
  whole: boolean;
  bandLabel?: string;
  stackedBars?: boolean;
  markers?: readonly number[];
};

function multiple(max: number) {
  if (max === 0) return 1;
  const scale = 10 ** Math.floor(Math.log10(max / 4));
  return ([1, 2, 2.5, 5, 10].find(step => step * scale >= max / 4) ?? 10) * scale;
}

function shortText(ctx: Pick<CanvasRenderingContext2D, 'measureText'>, title: string, width: number) {
  if (ctx.measureText(title).width <= width) return title;
  const chars = Array.from(title);
  while (chars.length && ctx.measureText(chars.join('') + '…').width > width) chars.pop();
  return chars.join('') + '…';
}

export function chartTicks(
  rows: readonly ChartRow[],
  pointX: (index: number) => number,
  grouped: boolean,
  slot: number,
  ctx: Pick<CanvasRenderingContext2D, 'measureText'>,
) {
  const groupStride = grouped ? Math.ceil(72 / slot) : 1;
  const tickWidth = grouped ? Math.min(120, slot * groupStride - 8) : 62;
  const minGap = grouped ? Math.min(72, slot) : 58;
  let previous = -Infinity;
  const last = rows.length - 1;
  const ticks: {x: number; label: string}[] = [];
  const labels = new Set<string>();
  rows.forEach((row, index) => {
    const x = pointX(index);
    if (grouped && index !== last && index % groupStride !== 0) return;
    if (grouped && index === last && x - previous < tickWidth) return;
    if (!grouped && index !== last &&
        (x - previous < minGap || (index > 0 && pointX(last) - x < minGap))) return;
    if (!grouped && index === last && x - previous < minGap) return;
    const label = shortText(ctx, row.label, Math.max(18, tickWidth));
    if (!grouped && labels.has(label)) return;
    ticks.push({x, label});
    labels.add(label);
    previous = x;
  });
  return ticks;
}

function draw(
  canvas: HTMLCanvasElement,
  rows: ChartRow[],
  series: ChartSeries[],
  fmt: Intl.NumberFormat,
  whole: boolean,
  stackedBars: boolean,
  markers: readonly number[],
) {
  const { width, height } = canvas.getBoundingClientRect();
  if (!width || !height || !rows.length) return;
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const style = window.getComputedStyle(canvas);
  const color = (variable: string) => style.getPropertyValue(variable).trim();
  const colors = series.map((_, index) => color('--report-color-' + index % 7));
  const mode = series[0]?.mark;
  const grouped = mode === 'bar';
  const stacked = mode === 'area' || stackedBars;
  const maximum = rows.reduce((max, row) => {
    const values = row.values.map(value => value ?? 0);
    return Math.max(max, stacked ? values.reduce((sum, value) => sum + value, 0) : Math.max(...values, row.band?.[1] ?? 0));
  }, 0);
  const step = Math.max(whole ? 1 : 0, multiple(maximum));
  const ticks = Math.max(1, Math.ceil(maximum / step));
  const ceiling = ticks * step;
  ctx.scale(dpr, dpr);
  ctx.font = '12px ' + style.fontFamily;
  const left = Math.max(36, ctx.measureText(fmt.format(ceiling)).width + 13);
  const right = Math.max(left + 1, width - 15);
  const top = 12;
  const bottom = height - 30;
  const plotWidth = right - left;
  const slot = plotWidth / rows.length;
  const minPosition = markers.reduce((start, position) => Math.min(start, position), rows[0]!.position);
  const maxPosition = markers.reduce((end, position) => Math.max(end, position), rows.at(-1)!.position);
  const span = maxPosition - minPosition;
  const groupX = (index: number) => left + slot * (index + 0.5);
  const timeX = (position: number) =>
    span > 0 ? left + (position - minPosition) / span * plotWidth : (left + right) / 2;
  const pointX = (index: number) => grouped
    ? groupX(index)
    : timeX(rows[index]!.position);
  const pointY = (value: number) => bottom - value / ceiling * (bottom - top);

  ctx.textAlign = 'right';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = color('--muted');
  ctx.strokeStyle = color('--border');
  ctx.lineWidth = 1;
  for (let tick = 0; tick <= ticks; tick++) {
    const y = pointY(tick * step);
    ctx.beginPath();
    ctx.moveTo(left, y);
    ctx.lineTo(right, y);
    ctx.stroke();
    ctx.fillText(fmt.format(tick * step), left - 7, y);
  }

  if (markers.length) {
    ctx.strokeStyle = color('--muted');
    ctx.setLineDash([3, 4]);
    ctx.beginPath();
    for (const position of markers) {
      const x = timeX(position);
      ctx.moveTo(x, top);
      ctx.lineTo(x, bottom);
    }
    ctx.stroke();
    ctx.setLineDash([]);
  }

  const band = rows.flatMap((row,index) => row.band ? [{x:pointX(index), range:row.band}] : []);
  if (band.length) {
    ctx.fillStyle = colors[1]!;
    ctx.globalAlpha = 0.24;
    ctx.beginPath();
    for (const point of band) ctx.lineTo(point.x,pointY(point.range[1]));
    for (const point of band.reverse()) ctx.lineTo(point.x,pointY(point.range[0]));
    ctx.closePath();
    ctx.fill();
    ctx.globalAlpha = 1;
  }

  const base = rows.map(() => 0);
  for (const [index, item] of series.entries()) {
    ctx.strokeStyle = colors[index]!;
    ctx.fillStyle = colors[index]!;
    ctx.lineWidth = 2.25;
    ctx.lineJoin = 'round';
    const values = rows.map((row, rowIndex) => {
      const value = row.values[index];
      return value == null ? null : value + base[rowIndex]!;
    });
    if (item.mark === 'bar') {
      const groupSize = stackedBars ? 1 : series.length;
      const groupIndex = stackedBars ? 0 : index;
      const bar = Math.min(30, slot * 0.7 / groupSize);
      values.forEach((value, rowIndex) => {
        if (value === null) return;
        const y = pointY(value);
        const baseY = pointY(base[rowIndex]!);
        ctx.fillRect(groupX(rowIndex) + bar * (groupIndex - groupSize / 2) + 1, y, Math.max(1, bar - 2), baseY - y);
        if (stackedBars) base[rowIndex] = value;
      });
    } else if (item.mark === 'point') {
      values.forEach((value, rowIndex) => {
        if (value === null) return;
        ctx.beginPath();
        ctx.arc(pointX(rowIndex), pointY(value), 3.5, 0, Math.PI * 2);
        ctx.fill();
      });
    } else {
      ctx.setLineDash(item.mark === 'dashed' ? [5, 4] : []);
      ctx.beginPath();
      let lastObserved = -1;
      let observations = 0;
      values.forEach((value, rowIndex) => {
        if (value === null) return;
        lastObserved = rowIndex;
        observations++;
        const x = pointX(rowIndex);
        const previous = values[rowIndex - 1];
        if (previous == null) ctx.moveTo(x, pointY(value));
        else {
          if (item.mark === 'step') ctx.lineTo(x, pointY(previous));
          ctx.lineTo(x, pointY(value));
        }
      });
      ctx.stroke();
      ctx.setLineDash([]);
      if (stacked) {
        for (let i = rows.length - 1; i >= 0; i--) ctx.lineTo(pointX(i), pointY(base[i]!));
        ctx.closePath();
        ctx.globalAlpha = 0.28;
        ctx.fill();
        ctx.globalAlpha = 1;
        values.forEach((value, rowIndex) => { base[rowIndex] = value ?? base[rowIndex]!; });
      }
      if (lastObserved !== -1 && (item.endpoint || observations === 1)) {
        ctx.beginPath();
        ctx.arc(pointX(lastObserved), pointY(values[lastObserved]!), 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  ctx.fillStyle = color('--muted');
  ctx.textBaseline = 'top';
  ctx.textAlign = 'center';
  for (const {x, label} of chartTicks(rows, pointX, grouped, slot, ctx)) {
    const half = ctx.measureText(label).width / 2;
    ctx.fillText(label, Math.max(half, Math.min(width - half, x)), bottom + 9);
  }
}

export function Chart({ title, x, y, series, rows, whole, bandLabel, stackedBars = false, markers }: ChartProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const { t, locale } = useText();

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const formatter = new Intl.NumberFormat(locale, { maximumSignificantDigits: 5 });
    const render = () => draw(element, rows, series, formatter, whole, stackedBars, markers ?? []);
    const layout = new ResizeObserver(render);
    const theme = new MutationObserver(render);
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    layout.observe(element);
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    media.addEventListener('change', render);
    render();
    return () => {
      layout.disconnect();
      theme.disconnect();
      media.removeEventListener('change', render);
    };
  }, [rows, series, locale, whole, stackedBars, markers]);

  return (
    <figure className="report-chart">
      <div className="report-axis-y">{y}</div>
      <canvas ref={canvas} role="img" aria-label={title} aria-description={t('report.chartDescription')} />
      <div className="report-axis-x">{x}</div>
      <ul className="report-legend">
        {bandLabel && <li>
          <span aria-hidden="true" className="report-legend-mark mark-band" data-color={1} />{bandLabel}
        </li>}
        {series.map(({ label, mark }, index) => (
          <li key={index}>
            <span aria-hidden="true" className={'report-legend-mark mark-' + mark} data-color={index % 7} />
            {label}
          </li>
        ))}
      </ul>
    </figure>
  );
}
