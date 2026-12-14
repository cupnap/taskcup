import {createRegionalFormatters, localeDirection, documentToHtml, type ExportFormat, type QueryCell, type RichDocument} from '@taskcup/shared';
import {csvCell} from '../../core/csv';
import {csvValueLocale} from '../../core/regional-csv';
import {issuer} from '../../core/oauth-resources';
import {issueExportMessages, type IssueExportLanguage} from './issue-export-messages';
import {escapeXml, excelDocument, excelRow, paragraph, renderWordDocument, wordDocument} from './office';
import type {RegionalExport} from './regional';

export type ExportValue = QueryCell | Date;
export type ExportRow = Record<string, ExportValue>;
export type ExportColumn = {name: string; label?: string; date?: 'day' | 'time'};
export type ExportComment = {id: string; createdAt: string; author: string; body: string};
export type ExportAttachment = {id: string; name: string; size: number; author: string; createdAt: string};
export type RowDocument = {
  description?: RichDocument; mentionName?: (id: string) => string | undefined;
  comments?: ExportComment[]; attachments?: ExportAttachment[];
};
type Serialiser = {
  start: string;
  row: (row: ExportRow, detail?: RowDocument) => string;
  end: string;
  package?: typeof excelDocument;
};

const styles = `
:root{font:16px/1.5 system-ui,sans-serif;color-scheme:light dark}
body{margin:clamp(1rem,4vw,3rem) auto;padding:0 1rem;max-width:85rem;overflow-wrap:anywhere}
h1{font-size:1.6rem} h2{font-size:1.2rem}
table{border-collapse:collapse;width:100%}
td,th{border:1px solid currentColor;border-color:color-mix(in srgb,currentColor 30%,transparent);padding:.4rem .65rem;text-align:start;vertical-align:top;white-space:pre-wrap}
dl{margin:0}dt{font-weight:650}dd{margin:0 0 .35rem;white-space:pre-wrap}
td.key{width:1%;white-space:nowrap}
dd>:first-child{margin-block-start:0}
dd>:last-child{margin-block-end:0}
@media (min-width:38rem){
  dl{display:grid;grid-template-columns:10rem minmax(0,1fr);gap:.35rem 1rem}
  dd{margin:0}
}
section{padding-block:1rem;border-top:1px solid currentColor;border-color:color-mix(in srgb,currentColor 30%,transparent)}
pre{white-space:pre-wrap}
.table{overflow-x:auto}
@media print{
  :root{color-scheme:light;color:#000}body{margin:0;padding:0;max-width:none;font-size:10pt}
  .table{overflow:visible}thead{display:table-header-group}tr,h2,dt{break-inside:avoid}
  h2,dt{break-after:avoid}a{color:inherit}
}`;
const xml = '<?xml version="1.0" encoding="UTF-8"?>';

export function localValues(language: string, timeZone: string, formats?: RegionalExport['formats']) {
  const {date: stamp, dateOnly: day} = createRegionalFormatters(language, timeZone, formats);
  const number = new Intl.NumberFormat(language);
  return (value: ExportValue | undefined, date?: ExportColumn['date']) => {
    if (value == null) return '';
    if (value instanceof Date) return stamp(value);
    if (typeof value === 'number') return number.format(value);
    if (Array.isArray(value)) return value.join(', ');
    return date === 'day' && /^\d{4}-\d{2}-\d{2}$/u.test(value) ? day(value) : value;
  };
}

export const hasValue = (value: ExportValue | undefined) =>
  value != null && value !== '' && !(Array.isArray(value) && value.length === 0);

const plainValue = (value: ExportValue | undefined): string | number | null =>
  Array.isArray(value) ? value.join(', ') : value instanceof Date ? value.toISOString() : value ?? null;

