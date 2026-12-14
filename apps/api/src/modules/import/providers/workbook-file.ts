import type {FileHandle} from 'node:fs/promises';
import {XMLSerializer,type Element} from '@xmldom/xmldom';
import type {Client} from 'pg';
import {ApiError} from '../../../core/errors';
import type {DocumentBatch} from '../parser-documents';
import {invalidProvider} from './fields';
import {workbookLayout} from './monday-workbook';
import {contents,elements,richString,withWorkbook,type WorkbookArchive,type WorkbookLimits} from './workbook-archive';
import {BoardRows,readSheetRow,WorkbookUpdates,type IssueRow,type SheetRow} from './workbook-rows';

async function sharedStrings(client:Client,book:WorkbookArchive,part:string|undefined) {
  await client.query('CREATE TEMP TABLE import_shared_strings(id int PRIMARY KEY,value text NOT NULL)');
  if (!part) return;
  let offset = 0;
  let values:string[] = [];
  let size = 0;
  async function flush() {
    if (!values.length) return;
    await client.query(`INSERT INTO import_shared_strings(id,value)
      SELECT $1+(ordinality-1)::int,value FROM unnest($2::text[]) WITH ORDINALITY AS s(value,ordinality)`,[offset,values]);
    offset += values.length;
    values = [];
    size = 0;
  }
  for await (const item of book.records(part,'sst',['si'])) {
    const value = richString(item);
    if (value.length>32767) throw invalidProvider();
    if (values.length>=512 || size+value.length>512*1024) await flush();
    values.push(value);
    size += value.length;
  }
  await flush();
}

class SheetReader {
  private line = 0;

  constructor(private readonly client:Client,private readonly maxRows:number) {}

  async *read(rows:Element[]):AsyncGenerator<SheetRow> {
    const ids = new Set<number>();
    for (const row of rows) for (const cell of elements(row,'c')) {
      if (cell.getAttribute('t')!=='s') continue;
      const address = contents(elements(cell,'v')[0]);
      if (!address) continue;
      if (!/^\d{1,10}$/u.test(address) || Number(address)>2147483647) throw invalidProvider();
      ids.add(Number(address));
    }
    let strings = new Map<number,string>();
    if (ids.size) {
      const {rows:[size]} = await this.client.query<{bytes:number}>(`SELECT coalesce(sum(octet_length(value)),0)::float8 AS bytes
        FROM import_shared_strings WHERE id=ANY($1::int[])`,[[...ids]]);
      if (size!.bytes>2*1024*1024 && rows.length>1) {
        const middle = rows.length>>1;
        yield* this.read(rows.slice(0,middle));
        yield* this.read(rows.slice(middle));
        return;
      }
      if (size!.bytes>8*1024*1024) throw new ApiError(413,'IMPORT_PARSE_LIMIT','A workbook row exceeds the parser size limit');
      const {rows:entries} = await this.client.query<{id:number;value:string}>(
        'SELECT id,value FROM import_shared_strings WHERE id=ANY($1::int[])',[[...ids]],
      );
      strings = new Map(entries.map(({id,value}) => [id,value]));
    }
    for (const row of rows) {
      const parsed = readSheetRow(row,this.line,id => strings.get(id),this.maxRows);
      this.line = parsed.line;
      yield parsed;
    }
  }
}

async function* sheet(client:Client,book:WorkbookArchive,part:string) {
  const reader = new SheetReader(client,book.limits.sheetRows);
  const serializer = new XMLSerializer();
  let rows:Element[] = [];
  let bytes = 0;
  for await (const row of book.records(part,'worksheet',['sheetData','row'])) {
    const size = serializer.serializeToString(row).length;
    if (rows.length>=128 || bytes+size>512*1024) { yield* reader.read(rows); rows = []; bytes = 0; }
    rows.push(row);
    bytes += size;
  }
  yield* reader.read(rows);
}

async function stageBoard(client:Client,book:WorkbookArchive,part:string,date1904:boolean,digest:string) {
  await client.query(`CREATE TEMP TABLE import_workbook_issues (
    seq int GENERATED ALWAYS AS IDENTITY,line int NOT NULL,title text,source text,value jsonb NOT NULL)`);
  const converter = new BoardRows(date1904,'workbook:'+digest);
  let previous:SheetRow|undefined;
  let buffer:IssueRow[] = [];
  let bytes = 0;
  async function flush() {
    if (!buffer.length) return;
    await client.query(`INSERT INTO import_workbook_issues(line,title,source,value)
      SELECT (r->>'line')::int,r->'issue'->>'title',r->'issue'->>'sourceId',r->'issue'
      FROM jsonb_array_elements($1::jsonb) AS t(r)`,[JSON.stringify(buffer)]);
    buffer = [];
    bytes = 0;
  }
  async function append(rows:IssueRow[]) {
    for (const row of rows) {
      const size = JSON.stringify(row).length;
      if (buffer.length>=512 || bytes+size>512*1024) await flush();
      buffer.push(row);
      bytes += size;
    }
  }
  for await (const row of sheet(client,book,part)) {
    if (previous) await append(converter.read(previous,row));
    previous = row;
  }
  if (previous) await append(converter.read(previous));
  converter.complete();
  await flush();
}

