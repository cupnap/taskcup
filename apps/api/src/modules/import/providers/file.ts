import {mkdtemp,open,rmdir,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {ImportJobOptions} from '@taskcup/shared';
import type {Client} from 'pg';
import {ApiError} from '../../../core/errors';
import {streamCsv} from '../csv';
import {parsedSource,type DocumentBatch} from '../parser-documents';
import {providerJson} from './file-json';
import {invalidProvider} from './fields';
import {streamMondayWorkbook} from './workbook-file';
import type {WorkbookLimits} from './workbook-archive';
import {convertTabularPage} from './tabular';
import {streamProviderXml} from './xml';

type Format = Exclude<ImportJobOptions['format'],'csv'|'json'>;
type Encoding = ImportJobOptions['encoding'];

async function* prepend<T>(first:T,rest:AsyncIterable<T>) { yield first; yield* rest; }

async function firstText(input:AsyncIterator<string>) {
  for (;;) {
    const next = await input.next();
    if (next.done) throw invalidProvider();
    const text = next.value.trimStart();
    if (text) return text;
  }
}

const sourceColumn:Partial<Record<Format,string[]>> = {
  trello:['board id'],asana:['project gid','project id'],monday:['board id'],clickup:['list id'],pivotal:['project id'],
};

async function* tabular(client:Client,id:string,format:Exclude<Format,'bugzilla'|'github'>,first:string,rest:AsyncGenerator<string>) {
  let head = first;
  if (format==='trac') while (!/[\r\n]/u.test(head)) {
    if (head.length>256*1024) throw invalidProvider();
    const next = await rest.next();
    if (next.done) break;
    head += next.value;
  }
  const delimiter = format==='trac' && (head.split(/[\r\n]/u,1)[0] ?? '').includes('\t') ? '\t' : ',';
  let namespace:string|null|undefined;
  const digest = format==='monday' ? await fileDigest(client,id) : '';
  for await (const source of streamCsv(prepend(head,rest),delimiter)) {
    const index = source.columns.findIndex(column => sourceColumn[format]?.includes(column.trim().toLowerCase().replace(/[_-]/gu,' ')));
    if (index>=0) for (const row of source.rows) {
      const key = row.malformed ? undefined : parsedSource(row.cells[index]);
      if (key) namespace = namespace===undefined || namespace===key ? key : null;
    }
    const rows = convertTabularPage(format,source,'file:'+digest);
    yield {issues:rows.map(row => row.value),lines:rows.map(row => row.row),section:format==='asana' ? 'asana-csv' : undefined};
  }
  if (namespace) yield {sourceNamespace:namespace};
}

async function fileDigest(client:Client,id:string) {
  const {rows:[row]} = await client.query<{digest:string}>('SELECT digest FROM import_jobs WHERE id=$1',[id]);
  return row!.digest;
}

async function* workbook(client:Client,id:string,source:AsyncIterable<Buffer>,limits:WorkbookLimits) {
  const directory = await mkdtemp(join(tmpdir(),'taskcup-import-'));
  const location = join(directory,'workbook');
  const file = await open(location,'wx+');
  try {
    // An unlinked temporary file is reclaimed on process exit even if the worker is interrupted.
    await unlink(location);
    await rmdir(directory);
    for await (const bytes of source) await file.writeFile(bytes);
    yield* streamMondayWorkbook(client,file,await fileDigest(client,id),limits);
  } finally { await file.close(); }
}

export async function* streamProviderFile(client:Client,id:string,format:Format,input:AsyncGenerator<Buffer>,encoding:Encoding,
  decode:(source:AsyncIterable<Buffer>,encoding:Encoding)=>AsyncGenerator<string>,limits:WorkbookLimits):AsyncGenerator<DocumentBatch> {
  const first = await input.next();
  if (first.done) throw invalidProvider();
  const source = prepend(first.value,input);
  if (format==='monday' && first.value.length>=4 && first.value.readUInt32LE(0)===0x04034b50) {
    yield* workbook(client,id,source,limits);
    return;
  }
  const decoded = decode(source,encoding);
  try {
    const head = await firstText(decoded);
    if (head[0]==='[' || head[0]==='{') {
      if (format==='trac') throw invalidProvider();
      yield* providerJson(client,format,prepend(head,decoded));
    } else if (head[0]==='<') {
      if (format!=='bugzilla' && format!=='mantis' && format!=='redmine' && format!=='fogbugz') throw invalidProvider();
      yield* streamProviderXml(format,prepend(head,decoded));
    } else {
      if (format==='bugzilla' || format==='github') throw invalidProvider();
      yield* tabular(client,id,format,head,decoded);
    }
  } catch (error) {
    if (error instanceof ApiError && ['IMPORT_INVALID_CSV','IMPORT_INVALID_JSON'].includes((error.getResponse() as {error:{code:string}}).error.code))
      throw invalidProvider();
    throw error;
  } finally { await decoded.return(undefined); }
}
