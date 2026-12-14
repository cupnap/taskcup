import { csvCell } from '../../core/csv';

const columns = ['key','project','title','description','type','status','statusCategory','priority',
  'createdAt','updatedAt','resolvedAt','dueDate','labels'] as const;
export const csvHeader = columns.join(',') + '\r\n';

type Cell = string | Date | null;
export type ExportCsvRow = Record<(typeof columns)[number],Cell>;

export function formatCsvRow(row: ExportCsvRow) {
  return columns.map(name => {
    const value = row[name];
    return csvCell(value instanceof Date ? value.toISOString() : value ?? '');
  }).join(',') + '\r\n';
}