async function stageUpdates(client:Client,book:WorkbookArchive,part:string,date1904:boolean) {
  const converter = new WorkbookUpdates(date1904);
  type Update = NonNullable<ReturnType<WorkbookUpdates['read']>>;
  await client.query(`CREATE TEMP TABLE import_workbook_updates (
    seq int GENERATED ALWAYS AS IDENTITY,source text,title text,comment jsonb,attachment text)`);
  let batch:Update[] = [];
  let bytes = 0;
  async function flush() {
    if (!batch.length) return;
    await client.query(`INSERT INTO import_workbook_updates(source,title,comment,attachment)
      SELECT id,title,comment,attachment FROM jsonb_to_recordset($1::jsonb) AS r(id text,title text,comment jsonb,attachment text)`,
      [JSON.stringify(batch)]);
    batch = [];
    bytes = 0;
  }
  for await (const row of sheet(client,book,part)) {
    const update = converter.read(row);
    if (!update?.id && !update?.title) continue;
    const size = JSON.stringify(update).length;
    if (batch.length>=512 || bytes+size>512*1024) await flush();
    batch.push(update);
    bytes += size;
  }
  await flush();
  await client.query(`CREATE TEMP TABLE import_workbook_matches AS
    WITH names AS (SELECT title,min(seq) AS issue FROM import_workbook_issues GROUP BY title HAVING count(*)=1),
    sources AS (SELECT source,max(seq) AS issue FROM import_workbook_issues WHERE source IS NOT NULL GROUP BY source),
    labeled AS (
      SELECT u.*,i.seq AS issue,i.source AS known_source
      FROM import_workbook_updates u LEFT JOIN sources s ON s.source=u.source LEFT JOIN names n ON n.title=u.title
      JOIN import_workbook_issues i ON i.seq=coalesce(s.issue,n.issue)
      WHERE u.source IS NULL OR i.source IS NULL OR u.source=i.source
    ), assigned AS (SELECT DISTINCT ON(issue) issue,source FROM labeled WHERE source IS NOT NULL ORDER BY issue,seq)
    SELECT l.*,a.source AS assigned_source FROM labeled l LEFT JOIN assigned a USING(issue)
    WHERE l.source IS NULL OR l.source=a.source;
    CREATE INDEX ON import_workbook_matches(issue,seq); ANALYZE import_workbook_matches`);
  await client.query(`WITH matches AS (
      SELECT issue,max(assigned_source) AS source FROM import_workbook_matches GROUP BY issue
    ) UPDATE import_workbook_issues i SET value=i.value||jsonb_strip_nulls(jsonb_build_object(
      'sourceId',coalesce(i.source,m.source),
      'comments',(SELECT jsonb_agg(comment) FROM (SELECT comment FROM import_workbook_matches u
        WHERE u.issue=i.seq AND comment IS NOT NULL ORDER BY seq LIMIT 101) rows),
      'attachments',(SELECT jsonb_agg(attachment) FROM (SELECT attachment FROM import_workbook_matches u
        WHERE u.issue=i.seq AND attachment IS NOT NULL ORDER BY seq LIMIT 101) rows)))
      FROM matches m WHERE i.seq=m.issue`);
}

export async function* streamMondayWorkbook(client:Client,file:FileHandle,digest:string,
  limits:WorkbookLimits):AsyncGenerator<DocumentBatch> {
  await withWorkbook(file,async book => {
    const {board,updates,shared,date1904} = await workbookLayout(book);
    await sharedStrings(client,book,shared);
    await stageBoard(client,book,board,date1904,digest);
    if (updates) {
      await client.query('CREATE UNIQUE INDEX ON import_workbook_issues(seq)');
      await stageUpdates(client,book,updates,date1904);
    }
  },limits);
  await client.query(`CREATE TEMP TABLE import_workbook_pages AS
    SELECT seq,line,value,(sum(octet_length(value::text)+32) OVER(ORDER BY seq)/262144)::int AS page FROM import_workbook_issues;
    CREATE INDEX ON import_workbook_pages(page,seq)`);
  let after = -1;
  for (;;) {
    const {rows} = await client.query<{line:number;value:unknown;page:number}>(
      `SELECT line,value,page FROM import_workbook_pages
       WHERE page=(SELECT min(page) FROM import_workbook_pages WHERE page>$1) ORDER BY seq`,[after],
    );
    if (!rows.length) return;
    after = rows.at(-1)!.page;
    yield {issues:rows.map(row => row.value),lines:rows.map(row => row.line)};
  }
}
