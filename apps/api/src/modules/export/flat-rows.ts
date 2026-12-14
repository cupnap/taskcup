import {createInterface} from 'node:readline';
import {exportWriter, temporaryExport} from './files';
import type {ExportColumn, ExportRow, ExportValue} from './formats';

type StoredRow = Record<string, Exclude<ExportValue, Date> | {timestamp: number}>;

// All-fields spreadsheet exports need the longest list width before writing
// their headers. Keep the first pass on disk so the result size does not set heap usage.
export async function flattenedRows<T>(
  rows: AsyncIterable<ExportRow[]>, columns: readonly ExportColumn[],
  render: (layout: ExportColumn[], rows: AsyncIterable<ExportRow>) => Promise<T>,
): Promise<T> {
  const staged = await temporaryExport();
  try {
    const write = exportWriter(staged);
    const widths = new Map<string, number>();
    for await (const batch of rows) {
      for (const row of batch) {
        const record = Object.fromEntries(Object.entries(row).map(([key, value]) => {
          if (Array.isArray(value)) widths.set(key, Math.max(value.length, widths.get(key) ?? 1));
          return [key, value instanceof Date ? {timestamp: value.getTime()} : value];
        }));
        await write(JSON.stringify(record) + '\n');
      }
    }
    const layout = columns.flatMap(column => Array.from({length: widths.get(column.name) ?? 1}, (_, index) => ({
      source: column.name, index,
      output: {...column, name: column.name + ':' + index, label: column.label ?? column.name},
    })));
    async function* replay() {
      const stream = staged.createReadStream({start: 0, encoding: 'utf8'});
      const lines = createInterface({input: stream, crlfDelay: Infinity});
      try {
        for await (const line of lines) {
          const record = JSON.parse(line) as StoredRow;
          yield Object.fromEntries(layout.map(({source, index, output}) => {
            const value = record[source];
            if (Array.isArray(value)) return [output.name, value[index] ?? null];
            if (value && typeof value === 'object') return [output.name, index === 0 ? new Date(value.timestamp) : null];
            return [output.name, index === 0 ? value ?? null : null];
          }));
        }
      } finally {
        lines.close();
        stream.destroy();
      }
    }
    return await render(layout.map(({output}) => output), replay());
  } finally {
    await staged.close();
  }
}
