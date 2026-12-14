import {parentPort,workerData} from 'node:worker_threads';
import {Client} from 'pg';
import {ZodError} from 'zod';
import type {ImportJob,ImportJobOptions,ImportPreviewRequest,ImportPreview} from '@taskcup/shared';
import {ApiError} from '../../core/errors';
import {ImportPreparation,prepareImport,previewImport,type ImportReferences} from './preview';
import {streamCsv} from './csv';
import {listDocument,parsedSource,systemDocument,type DocumentBatch} from './parser-documents';
import {ImportStage,sortProblems} from './parser-stage';
import {object} from './providers/fields';
import {streamProviderFile} from './providers/file';
import type {WorkbookLimits} from './providers/workbook-archive';

export type ParserInput =
  | {kind:'legacy';system:boolean;request:ImportPreviewRequest;references:ImportReferences}
  | {kind:'file';databaseUrl:string|undefined;id:string;lease:string;system:boolean;options:ImportJobOptions;references:ImportReferences;remote?:boolean;
    limits:WorkbookLimits};
export type ParserResponse = {ok:true;report:ImportPreview;sourceValues:ImportJob['sourceValues'];count:number;sourceNamespace?:string} |
  {ok:false;status:number;code:string;message:string};

type FileInput = Extract<ParserInput,{kind:'file'}>;

function decoder(encoding:ImportJobOptions['encoding'],bytes:Buffer) {
  const bom = bytes[0] === 255 && bytes[1] === 254 ? 'utf-16le'
    : bytes[0] === 254 && bytes[1] === 255 ? 'utf-16be' : 'utf-8';
  return new TextDecoder(encoding === 'auto' ? bom : encoding,{fatal:true});
}

async function *chunks(client:Client,id:string):AsyncGenerator<Buffer> {
  let offset = -1;
  for (;;) {
    const {rows:[chunk]} = await client.query<{ordinal:number;bytes:Buffer}>(
      'SELECT ordinal,bytes FROM import_file_chunks WHERE job_id=$1 AND ordinal>$2 ORDER BY ordinal LIMIT 1',[id,offset],
    );
    if (!chunk) break;
    offset = chunk.ordinal;
    yield chunk.bytes;
  }
}

export async function* decoded(source:AsyncIterable<Buffer>,encoding:ImportJobOptions['encoding']):AsyncGenerator<string> {
  let decode:TextDecoder|undefined;
  for await (const bytes of source) {
    decode ??= decoder(encoding,bytes);
    for (let offset=0;offset<bytes.length;offset+=64*1024) {
      try { yield decode.decode(bytes.subarray(offset,offset+64*1024),{stream:true}); }
      catch { throw new ApiError(400,'IMPORT_INVALID_ENCODING','The file does not match the selected encoding'); }
    }
  }
  try { if (decode) yield decode.decode(); }
  catch { throw new ApiError(400,'IMPORT_INVALID_ENCODING','The file does not match the selected encoding'); }
}

function addSummary(soFar:ImportPreview|undefined,next:ImportPreview) {
  if (!soFar) return next;
  soFar.total += next.total;
  if (soFar.valid !== null) soFar.valid += next.valid ?? 0;
  soFar.problemCount += next.problemCount;
  soFar.problems = [...soFar.problems,...next.problems].sort(sortProblems).slice(0,100);
  for (const key of Object.keys(soFar.entities) as (keyof ImportPreview['entities'])[]) soFar.entities[key] += next.entities[key];
  if (next.columns.length) soFar.columns = next.columns;
  return soFar;
}

class FilePreparation {
  private readonly preparation = new ImportPreparation();
  private readonly stage:ImportStage;
  private summary:ImportPreview|undefined;
  private sourceValues:ImportJob['sourceValues'] = [];
  private sourceNamespace:string|undefined;
  private issueOffset = 0;

  constructor(client:Client,private readonly input:FileInput) {
    this.stage = new ImportStage(client,input.id,input.lease);
  }

  start() { return this.stage.start(); }

  async recognizeUsers(users:string[]) {
    for (const user of await this.stage.recognized('people',new Set(users))) this.preparation.filePeople.add(user);
  }

  async accept(request:Parameters<typeof prepareImport>[0],onlyCatalogue = false) {
    const {system,references,options} = this.input;
    const prepared = prepareImport({...request,preparation:this.preparation},system,references,options);
    if (onlyCatalogue) prepared.report.entities.projects = 0;
    await this.stage.rows(prepared.items);
    await this.stage.problems(prepared.problems,this.summary?.problemCount ?? 0);
    const {rowOffset=0,lineNumbers} = request;
    await this.stage.references(this.preparation,line => lineNumbers?.[line-rowOffset-1] ?? line);
    if (system) await this.stage.names('people',this.preparation.filePeople);
    if (request.format==='csv' && system) for (const [kind,names] of Object.entries(this.preparation.catalogue))
      await this.stage.names(kind,names);
    if (prepared.sourceValues.length) this.sourceValues = prepared.sourceValues;
    this.summary = addSummary(this.summary,prepared.report);
  }

