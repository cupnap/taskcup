import {createProjectSchema} from '@taskcup/shared';
import type {Client} from 'pg';
import {ApiError} from '../../core/errors';
import {streamJson,type JsonPath} from './json-stream';
import {object,reference} from './providers/fields';
import {validImportProjectKey} from './preview-schemas';

const invalid = () => new ApiError(400,'INVALID_INPUT','Invalid import file');
const issueKeys = new Set(['issues','workItems','work items']);
const systemSections = new Set(['projects','users','links']);
const projectSections = new Set(['components','versions','members']);
const projectFields = new Set<string>(createProjectSchema.keyof().options.filter(key => key!=='leadId'));
export const parsedSource = (value:unknown) => {
  const id = reference(value);
  return id && id.length<=255 && !/[\0\p{Cs}]/u.test(id) ? id : undefined;
};

export type DocumentBatch = {issues?:unknown[];lines?:number[];section?:string;offset?:number;projects?:unknown[];
  users?:unknown[];links?:unknown[];catalogue?:{field:string;projectLine:number;entries:unknown[];project:unknown};sourceNamespace?:string};

export async function* listDocument(source:AsyncIterable<string>,normalized = false):AsyncGenerator<DocumentBatch> {
  function select(path:JsonPath) {
    if (!path.length) return 'walk';
    const [key] = path;
    const atSection = path.length===1;
    if (key === 'source' && !normalized) return atSection ? 'walk' : path[1]==='id' ? 'capture' : 'ignore';
    if (typeof key === 'string' && (normalized ? key === 'issues' : issueKeys.has(key))) return atSection ? 'walk' : 'capture';
    if (atSection) return 'walk';
    return 'ignore';
  }
  let found = false;
  let batch:unknown[] = [];
  let bytes = 0;
  for await (const event of streamJson(source,select)) {
    const [key,index] = event.path;
    if (!event.path.length) {
      if (event.kind === 'value' || event.type !== 'object') throw invalid();
      continue;
    }
    if (key === 'source' && !normalized) {
      const sourceNamespace = event.kind==='value' && index==='id' ? parsedSource(event.value) : undefined;
      if (sourceNamespace) yield {sourceNamespace};
      continue;
    }
    if (typeof key !== 'string' || !issueKeys.has(key)) throw invalid();
    if (event.path.length === 1) {
      if (event.kind === 'value' || event.type !== 'array') throw invalid();
      if (event.kind === 'open') {
        if (found) throw invalid();
        found = true;
      }
    } else if (typeof index === 'number' && event.kind === 'value') {
      const size = JSON.stringify(event.value).length;
      if (batch.length>=512 || bytes+size>512*1024 && batch.length) { yield {issues:batch}; batch = []; bytes = 0; }
      batch.push(event.value);
      bytes += size;
    }
  }
  if (!found) throw invalid();
  yield {issues:batch};
}

type Section = 'issues'|'users'|'projects'|'links'|'components'|'versions'|'members';
type SpoolRow = {section:Section;project_line:number|null;project_key?:string;value:string};

class DocumentSpool {
  private rows:SpoolRow[] = [];
  private size = 0;
  private page = 0;
  constructor(private readonly client:Client) {}

  async start() {
    await this.client.query(`CREATE TEMP TABLE import_document_rows (
      sequence int GENERATED ALWAYS AS IDENTITY,page int NOT NULL,section text NOT NULL,project_line int,project_key text,value text NOT NULL
    )`);
  }

  async push(section:Section,projectLine:number|null,value:unknown) {
    const stored = JSON.stringify(value);
    if (this.rows.length>=512 || this.size+stored.length>512*1024) await this.flush();
    this.rows.push({section,project_line:projectLine,project_key:section==='projects' ? validImportProjectKey(value) : undefined,value:stored});
    this.size += stored.length;
  }

  async flush() {
    if (!this.rows.length) return;
    await this.client.query(`INSERT INTO import_document_rows(page,section,project_line,project_key,value)
      SELECT $2,section,project_line,project_key,value FROM jsonb_to_recordset($1::jsonb)
        AS r(section text,project_line int,project_key text,value text)`,
      [JSON.stringify(this.rows),++this.page]);
    this.rows = [];
    this.size = 0;
  }

  async finish() {
    await this.flush();
    await this.client.query(`CREATE INDEX ON import_document_rows(section,page,sequence);
      CREATE UNIQUE INDEX ON import_document_rows(project_line) WHERE section='projects'; ANALYZE import_document_rows`);
  }

