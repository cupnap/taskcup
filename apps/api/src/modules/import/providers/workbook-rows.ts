import type {Element} from '@xmldom/xmldom';
import {ApiError} from '../../../core/errors';
import {invalidProvider,present,reference,split,text,timestamp,url,type Row} from './fields';
import {mondayFields} from './tabular';
import {contents,elements,richString} from './workbook-archive';

export type SheetRow = {line:number; cells:Map<number,string>};
export type IssueRow = {line:number; issue:Row};

function columnIndex(ref: string | null, fallback: number) {
  if (!ref) return fallback;
  const letters = /^([A-Z]{1,3})[1-9]\d{0,6}$/u.exec(ref)?.[1];
  if (!letters) throw invalidProvider();
  let value = 0;
  for (const letter of letters) value = value * 26 + letter.charCodeAt(0) - 64;
  if (value > 16_384) throw invalidProvider();
  return value - 1;
}

function storedCell(cell: Element, shared: (index:number)=>string|undefined) {
  const type = cell.getAttribute('t');
  if (type === 'inlineStr') return richString(elements(cell,'is')[0]);
  const value = contents(elements(cell,'v')[0]);
  if (type !== 's' || !value) return value;
  const resolved = /^\d+$/u.test(value) ? shared(Number(value)) : undefined;
  if (resolved === undefined) throw invalidProvider();
  return resolved;
}

export function sheetRows(sheet: Element, shared: string[]) {
  let line = 0;
  return elements(elements(sheet,'sheetData')[0],'row').map(row => {
    const parsed = readSheetRow(row,line,index => shared[index]);
    line = parsed.line;
    return parsed;
  });
}

// Rows without a number count as the next row, so they reach the same configured limit.
export function readSheetRow(row:Element,line:number,shared:(index:number)=>string|undefined,maxRows = 1_048_576):SheetRow {
  const value = row.getAttribute('r');
  if (value && (!/^[1-9]\d{0,6}$/u.test(value) || Number(value) <= line || Number(value) > 1_048_576)) throw invalidProvider();
  const cells = new Map<number,string>();
  let column = -1;
  for (const cell of elements(row,'c')) {
    column = columnIndex(cell.getAttribute('r'),column + 1);
    const value = storedCell(cell,shared);
    if (value) cells.set(column,value);
  }
  const next = value ? Number(value) : line+1;
  if (next > maxRows) throw new ApiError(413,'IMPORT_PARSE_LIMIT','The worksheet exceeds the configured row limit');
  return {line:next,cells};
}

type Columns = Map<string,number>;
const headerText = (value: string) => value.trim().toLowerCase();
const nameColumns = ['name','item name','item'];
const dueColumns = new Set(['due date','date']);

function header(row: SheetRow): Columns {
  return new Map(Array.from(row.cells,([index,value]) => [headerText(value),index]));
}

function presentName(columns: Columns) {
  return nameColumns.some(name => columns.has(name));
}

function first(row: SheetRow, columns: Columns, names: string[]) {
  for (const name of names) {
    const index = columns.get(name);
    const value = index === undefined ? undefined : text(row.cells.get(index));
    if (value !== undefined) return value;
  }
}

function excelTimestamp(value: string | undefined, date1904: boolean) {
  if (!value || !/^\d{1,7}(?:\.\d+)?$/u.test(value)) return undefined;
  const day = Number(value);
  if (!date1904 && day === 60) return undefined;
  const base = date1904 ? Date.UTC(1904,0,1) : Date.UTC(1899,11,day < 60 ? 31 : 30);
  const date = new Date(base+Math.round(day * 86_400_000));
  if (Number.isFinite(date.valueOf()) && date.getUTCFullYear() <= 9999) return date.toISOString();
}

export function boardRows(rows: SheetRow[], date1904: boolean, fallbackNamespace: string) {
  const converter = new BoardRows(date1904,fallbackNamespace);
  const result = rows.flatMap((row,index) => converter.read(row,rows[index+1]));
  converter.complete();
  return result;
}

export class BoardRows {
  private columns:Columns|undefined;

  constructor(private readonly date1904:boolean,private readonly fallbackNamespace:string) {}