  async document(batch:DocumentBatch) {
    if (batch.sourceNamespace) this.sourceNamespace ??= batch.sourceNamespace;
    if (batch.section==='asana-csv') {
      await this.stage.namedParents((batch.issues ?? []).flatMap(value => {
        const row = object(value);
        const source = parsedSource(row.sourceId);
        const title = parsedSource(row.title);
        return source && title ? [{source,title}] : [];
      }));
    }
    if (!batch.issues && !batch.projects && !batch.users && !batch.links && !batch.catalogue) return;
    const project = batch.catalogue;
    const grants = project?.field==='members' ? project.entries : [];
    const projects = project ? [{...object(project.project),[project.field]:project.entries}] : batch.projects;
    const document = {issues:batch.issues ?? [],...(projects && {projects}),...(batch.users && {users:batch.users}),...(batch.links && {links:batch.links})};
    const fileProjects = new Set<string>();
    if (this.input.system) {
      const users = new Set<string>();
      const keys = new Set<string>();
      for (const value of document.issues) {
        const issue = object(value);
        const key = parsedSource(issue.projectKey);
        if (key) keys.add(key.toUpperCase());
        for (const user of [parsedSource(issue.assignee),parsedSource(issue.reporter)]) if (user) users.add(user.toLowerCase());
      }
      for (const value of grants) {
        const user = parsedSource(object(value).user);
        if (user) users.add(user.toLowerCase());
      }
      for (const key of await this.stage.recognized('project',keys)) fileProjects.add(key);
      for (const user of await this.stage.recognized('people',users)) this.preparation.filePeople.add(user);
    }
    await this.accept({format:'json',document,lineNumbers:batch.lines,rowOffset:this.issueOffset,
      sectionOffset:project ? project.projectLine-1 : batch.offset, fileProjects, deferLinks:true,
      normalized:this.input.remote},Boolean(project));
    if (projects) await this.stage.names('project',fileProjects);
    this.issueOffset += document.issues.length;
  }

  async finish() {
    if (!this.summary) await this.document({issues:[]});
    const report = this.summary!;
    if (this.input.system && this.input.options.format==='csv') await this.stage.countCatalogue(report);
    await this.stage.resolveNamedParents();
    await this.stage.graph(report);
    return {report,sourceValues:this.sourceValues,count:await this.stage.publish(),sourceNamespace:this.sourceNamespace};
  }
}

async function parseFile(input:FileInput) {
  const {id,options:{format,encoding,mapping,delimiter}} = input;
  const client = new Client({connectionString:input.databaseUrl,statement_timeout:30_000,connectionTimeoutMillis:5000});
  await client.connect();
  try {
    const preparation = new FilePreparation(client,input);
    await preparation.start();
    const source = chunks(client,id);
    if (format==='csv') {
      for await (const csvSource of streamCsv(decoded(source,encoding),delimiter ?? mapping?.delimiter ?? ',')) {
        if (input.system && input.options.createUsers && mapping) {
          const userColumns = mapping.columns.filter(column => column.field==='assignee' || column.field==='reporter');
          for (const column of userColumns) {
            const replacements = new Map(column.values?.map(({from,to}) => [from,to]));
            await preparation.recognizeUsers(csvSource.rows.flatMap(row => {
              const cell = row.malformed ? undefined : row.cells[column.index];
              const value = cell ? parsedSource(replacements.get(cell) ?? cell) : undefined;
              return value ? [value.toLowerCase()] : [];
            }));
          }
        }
        await preparation.accept({format,csvSource,mapping,delimiter});
      }
    } else {
      const stream = format==='json'
        ? input.system && !input.remote ? systemDocument(client,decoded(source,encoding)) : listDocument(decoded(source,encoding),input.remote)
        : streamProviderFile(client,id,format,source,encoding,decoded,input.limits);
      for await (const batch of stream) await preparation.document(batch);
    }
    return await preparation.finish();
  } finally { await client.end(); }
}

async function main(input:ParserInput):Promise<ParserResponse> {
  try {
    if (input.kind === 'file') return {ok:true,...await parseFile(input)};
    return {ok:true,report:previewImport(input.request,input.system,input.references),sourceValues:[],count:0};
  } catch (error) {
    if (error instanceof ApiError && error.getStatus() < 500) {
      const {error:detail} = error.getResponse() as {error:{code:string;message:string}};
      return {ok:false,status:error.getStatus(),...detail};
    }
    if (error instanceof ZodError) return {ok:false,status:400,code:'INVALID_INPUT',message:'Invalid import file'};
    return {ok:false,status:503,code:'IMPORT_VALIDATION_UNAVAILABLE',message:'Import validation is temporarily unavailable'};
  }
}

if (parentPort) {
  const output = parentPort;
  void main(workerData as ParserInput).then(result => output.postMessage(result));
}
