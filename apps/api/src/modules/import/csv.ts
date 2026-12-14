import {importHeaderSchema, importMaxColumns, importMaxRows} from '@taskcup/shared';
import {ApiError} from '../../core/errors';

const invalidCsv = () => new ApiError(400,'IMPORT_INVALID_CSV','Invalid CSV file');
type CsvRecord = {row:number; cells:string[]; malformed?:boolean};
export type CsvSource = {columns:string[];rows:CsvRecord[]};
const maxRecordLength = 4*1024*1024;
const maxCellLength = 256*1024;

function scanCsv(content:string,delimiter:string,tolerant:boolean,firstRow:number,final:boolean) {
  const records:CsvRecord[] = [];
  let cells: string[] = [];
  let cell = '';
  let segment = -1;
  let state: 'start' | 'text' | 'quoted' | 'closed' = 'start';
  let row = firstRow;
  let line = firstRow;
  let consumed = 0;
  let touched = false;
  let malformed = false;
  let firstEmbeddedBreak = -1;
  function flush(until:number) {
    if (segment >= 0) {
      cell += content.slice(segment,until);
      segment = -1;
    }
  }
  function endCell(until:number) {
    flush(until);
    cells.push(cell);
    if (cells.length > importMaxColumns) {
      if (!tolerant) throw invalidCsv();
      malformed = true;
    }
    cell = '';
    state = 'start';
  }
  function endRecord(end:number) {
    if (touched || malformed) {
      if (!malformed) endCell(end);
      records.push({row,cells,...(malformed && {malformed})});
      if (!tolerant && records.length > importMaxRows + 1) throw invalidCsv();
    }
    line++;
    row = tolerant ? line : row + 1;
    consumed = end;
    cells = [];
    cell = '';
    segment = -1;
    state = 'start';
    touched = false;
    malformed = false;
    firstEmbeddedBreak = -1;
  }
  for (let i = 0; i <= content.length; i++) {
    if (!final && i >= content.length-1) break;
    if (i === content.length) {
      if (state === 'quoted') {
        if (!tolerant) throw invalidCsv();
        malformed = true;
        if (firstEmbeddedBreak >= 0) {
          i = firstEmbeddedBreak;
          line = row;
          endRecord(i+1);
          continue;
        }
      }
      endRecord(i);
      break;
    }
    const char = content[i]!;
    const cellLength = cell.length + (segment < 0 ? 0 : i-segment);
    if (tolerant && (i-consumed > maxRecordLength || cellLength > maxCellLength) && !malformed) {
      malformed = true;
      if (firstEmbeddedBreak >= 0) {
        i = firstEmbeddedBreak;
        line = row;
        endRecord(i+1);
        continue;
      }
    }
    if (tolerant && char === '\0') { malformed = true; continue; }
    if (state === 'quoted' && !malformed) {
      if (char === '\n' || (char === '\r' && content[i+1] !== '\n')) {
        if (firstEmbeddedBreak < 0) firstEmbeddedBreak = i;
        line++;
      }
      if (char !== '"') {
        if (segment < 0) segment = i;
      } else {
        flush(i);
        if (content[i+1] === '"') {
          cell += '"';
          i++;
        } else state = 'closed';
      }
      continue;
    }
    if (char === '\r' || char === '\n') {
      if (!malformed) flush(i);
      if (char === '\r' && content[i+1] === '\n') i++;
      endRecord(i+1);
      continue;
    }
    touched = true;
    if (malformed) continue;
    if (char === delimiter) endCell(i);
    else if (char === '"' && state === 'start') state = 'quoted';
    else if (state === 'closed' && tolerant && /[ \t]/u.test(char)) continue;
    else if (char === '"' || state === 'closed') {
      if (!tolerant) throw invalidCsv();
      malformed = true;
    }
    else {
      if (segment < 0) segment = i;
      state = 'text';
    }
  }
  return {records,consumed,nextRow:row,discardAt:!final && malformed ? line : undefined};
}

function columnsFrom(header:CsvRecord|undefined) {
  if (!header || header.malformed || !header.cells.some(cell => cell.trim()) ||
      header.cells.some(cell => !importHeaderSchema.safeParse(cell).success)) throw invalidCsv();
  return header.cells;
}

export function readCsv(input: string, delimiter: string, tolerant = false):CsvSource {
  const content = input.replace(/^\uFEFF/u,'');
  if (!tolerant && /[\0\p{Cs}]/u.test(content)) throw invalidCsv();
  const {records:[header,...rows]} = scanCsv(content,delimiter,tolerant,1,true);
  return {columns:columnsFrom(header),rows};
}

export async function *streamCsv(chunks:AsyncIterable<string>,delimiter:string):AsyncGenerator<CsvSource> {
  let tail = '';
  let line = 1;
  let columns:string[]|undefined;
  let discardLine = false;
  let discardLf = false;
  async function *input() {
    for await (const chunk of chunks) yield {chunk,final:false};
    yield {chunk:'',final:true};
  }
  for await (let {chunk,final} of input()) {
    if (discardLf && chunk) {
      if (chunk.startsWith('\n')) chunk = chunk.slice(1);
      discardLf = false;
    }
    if (discardLine) {
      chunk = tail+chunk;
      tail = '';
      const end = chunk.search(/[\r\n]/u);
      if (end < 0) continue;
      const cr = chunk[end] === '\r';
      discardLf = cr && end === chunk.length-1;
      chunk = chunk.slice(end+(cr && chunk[end+1] === '\n' ? 2 : 1));
      line++;
      discardLine = false;
    }
    const source = tail+chunk;
    const {records,consumed,nextRow,discardAt} = scanCsv(
      line === 1 ? source.replace(/^\uFEFF/u,'') : source,delimiter,true,line,final,
    );
    tail = source.slice(consumed+(line === 1 && source.startsWith('\uFEFF') ? 1 : 0));
    line = nextRow;
    if (!columns && records.length) {
      columns = columnsFrom(records.shift());
      yield {columns,rows:[]};
    }
    if (columns) for (let first=0;first<records.length;first+=512) yield {columns,rows:records.slice(first,first+512)};
    if (discardAt !== undefined) {
      if (!columns) throw invalidCsv();
      yield {columns,rows:[{row:line,cells:[],malformed:true}]};
      line = discardAt;
      discardLine = true;
      tail = source.slice(-1);
    }
  }
  if (!columns) throw invalidCsv();
}
