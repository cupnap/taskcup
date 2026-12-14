import type {AppLocale} from '@taskcup/shared';
import {ApiError} from '../../core';
import {chartHeight, drawChart} from './analytics-chart';
import {analyticsText} from './analytics-messages';
import {printLandscape, wrap, type Measure, type Paint} from './pdf-drawing';
import {formatRows, maxTableLines, printTable, tableHeight, type TableColumn} from './pdf-table';

export type AnalyticsFormat = 'png' | 'pdf';
export type AnalyticsLanguage = AppLocale;
export type AnalyticsCell = string | number | null | undefined;
export type AnalyticsChart = {
  kind: 'line' | 'bar' | 'pie' | 'stack';
  series: string[];
  values: (number | null)[][];
  categories?: string[];
};
export type AnalyticsSection = {
  title: string;
  columns: TableColumn[];
  rows: AnalyticsCell[][];
  chart?: AnalyticsChart;
  note?: string;
  column?: number;
};
export type AnalyticsDocument = {
  title: string;
  subtitle?: string;
  language: AnalyticsLanguage;
  columns?: number;
  sections: AnalyticsSection[];
};

const edge = 42;
const gap = 20;
const pageLimit = 40;
const pngLimit = 27_000;
const muted = '#46566d';
const titleFont = {size: 31, bold: true};
const sectionFont = {size: 22, bold: true};
const secondary = {size: 15, color: muted};
type Shape = (paint: Paint) => void;

function capture(shapes: Shape[], measure: Measure): Paint {
  return {
    measure,
    text(...args) { shapes.push(paint => paint.text(...args)); },
    rect(...args) { shapes.push(paint => paint.rect(...args)); },
    path(...args) { shapes.push(paint => paint.path(...args)); },
  };
}

function limit() {
  return new ApiError(422, 'EXPORT_FILE_LIMIT', 'This analytics export is too large. Narrow the report or dashboard sources.');
}

export function analyticsPages(document: AnalyticsDocument, format: AnalyticsFormat, measure: Measure) {
  if (document.sections.reduce((sum, section) => sum + section.rows.length, 0) > 10_000) throw limit();
  const {width, height} = printLandscape;
  const fullWidth = width - edge * 2;
  const bottom = (format === 'pdf' ? height : pngLimit) - edge;
  const number = new Intl.NumberFormat(document.language, {maximumFractionDigits: 3});
  const pages: {shapes: Shape[]; body: number; used: number; paint: Paint}[] = [];
  const addPage = (index: number) => {
    if (index >= pageLimit || index > 0 && format === 'png') throw limit();
    if (pages[index]) return pages[index];
    const shapes: Shape[] = [];
    const paint = capture(shapes, measure);
    let y = edge - 14;
    for (const line of wrap(document.title, fullWidth, titleFont, measure)) {
      y += 38;
      paint.text(edge, y, line, titleFont);
    }
    if (document.subtitle) {
      for (const line of wrap(document.subtitle, fullWidth, secondary, measure)) {
        y += 21;
        paint.text(edge, y, line, secondary);
      }
    }
    if (index) {
      y += 21;
      paint.text(edge, y, analyticsText(document.language, 'continued'), secondary);
    }
    const page = {shapes, paint, body: y + 24, used: y + 24};
    pages[index] = page;
    return page;
  };

  addPage(0);
  const columns = document.columns ?? 1;
  const laneWidth = (fullWidth - (columns - 1) * gap) / columns;
  for (let column = 0; column < columns; column++) {
    const x = edge + column * (laneWidth + gap);
    let index = 0;
    let page = addPage(index);
    let y = page.body;
    const next = () => {
      page.used = Math.max(page.used, y);
      page = addPage(++index);
      y = page.body;
    };

    for (const section of document.sections) {
      if ((section.column ?? 0) !== column) continue;
      const titles = wrap(section.title, laneWidth, sectionFont, measure);
      const chart = chartHeight(section.chart, laneWidth);
      const table = printTable(x, laneWidth, section.columns, measure);
      const minimumRows = section.rows.length ? table.headHeight + tableHeight(1) : 34;
      const titleHeight = titles.length * 30;
      const drawTitle = () => {
        for (const line of titles) {
          page.paint.text(x, y + 22, line, sectionFont);
          y += 30;
        }
      };
      const repeatTable = () => {
        next();
        drawTitle();
        y = table.head(page.paint, y);
      };
      // Keep the next heading, plot and first table line together when they fit on a fresh page.
      const firstBlock = titleHeight + chart + minimumRows;
      if (y + firstBlock > bottom && y > page.body) next();
      drawTitle();
      if (chart && section.chart) {
        drawChart(page.paint, section.chart, {x, width: laneWidth}, y, number);
        y += chart;
      }

      if (section.rows.length) {
        if (y + minimumRows > bottom) repeatTable();
        else y = table.head(page.paint, y);
        section.rows.forEach((cells, rowIndex) => {
          const row = table.cells(cells.map(value => typeof value === 'number' ? number.format(value) : value ?? '—'));
          const lines = formatRows(row);
          for (let first = 0; first < lines;) {
            if (maxTableLines(bottom - y) < 1) repeatTable();
            const available = maxTableLines(bottom - y);
            if (available < 1) throw limit();
            const count = Math.min(lines - first, available);
            y = table.draw(page.paint, y, row, first, count, rowIndex % 2 ? '#f5f8fc' : '#ffffff');
            first += count;
          }
        });
      } else {
        page.paint.text(x, y + 22, analyticsText(document.language, 'noData'), secondary);
        y += 34;
      }
      if (section.note) {
        for (const line of wrap(section.note, laneWidth, secondary, measure)) {
          if (y + 22 > bottom) {
            next();
            drawTitle();
          }
          y += 22;
          page.paint.text(x, y, line, secondary);
        }
      }
      y += 24;
    }
    page.used = Math.max(page.used, y);
  }
  return pages.map(page => ({
    height: format === 'pdf' ? height : Math.max(210, Math.ceil(page.used + edge)),
    draw(paint: Paint) {
      for (const shape of page.shapes) shape(paint);
    },
  }));
}
