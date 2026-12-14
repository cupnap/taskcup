import type {Locale} from '../../i18n';
import {buildTimelineLayout, formatTimelineTick, timelineHeaderHeight, timelineRowHeight, timelineTrackHeight, type QuarterLabel, type TimelineLayoutInput} from './calendar';

type Labels = {title: string; work: string; today: string; sprint: string; release: string; quarter: QuarterLabel};
const columnWidth = 300;
const titleHeight = 52;
const canvasAreaLimit = 16_000_000;
const canvasSideLimit = 16_000;

function clippedText(context: CanvasRenderingContext2D, value: string, x: number, y: number, width: number) {
  if (width <= 0) return;
  let label = value;
  if (context.measureText(label).width > width) {
    const chars = Array.from(value);
    let [lo, hi] = [0, chars.length];
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (context.measureText(chars.slice(0, mid).join('') + '…').width <= width) lo = mid;
      else hi = mid - 1;
    }
    label = chars.slice(0, lo).join('') + '…';
  }
  context.fillText(label, x, y, width);
}

export function timelineImage(input: TimelineLayoutInput, locale: Locale, labels: Labels, light = false) {
  const layout = buildTimelineLayout(input);
  const width = Math.ceil(layout.width + columnWidth);
  const height = Math.max(titleHeight + timelineHeaderHeight + timelineRowHeight, titleHeight + layout.height);
  const canvas = document.createElement('canvas');
  const scale = Math.min(2, Math.sqrt(canvasAreaLimit / (width * height)), canvasSideLimit / Math.max(width, height));
  canvas.width = Math.max(1, Math.floor(scale * width));
  canvas.height = Math.max(1, Math.floor(scale * height));
  const drawing = canvas.getContext('2d');
  if (!drawing) return Promise.reject(new Error('Canvas unavailable'));
  const context: CanvasRenderingContext2D = drawing;
  context.scale(scale, scale);

  const theme = getComputedStyle(document.documentElement);
  const color = (name: string, fallback: string) => light ? fallback : theme.getPropertyValue(name).trim() || fallback;
  const surface = color('--surface', '#fff');
  const soft = color('--soft', '#eef1f4');
  const text = color('--text', '#182029');
  const muted = color('--muted', '#5c6876');
  const border = color('--border', '#dbe0e6');
  const accent = color('--accent', '#145b49');
  const danger = color('--danger', '#a13432');

  function rect(x: number, y: number, w: number, h: number, fill: string) {
    context.fillStyle = fill;
    context.fillRect(x, y, w, h);
  }
  function line(points: readonly [number, number][], stroke: string, thickness = 1) {
    context.beginPath();
    context.lineWidth = thickness;
    context.strokeStyle = stroke;
    points.forEach(([x, y], index) => {
      if (index === 0) context.moveTo(x, y);
      else context.lineTo(x, y);
    });
    context.stroke();
  }
  function label(value: string, x: number, y: number, w: number, color = text, weight = 400, size = 13) {
    context.fillStyle = color;
    context.font = weight + ' ' + size + 'px sans-serif';
    context.textBaseline = 'middle';
    clippedText(context, value, x, y, w);
  }

  rect(0, 0, width, height, surface);
  label(labels.title, 16, titleHeight / 2, width - 32, text, 650, 20);
  context.translate(0, titleHeight);
  rect(0, 0, width, timelineHeaderHeight, soft);
  label(labels.work, 14, timelineHeaderHeight / 2, columnWidth - 28, text, 650);
  for (const tick of layout.ticks) {
    const x = columnWidth + tick.x;
    line([[x, 0], [x, layout.height]], border);
    label(formatTimelineTick(tick.date, input.scale, locale, labels.quarter), x + 10, timelineHeaderHeight / 2, tick.width - 20, muted, 600, 12);
  }
  line([[0, timelineHeaderHeight], [width, timelineHeaderHeight]], border);
  line([[columnWidth, 0], [columnWidth, layout.height]], border);

  for (const {sprint, y, bar} of layout.sprints) {
    const center = y + timelineTrackHeight / 2;
    label(labels.sprint + ' · ' + sprint.name, 14, center, columnWidth - 28, muted);
    rect(columnWidth + bar.x, center - 4, bar.width, 8, accent);
    line([[0, y + timelineTrackHeight], [width, y + timelineTrackHeight]], border);
  }
  const releaseLabels = new Set<number>();
  for (const {release, y, x} of layout.releases) {
    const center = y + timelineTrackHeight / 2;
    if (!releaseLabels.has(y)) {
      label(labels.release, 14, center, columnWidth - 28, muted);
      line([[0, y + timelineTrackHeight], [width, y + timelineTrackHeight]], border);
      releaseLabels.add(y);
    }
    const left = columnWidth + x;
    rect(left - 4, center - 5, 9, 9, release.released ? accent : muted);
    label(release.name, left + 10, center, Math.min(145, width - left - 15), muted, 500, 11);
  }
  for (const group of layout.groups) {
    rect(0, group.y, width, timelineTrackHeight, soft);
    label(group.label, 14, group.y + timelineTrackHeight / 2, columnWidth - 28, text, 650);
  }
  for (const {row, y, depth, bar} of layout.rows) {
    const center = y + timelineRowHeight / 2;
    const indent = 14 + Math.min(depth, 8) * 13;
    const progress = input.showProgress !== false && row.hierarchyLevel > 0 && row.progress.total
      ? row.progress.done + '/' + row.progress.total : '';
    line([[0, y + timelineRowHeight], [width, y + timelineRowHeight]], border);
    const title = (row.draft ? row.badge : row.key) + '  ' + row.title;
    label(title, indent, center, columnWidth - indent - (progress ? 56 : 14), text, row.hierarchyLevel > 0 ? 650 : 400);
    if (progress) label(progress, columnWidth - 47, center, 40, muted, 600, 11);
    if (bar) {
      const fill = row.barColor ?? row.color ?? (row.status === 'done' ? accent : row.status === 'in_progress' ? '#547bb0' : '#737e90');
      rect(columnWidth + bar.x, center - 8, bar.width, 16, fill);
      if (progress && row.progress.done) {
        const done = bar.width * row.progress.done / row.progress.total;
        rect(columnWidth + bar.x, center + 5, done, 3, '#fff');
      }
    }
  }
  if (layout.todayX !== null) {
    const x = columnWidth + layout.todayX;
    line([[x, timelineHeaderHeight - 6], [x, layout.height]], accent, 1.5);
    label(labels.today, x + 4, timelineHeaderHeight - 7, width - x - 8, accent, 700, 10);
  }
  for (const {points, conflict} of layout.dependencies) {
    const stroke = conflict ? danger : muted;
    line(points.map(([x, y]) => [x + columnWidth, y]), stroke, conflict ? 2 : 1.5);
    const [x, y] = points.at(-1)!;
    line([[x + columnWidth - 5, y - 4], [x + columnWidth, y], [x + columnWidth - 5, y + 4]], stroke, 1.5);
  }
  return new Promise<Blob>((resolve, reject) => canvas.toBlob(blob =>
    blob ? resolve(blob) : reject(new Error('PNG encoding failed')), 'image/png',
  ));
}

export function downloadTimelineImage(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
