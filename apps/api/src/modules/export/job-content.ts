import {promisify} from 'node:util';
import {gzip, gunzip} from 'node:zlib';
import {documentReferences, documentToText, type ExportFormat, type SearchExportInput} from '@taskcup/shared';
import type {ExportColumn, ExportRow, ExportValue, RowDocument} from './formats';
import type {ExportRecord} from './service';

const compress = promisify(gzip);
export const decompress = promisify(gunzip);
type StoredRow = Record<string, Exclude<ExportValue, Date> | {timestamp: number}>;
type StoredDocument = Omit<RowDocument, 'mentionName'> & {mentions?: Record<string, string>};
type StoredRecord = {row: StoredRow; document?: StoredDocument};

export const flatJobFormat = ({fields, format}: SearchExportInput) =>
  fields === 'all' && ['csv', 'excel-csv', 'xlsx'].includes(format);

export function stageRecords(records: ExportRecord[], format: ExportFormat) {
  const rich = format === 'docx' || format === 'print-details';
  const metadata = format === 'xml' || format === 'rss-comments';
  const raw = records.map(({row, document}) => {
    const description = rich && row.description ? document?.description : undefined;
    const values: StoredRow = {};
    for (const [key, value] of Object.entries(row)) {
      if (value == null || key === 'id' || (description && key === 'description') || (metadata && key === 'comments')) continue;
      values[key] = value instanceof Date ? {timestamp: value.getTime()} : value;
    }
    const references = description && documentReferences(description);
    const mentionName = document?.mentionName;
    const resolved = references && mentionName && Object.fromEntries(
      [...references.mentionIds, ...references.teamIds.map(id => 'team:' + id)].flatMap(id => {
        const name = mentionName(id);
        return name === undefined ? [] : [[id, name]];
      }),
    );
    const mentions = resolved && Object.keys(resolved).length ? resolved : undefined;
    const comments = metadata && document?.comments?.length ? document.comments : undefined;
    const attachments = format === 'xml' && document?.attachments?.length ? document.attachments : undefined;
    return {row: values, ...(description || comments || attachments ? {document: {description, comments, attachments, mentions}} : {})};
  });
  return compressPart(Buffer.from(JSON.stringify(raw)));
}

export const compressPart = (raw: Buffer) => compress(raw, {level: 1});

export async function readRecords(data: Buffer): Promise<ExportRecord[]> {
  const stored = JSON.parse((await decompress(data)).toString()) as StoredRecord[];
  return stored.map(({row, document}) => {
    const values = Object.fromEntries(Object.entries(row).map(([key, value]) => [
      key, value && typeof value === 'object' && 'timestamp' in value ? new Date(value.timestamp) : value,
    ]));
    if (!document) return {row: values};
    const mentionName = (id: string) => document.mentions?.[id];
    if (document.description) values.description = documentToText(document.description, {mentionName});
    return {row: values, document: {...document, mentionName}};
  });
}

export function listWidths(previous: Record<string, number>, records: ExportRecord[]) {
  const widths = {...previous};
  for (const {row} of records)
    for (const [name, value] of Object.entries(row))
      if (Array.isArray(value) && value.length > (widths[name] ?? 1)) widths[name] = value.length;
  return widths;
}

export function flatJobRecords(columns: ExportColumn[], records: ExportRecord[], widths: Record<string, number>) {
  return {
    columns: columns.flatMap(column => Array.from({length: widths[column.name] ?? 1}, (_, index) => ({
      ...column, name: column.name + ':' + index, label: column.label ?? column.name,
    }))),
    records: records.map(({row}) => {
      const flattened: ExportRow = {};
      for (const [name, value] of Object.entries(row)) {
        if (Array.isArray(value)) value.forEach((item, index) => { flattened[name + ':' + index] = item; });
        else if (value != null) flattened[name + ':0'] = value;
      }
      return {row: flattened};
    }),
  };
}
