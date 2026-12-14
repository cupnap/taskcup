import {hasValue, localValues, type ExportColumn, type ExportRow} from './formats';
import {issueExportMessages, type IssueExportLanguage} from './issue-export-messages';
import {abandonedPdf, printLandscape, printPortrait, wrap, writePdf, type PdfPage} from './pdf-drawing';
import {formatRows, maxTableLines, printTable, type Table} from './pdf-table';

type IssuePdf = {
  columns: readonly ExportColumn[];
  rows: AsyncIterable<ExportRow>;
  language: IssueExportLanguage;
  timeZone: string;
  scope: 'full' | 'partial';
  detailed: boolean;
  issue?: {key: string; title: string};
};

const margin = 44;
const heading = {size: 28, bold: true};
const subheading = {size: 20, bold: true};
const body = {size: 15};
const labelFont = {size: 15, bold: true};
const fieldGap = 23;

const label = (column: ExportColumn) => column.label ?? column.name;
const issueName = (row: ExportRow) => [row.key, row.title].filter(Boolean).join(' · ');

function columnBands(columns: readonly ExportColumn[]) {
  if (columns.length <= 10) return [columns];
  const context = columns.filter(column => column.name === 'key');
  const fields = columns.filter(column => column.name !== 'key');
  const width = 10 - context.length;
  return Array.from({length: Math.ceil(fields.length / width)},
    (_, index) => [...context, ...fields.slice(index * width, (index + 1) * width)]);
}

function placePage({paint, next}: PdfPage, input: IssuePdf, title: string, dimensions: typeof printPortrait) {
  const words = issueExportMessages(input.language);
  const width = dimensions.width - margin * 2;
  const bottom = dimensions.height - margin;
  let cursor = margin;
  let pages = 0;
  const addText = (x: number, value: string, font: typeof body, maxWidth = width) => {
    for (const line of wrap(value, maxWidth, font, paint.measure)) {
      cursor += font.size + 6;
      paint.text(x, cursor, line, font);
    }
  };
  return {
    bottom, width, addText,
    get y() { return cursor; },
    set y(value: number) { cursor = value; },
    async page() {
      await next();
      cursor = margin;
      addText(margin, title, heading);
      if (pages) addText(margin, words.continued, body);
      else if (input.scope === 'partial') addText(margin, words.partial, body);
      pages++;
      cursor += 18;
    },
  };
}

type PageLayout = ReturnType<typeof placePage>;

async function renderListBand(page: PdfPage, layout: PageLayout, columns: readonly ExportColumn[], rows: AsyncIterable<ExportRow>,
  format: ReturnType<typeof localValues>, empty: string, signal?: AbortSignal) {
  const table = printTable(margin, layout.width, columns.map(column => ({
    label: label(column), weight: column.name === 'title' ? 2.5 : 1, singleLine: column.name === 'key',
  })), page.paint.measure);
  const head = async () => {
    await layout.page();
    layout.y = table.head(page.paint, layout.y);
  };
  await head();
  let index = 0;
  for await (const row of rows) {
    if (signal?.aborted) throw abandonedPdf();
    const cells = table.cells(columns.map(column => format(row[column.name], column.date)));
    await drawTableRow(page, layout, table, cells, head, index++ % 2 ? '#f5f8fc' : '#ffffff');
  }
  if (!index) layout.addText(margin, empty, body);
}

async function drawTableRow(page: PdfPage, layout: PageLayout, table: Table, cells: ReturnType<Table['cells']>,
  head: () => Promise<void>, fill: string) {
  const total = formatRows(cells);
  for (let first = 0; first < total;) {
    if (maxTableLines(layout.bottom - layout.y) < 1) await head();
    const available = Math.max(1, maxTableLines(layout.bottom - layout.y));
    const count = Math.min(total - first, available);
    layout.y = table.draw(page.paint, layout.y, cells, first, count, fill);
    first += count;
  }
}

async function drawDetails(page: PdfPage, layout: PageLayout, input: IssuePdf, format: ReturnType<typeof localValues>, signal?: AbortSignal) {
  await layout.page();
  const fieldWidth = 160;
  const valueX = margin + fieldWidth + fieldGap;
  const valueWidth = layout.width - fieldWidth - fieldGap;
  let count = 0;
  for await (const values of input.rows) {
    if (signal?.aborted) throw abandonedPdf();
    if (!input.issue) {
      const lines = wrap(issueName(values), layout.width, subheading, page.paint.measure);
      if (layout.y + lines.length * 26 + 48 > layout.bottom) await layout.page();
      layout.addText(margin, issueName(values), subheading);
      layout.y += 9;
    }
    for (const column of input.columns) {
      const value = values[column.name];
      if (!hasValue(value) || column.name === 'key' || column.name === 'title') continue;
      const headings = wrap(label(column), fieldWidth, labelFont, page.paint.measure);
      const text = column.name === 'comments' && Array.isArray(value) ? value.join('\n') : format(value, column.date);
      const lines = wrap(text, valueWidth, body, page.paint.measure);
      const length = Math.max(headings.length, lines.length);
      if (layout.y + 21 * Math.min(length, Math.max(headings.length, 2)) > layout.bottom) await layout.page();
      for (let index = 0; index < length; index++) {
        if (layout.y + 21 > layout.bottom) await layout.page();
        layout.y += 21;
        const name = headings[index];
        const line = lines[index];
        if (name) page.paint.text(margin, layout.y, name, labelFont);
        if (line) page.paint.text(valueX, layout.y, line, body);
      }
      layout.y += 8;
    }
    layout.y += 16;
    count++;
  }
  if (!count) layout.addText(margin, issueExportMessages(input.language).empty, body);
}

async function* iterable(rows: ExportRow[]) {
  yield* rows;
}

export function renderIssuePdf(input: IssuePdf, write: (bytes: Buffer) => Promise<void>, signal?: AbortSignal) {
  const words = issueExportMessages(input.language);
  const title = input.issue ? issueName(input.issue) : words.title;
  const size = input.detailed ? printPortrait : printLandscape;
  const format = localValues(input.language, input.timeZone);
  return writePdf(title, input.language, size, write, async page => {
    const layout = placePage(page, input, title, size);
    if (input.detailed) return drawDetails(page, layout, input, format, signal);
    const bands = columnBands(input.columns);
    if (bands.length === 1) return renderListBand(page, layout, bands[0]!, input.rows, format, words.empty, signal);
    const render = async (rows: ExportRow[]) => {
      for (const columns of bands)
        await renderListBand(page, layout, columns, iterable(rows), format, words.empty, signal);
    };
    let batch: ExportRow[] = [];
    let drawn = false;
    for await (const row of input.rows) {
      batch.push(row);
      if (batch.length < 12) continue;
      await render(batch);
      batch = [];
      drawn = true;
    }
    if (batch.length || !drawn) await render(batch);
  }, signal);
}