export function serializeExport(format: ExportFormat, columns: readonly ExportColumn[], language: IssueExportLanguage,
  timeZone: string, scope: 'full' | 'partial', issue?: {key: string; title: string}, rowsBefore = 0,
  region?: RegionalExport): Serialiser {
  const {title, partial, empty} = issueExportMessages(language);
  const heading = issue ? issue.key + ' · ' + issue.title : title;
  const label = ({name, label}: ExportColumn) => label ?? name;
  const locale = region?.locale ?? language;
  const local = localValues(format.endsWith('csv') ? csvValueLocale(locale) : locale, region?.zone ?? timeZone, region?.formats);
  const keyLink = (row: ExportRow) => row.key ? issuer() + '/browse/' + encodeURIComponent(String(row.key)) : issuer();
  const values = (row: ExportRow) => columns.map(column => ([column, row[column.name]] as const));
  switch (format) {
    case 'csv':
    case 'excel-csv': {
      const line = (cells: readonly string[]) => cells.map(csvCell).join(',') + '\r\n';
      return {
        start: '\uFEFF' + line(columns.map(label)),
        row: row => line(values(row).map(([col, value]) => local(value, col.date))),
        end: '',
      };
    }
    case 'json': {
      let separator = rowsBefore ? ',' : '';
      return {
        start: '{"scope":' + JSON.stringify(scope) + ',"issues":[',
        row: row => {
          const item = separator + JSON.stringify(Object.fromEntries(values(row).map(([col, value]) => [col.name, value ?? null])));
          separator = ',';
          return item;
        },
        end: ']}\n',
      };
    }
    case 'xml': {
      const tags: Readonly<Record<string, string>> = {
        title: 'summary', author: 'reporter', createdAt: 'created', updatedAt: 'updated',
        resolvedAt: 'resolved', dueDate: 'due', securityLevel: 'security',
      };
      const entry = (tag: string, value: ExportValue | undefined) =>
        '<' + tag + '>' + escapeXml(String(plainValue(value) ?? '')) + '</' + tag + '>';
      return {
        start: xml + '<rss version="0.92" scope="' + scope + '"><channel>'
          + entry('title', heading) + entry('link', issuer()) + entry('description', scope === 'partial' ? partial : heading),
        row: (row, detail) => {
          const fields: string[] = [];
          const custom: string[] = [];
          for (const [col, value] of values(row)) {
            if (col.name.startsWith('cf[')) {
              if (value == null) continue;
              const entries = Array.isArray(value) ? value : [value];
              custom.push('<customfield id="' + escapeXml(col.name.slice(3, -1)) + '">'
                + entry('customfieldname', label(col)) + '<customfieldvalues>'
                + entries.map(item => entry('customfieldvalue', item)).join('') + '</customfieldvalues></customfield>');
            } else if (col.name === 'comments') {
              fields.push('<comments>' + (detail?.comments ?? []).map(comment =>
                '<comment id="' + escapeXml(comment.id) + '" author="' + escapeXml(comment.author)
                + '" created="' + escapeXml(comment.createdAt) + '">' + escapeXml(comment.body) + '</comment>').join('') + '</comments>');
            } else if (col.name === 'attachments' && Array.isArray(row.attachmentNames)) {
              continue;
            } else if (col.name === 'attachmentNames') {
              const path = issuer() + '/api/issues/' + encodeURIComponent(String(row.key)) + '/attachments/';
              fields.push('<attachments>' + (detail?.attachments ?? []).map(file =>
                '<attachment id="' + escapeXml(file.id) + '" name="' + escapeXml(file.name) + '" size="' + file.size
                + '" author="' + escapeXml(file.author) + '" created="' + escapeXml(file.createdAt)
                + '" url="' + escapeXml(path + file.id) + '"/>').join('') + '</attachments>');
            } else if (Array.isArray(value)) {
              const itemTag = col.name === 'labels' ? 'label' : 'value';
              fields.push('<' + col.name + '>' + value.map(item => entry(itemTag, item)).join('') + '</' + col.name + '>');
            } else if (/^[a-z][a-z0-9]*$/iu.test(col.name)) {
              fields.push(entry(Object.hasOwn(tags, col.name) ? tags[col.name]! : col.name, value));
            }
          }
          return '<item>' + entry('title', [row.key, row.title].filter(Boolean).join(' · ')) + entry('link', keyLink(row))
            + fields.join('') + (custom.length ? '<customfields>' + custom.join('') + '</customfields>' : '') + '</item>\n';
        },
        end: '</channel></rss>\n',
      };
    }
    case 'rss':
    case 'rss-comments': {
      return {
        start: xml + '<rss version="2.0"><channel><title>' + escapeXml(heading) + '</title><link>' + escapeXml(issuer())
          + '</link><description>' + escapeXml(scope === 'partial' ? partial : heading) + '</description>',
        row: (row, detail) => {
          const url = keyLink(row);
          const link = escapeXml(url);
          if (format === 'rss-comments') return (detail?.comments ?? []).map(comment =>
            '<item><title>' + escapeXml([row.key, row.title, comment.author].filter(Boolean).join(' · ')) + '</title>'
            + '<link>' + link + '</link><guid isPermaLink="false">' + escapeXml(url + '#' + comment.id)
            + '</guid><description>' + escapeXml(comment.body) + '</description><pubDate>' + new Date(comment.createdAt).toUTCString()
            + '</pubDate></item>\n').join('');
          return '<item><title>' + escapeXml(String(row.key ?? '') + ' · ' + String(row.title ?? '')) + '</title><link>' + link
            + '</link><guid>' + link + '</guid><description>' + escapeXml(local(row.description)) + '</description>'
            + (row.createdAt instanceof Date ? '<pubDate>' + row.createdAt.toUTCString() + '</pubDate>' : '') + '</item>\n';
        },
        end: '</channel></rss>',
      };
    }
    case 'xlsx':
      return {
        start: excelDocument.start + excelRow(columns.map(label)),
        row: row => excelRow(values(row).map(([, value]) => plainValue(value))),
        end: excelDocument.end,
        package: excelDocument,
      };
    case 'docx':
      return {
        start: wordDocument.start + paragraph(heading, true) + (scope === 'partial' ? paragraph(partial) : ''),
        row: (row, detail) => (issue ? '' : paragraph([row.key, row.title].filter(Boolean).join(' · '), true))
          + values(row).filter(([col, value]) => !['key', 'title'].includes(col.name) && hasValue(value))
            .map(([col, value]) => col.name === 'description' && detail?.description
              ? paragraph(label(col), true) + renderWordDocument(detail.description, {language, mentionName: detail.mentionName})
              : paragraph(label(col) + ' — ' + local(value, col.date))).join(''),
        end: wordDocument.end,
        package: wordDocument,
      };
    default: {
      const detailed = format === 'print-details';
      let hasRows = rowsBefore > 0;
      const table = '<div class="table"><table><thead><tr>' + columns.map(col => '<th scope="col">' + escapeXml(label(col)) + '</th>').join('')
        + '</tr></thead><tbody>';
      return {
        start: '<!doctype html><html lang="' + language + '" dir="' + localeDirection(language) + '"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
          + '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
          + '<title>' + escapeXml(heading) + '</title><style>' + styles
          + (format === 'print-list' ? '@page{size:landscape}' : '') + '</style></head><body><main><h1>'
          + escapeXml(heading) + '</h1>' + (scope === 'partial' ? '<p>' + escapeXml(partial) + '</p>' : '') + (detailed ? '' : table),
        row: (row, detail) => {
          hasRows = true;
          return detailed ? '<section>' + (issue ? '' : '<h2><a href="' + escapeXml(keyLink(row)) + '">'
            + escapeXml([row.key, row.title].filter(Boolean).join(' · ')) + '</a></h2>')
            + '<dl>' + values(row).flatMap(([col, value]) => {
              if (!hasValue(value) || ['key', 'title'].includes(col.name)) return [];
              const content = col.name === 'description' && detail?.description
                ? documentToHtml(detail.description, {language, mentionName: detail.mentionName, mail: true, origin: issuer()})
                : escapeXml(local(value, col.date));
              return '<dt>' + escapeXml(label(col)) + '</dt><dd>' + content + '</dd>';
            }).join('') + '</dl></section>'
          : '<tr>' + values(row).map(([col, value]) => {
            const text = escapeXml(local(value, col.date));
            if (col.name !== 'key') return '<td>' + text + '</td>';
            const cell = text.length <= 20 ? '<td class="key">' : '<td>';
            return cell + '<a href="' + escapeXml(keyLink(row)) + '">' + text + '</a></td>';
          }).join('') + '</tr>\n';
        },
        get end() {
          const tableEnd = detailed ? '' : '</tbody></table></div>';
          return tableEnd + (hasRows ? '' : '<p>' + escapeXml(empty) + '</p>') + '</main></body></html>';
        },
      };
    }
  }
}
