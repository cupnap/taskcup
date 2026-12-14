import {wrap, type Measure, type Paint} from './pdf-drawing';

export type TableColumn = {label: string; weight?: number; singleLine?: boolean};
export type TableRow = string[][];
export type Table = ReturnType<typeof printTable>;
export const formatRows = (row: TableRow) => Math.max(1, ...row.map(lines => lines.length));
export const maxTableLines = (height: number) => Math.floor((height - 12) / 21);
export const tableHeight = (lines: number) => lines * 21 + 12;

export function printTable(x: number, width: number, columns: readonly TableColumn[], measure: Measure) {
  const weight = columns.reduce((total, column) => total + (column.weight ?? 1), 0);
  const widths = columns.map(column => width * (column.weight ?? 1) / weight);
  const fonts = widths.map(w => Math.min(15, w * 0.72));
  const insets = widths.map(w => Math.min(9, w * 0.15));
  const innerWidth = (index: number) => widths[index]! - 2 * insets[index]!;
  const cells = (values: readonly string[], header = false) => columns.map(({singleLine}, index) => {
    const value = values[index] ?? '';
    return singleLine && !header ? [value] : wrap(value, innerWidth(index), {size: fonts[index]!, bold: header}, measure);
  });
  const head = cells(columns.map(column => column.label), true);

  function draw(paint: Paint, y: number, row: TableRow, first: number, count: number, fill: string, header = false) {
    const height = tableHeight(count);
    let left = x;
    paint.rect(x, y, width, height, fill);
    for (const [index, group] of row.entries()) {
      const font = {size: fonts[index]!, bold: header};
      if (columns[index]?.singleLine && !header) {
        const actual = measure(group[0] ?? '', font);
        if (actual > innerWidth(index)) font.size *= innerWidth(index) / actual;
      }
      for (let line = 0; line < count && first + line < group.length; line++)
        paint.text(left + insets[index]!, y + (line + 1) * 21, group[first + line]!, font);
      left += widths[index]!;
    }
    paint.rect(x, y + height - 1, width, 1, '#d9e0e9');
    return y + height;
  }

  return {
    cells,
    draw,
    head: (paint: Paint, y: number) => draw(paint, y, head, 0, formatRows(head), '#e8eef6', true),
    headHeight: tableHeight(formatRows(head)),
  };
}