  read(row:SheetRow,next?:SheetRow):IssueRow[] {
    const columns = this.columns;
    const rowHeader = header(row);
    if (presentName(rowHeader) && (!columns || sameColumns(columns,rowHeader))) {
      this.columns = rowHeader;
      return [];
    }
    if (!columns || !row.cells.size) return [];
    // The workbook places a named group row immediately before a repeated header.
    if (row.cells.size === 1 && next && sameColumns(columns,header(next))) return [];
    const read = (...names: string[]) => {
      const value = first(row,columns,names);
      if (names.every(name => dueColumns.has(name))) return excelTimestamp(value,this.date1904)?.slice(0,10) ?? value;
      return value;
    };
    const issue = present(mondayFields(read));
    if (!issue.title) return [];
    const children = split(read('subitems'));
    if (children.length && !issue.sourceId) issue.sourceId = this.fallbackNamespace+':'+row.line;
    return [{line:row.line,issue},...children.map((title,index) => ({
      line:row.line,issue:present({title,parent:issue.sourceId,sourceId:String(issue.sourceId)+':'+(index+1)}),
    }))];
  }

  complete() { if (!this.columns) throw invalidProvider(); }
}

function sameColumns(a: Columns, b: Columns) {
  return a.size === b.size && [...a].every(([name,index]) => b.get(name) === index);
}

const months: Record<string,string> = {
  Jan:'01',Feb:'02',Mar:'03',Apr:'04',May:'05',Jun:'06',Jul:'07',Aug:'08',Sep:'09',Oct:'10',Nov:'11',Dec:'12',
};

function updateTime(value: string | undefined, date1904: boolean) {
  if (!value) return;
  const exported = /^(\d{1,2})\/([A-Z][a-z]{2})\/(\d{4})\s+(\d{1,2}):(\d{2}):(\d{2})\s+(AM|PM)$/u.exec(value);
  if (!exported) return excelTimestamp(value,date1904) ?? timestamp(value);
  const [,day,month,year,hour,minute,second,period] = exported;
  if (!month || !months[month] || Number(hour) < 1 || Number(hour) > 12) return;
  const hour24 = Number(hour)%12+(period === 'PM' ? 12 : 0);
  const iso = year+'-'+months[month]+'-'+day!.padStart(2,'0')+'T'+String(hour24).padStart(2,'0')+':'+minute+':'+second+'Z';
  return timestamp(iso) ? new Date(iso).toISOString() : undefined;
}

export function addUpdates(issues: IssueRow[], rows: SheetRow[], date1904: boolean) {
  const byId = new Map<string,Row>();
  const byName = new Map<string,Row|null>();
  for (const {issue} of issues) {
    if (typeof issue.title === 'string') byName.set(issue.title,byName.has(issue.title) ? null : issue);
    if (typeof issue.sourceId === 'string') byId.set(issue.sourceId,issue);
  }
  const updates = new WorkbookUpdates(date1904);
  for (const row of rows) {
    const update = updates.read(row);
    if (!update) continue;
    const {id,title,comment,attachment} = update;
    const issue = (id ? byId.get(id) : undefined) ?? (title ? byName.get(title) : undefined);
    if (!issue || (id && issue.sourceId && issue.sourceId !== id)) continue;
    if (id) {
      issue.sourceId = id;
      byId.set(id,issue);
    }
    if (comment) {
      const notes = Array.isArray(issue.comments) ? issue.comments : (issue.comments = []);
      notes.push(comment);
    }
    if (attachment) {
      const attachments = Array.isArray(issue.attachments) ? issue.attachments : (issue.attachments = []);
      attachments.push(attachment);
    }
  }
}

export class WorkbookUpdates {
  private columns:Columns|undefined;

  constructor(private readonly date1904:boolean) {}

  read(row:SheetRow) {
    const columns = this.columns;
    if (!columns) {
      const candidate = header(row);
      if (candidate.has('item id') && candidate.has('item name') && candidate.has('update content')) this.columns = candidate;
      return;
    }
    const id = reference(first(row,columns,['item id']));
    const title = first(row,columns,['item name']);
    const body = first(row,columns,['update content']);
    return {id,title,comment:body ? present({body,author:first(row,columns,['user']),
      createdAt:updateTime(first(row,columns,['created at']),this.date1904)}) : undefined,
    attachment:url(first(row,columns,['asset','asset url']))};
  }
}