  async *batches(section:Section) {
    type Row = SpoolRow & {page:number;project:string|null};
    let next = 0;
    for (;;) {
      const {rows} = await this.client.query<Row>(`SELECT r.page,r.section,r.project_line,r.value,p.project_key,
          CASE WHEN r.section IN ('components','versions','members') THEN p.value END AS project
        FROM import_document_rows r LEFT JOIN import_document_rows p ON p.section='projects' AND p.project_line=r.project_line
        WHERE r.section=$1 AND r.page=(SELECT min(page) FROM import_document_rows WHERE section=$1 AND page>$2)
        ORDER BY r.sequence`,[section,next]);
      if (!rows.length) return;
      next = rows.at(-1)!.page;
      yield rows.map(row => ({...row,value:JSON.parse(row.value) as unknown,project:row.project ? JSON.parse(row.project) as unknown : null}));
    }
  }
}

function adminPaths(path:JsonPath) {
  if (!path.length) return 'walk';
  const [first,second,third,fourth] = path;
  if (first === 'source') return path.length===1 ? 'walk' : second==='id' ? 'capture' : 'ignore';
  if (typeof first !== 'string' || !systemSections.has(first) && !issueKeys.has(first)) return 'ignore';
  if (second === undefined) return 'walk';
  if (typeof second !== 'number') return 'ignore';
  if (first !== 'projects') return 'capture';
  if (third === undefined) return 'walk';
  if (typeof third !== 'string') return 'ignore';
  if (issueKeys.has(third) || projectSections.has(third)) return fourth === undefined ? 'walk' : 'capture';
  return projectFields.has(third) ? 'capture' : path.length===3 ? 'walk' : 'ignore';
}

export async function* systemDocument(client:Client,source:AsyncIterable<string>):AsyncGenerator<DocumentBatch> {
  const spool = new DocumentSpool(client);
  await spool.start();
  let header:Record<string,unknown>|undefined;
  let topIssues = false;
  let nestedIssues = false;
  for await (const event of streamJson(source,adminPaths)) {
    const [first,second,third,fourth] = event.path;
    if (first === undefined) {
      if (event.kind === 'value' || event.type !== 'object') throw invalid();
      continue;
    }
    if (first === 'source') {
      const sourceNamespace = event.kind==='value' && second==='id' ? parsedSource(event.value) : undefined;
      if (sourceNamespace) yield {sourceNamespace};
      continue;
    }
    if (typeof first !== 'string') throw invalid();
    const section = issueKeys.has(first) ? 'issues' : first as Section;
    if (second === undefined) {
      if (event.kind === 'value' || event.type !== 'array') throw invalid();
      if (section === 'issues' && event.kind === 'open') {
        if (topIssues) throw invalid();
        topIssues = true;
      }
      continue;
    }
    if (typeof second !== 'number') continue;
    if (section !== 'projects') {
      if (event.kind === 'value') await spool.push(section,null,event.value);
      continue;
    }
    const projectLine = second+1;
    if (third === undefined) {
      if (event.kind === 'open') { header = Object.create(null) as Record<string,unknown>; nestedIssues = false; }
      else await spool.push('projects',projectLine,event.kind === 'value' ? event.value : header ?? {});
      continue;
    }
    if (typeof third !== 'string' || !header) continue;
    const child = issueKeys.has(third) ? 'issues' : third as Section;
    if (child === 'issues' || projectSections.has(child)) {
      if (fourth === undefined) {
        if (event.kind === 'value' || event.type !== 'array') header[child] = null;
        if (child==='issues' && event.kind==='open') {
          if (nestedIssues) throw invalid();
          nestedIssues = true;
        }
      } else if (event.kind === 'value') await spool.push(child,projectLine,event.value);
    } else if (projectFields.has(third) && event.kind === 'value') header[third] = event.value;
    else header.invalidField = true;
  }
  await spool.finish();
  for (const section of ['users','projects','components','versions','members','issues','links'] as const) {
    let offset = 0;
    for await (const rows of spool.batches(section)) {
      if (section === 'issues') yield {issues:rows.map(row => {
        if (!row.project_line) return row.value;
        return {...object(row.value),projectKey:row.project_key ?? undefined};
      })};
      else if (section === 'components' || section === 'versions' || section === 'members') {
        let current:NonNullable<DocumentBatch['catalogue']>|undefined;
        for (const entry of rows) {
          if (!entry.project_key) continue;
          if (current?.projectLine !== entry.project_line) {
            if (current) yield {catalogue:current};
            current = {field:section,projectLine:entry.project_line!,entries:[],project:entry.project};
          }
          current!.entries.push(entry.value);
        }
        if (current) yield {catalogue:current};
      } else yield {[section]:rows.map(row => row.value),section,offset};
      offset += rows.length;
    }
  }
}
