import {Inject,Injectable} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {open,unlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {visibleFormFields,type Actor,type FormAnswers,type FormField,type IssueForm} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database} from '../../core';
import {currentQueuedActor,queueCredential} from '../../core/queued-actor';
import {positiveSetting} from '../../core/token-admission';
import {QueryService} from '../query';
import {BulkFormExports,exportFailed,exportInProgress,exportLimit,filterChanged,type ExportIssueScope,type ExportRecord} from './bulk-export-service';
import {formMissing} from './fields';
import {formAttachmentIds} from './form-attachments';
import {FormReferences,scopedFormAnswers,scopedFormFields} from './references';
import {answerCell,responseWorkbookLabels,writeBulkFormXlsx,type ExportLanguage,type WorkbookCell} from './response-documents';

type SourceRow={id:string;issue_id:string;type_id:string;key:string;template_id:string;name:string;
  status:IssueForm['status'];fields:FormField[];answers:FormAnswers};
type ColumnCell=[number,WorkbookCell];
const pageSize=100;
const maximumColumns=16_384;

@Injectable()
export class BulkFormExportDownload {
  private readonly maxBytes=positiveSetting('FORMS_EXPORT_MAX_SPOOL_BYTES',256*1024*1024);

  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(BulkFormExports) private readonly exports:BulkFormExports,
    @Inject(QueryService) private readonly queries:QueryService,
    @Inject(FormReferences) private readonly refs:FormReferences) {}

  async file(actor:Actor,projectId:string,id:string,signal:AbortSignal) {
    const {job,selection}=await this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return this.admitted(client,actor,projectId,id);
    });
    const path=join(tmpdir(),'taskcup-form-export-'+randomUUID());
    const file=await open(path,'wx+',0o600);
    try {
      // Only the owned descriptor retains these answers, including after a process crash.
      await unlink(path);
      const {headers,language,rows}=await this.queries.exportSnapshot(actor,selection.q,async (client,plan,_catalog,reader)=>{
        const language=job.request.language??actor.language??'en';
        const headers=responseWorkbookLabels(language).header;
        const columns=new Map<string,number>();
        let size=0;
        let rows=0;
        const scope={sql:plan.selectMatches('i.id,i.project_id,i.author_id,i.assignee_id,i.type_id,i.number'),values:plan.values};
        for await (const batch of this.records(client,reader,job,scope,language,headers,columns)) {
          size+=Buffer.byteLength(batch.data);
          if (size>this.maxBytes) throw exportLimit();
          await file.writeFile(batch.data);
          rows+=batch.rows;
        }
        return {headers,language,rows};
      },signal,async client=>{
        const current=await this.admitted(client,actor,projectId,id);
        if (current.selection.q!==selection.q) throw filterChanged();
        return current.selection.actor;
      });
      const input=file.createReadStream({start:0});
      const workbook=writeBulkFormXlsx(this.sheetRows(headers,input),language);
      workbook.once('close',()=>input.destroy());
      return {workbook,rows};
    } catch (error) {
      await file.close();
      throw error;
    }
  }

  private async admitted(client:PoolClient,actor:Actor,projectId:string,id:string) {
    await this.access.requireProject(actor,'forms.manage',projectId,client,undefined,'read');
    const job=await this.exports.find(actor,projectId,id,client);
    if (job.state==='failed') throw exportFailed();
    if (job.state!=='completed') throw exportInProgress();
    if (!await currentQueuedActor(client,actor.id,projectId,queueCredential(actor))) throw formMissing();
    await this.exports.currentActor(client,job).catch(error=>{
      if (error instanceof ApiError && error.getStatus()===403) throw formMissing();
      throw error;
    });
    await this.exports.checkPolicy(client,projectId);
    const selection=await this.exports.searchScope(actor,projectId,client,job.request);
    return {job,selection};
  }

  private async *records(client:PoolClient,actor:Actor,job:ExportRecord,scope:ExportIssueScope,language:ExportLanguage,
    headers:string[],columns:Map<string,number>) {
    const values:unknown[]=[];
    const bind=(value:unknown)=>'$'+values.push(value);
    const projectId=job.project_id;
    const readable=this.exports.readableForms(actor,projectId,scope,bind);
    const components=await this.access.can(actor,'components.view',{projectId},client,'read');
    await client.query(`DECLARE bulk_form_responses NO SCROLL CURSOR FOR
      SELECT f.id,f.issue_id,i.type_id,p.key||'-'||i.number AS key,f.template_id,f.name,f.status,f.fields,f.answers
      FROM form_export_targets t JOIN issue_forms f ON f.id=t.form_id
      JOIN (${readable}) i ON i.id=f.issue_id JOIN projects p ON p.id=i.project_id
      WHERE t.job_id=${bind(job.id)} AND f.status IN ('submitted','locked')
      ORDER BY t.form_id`,values);
    const emptyFiles=new Map<string,string>();
    for (;;) {
      const {rows}=await client.query<SourceRow>('FETCH FORWARD '+pageSize+' FROM bulk_form_responses');
      if (!rows.length) break;
      await this.present(client,actor,projectId,rows,components);
      const attachments=await this.attachmentNames(client,projectId,rows);
      const batch=rows.map(row=>{
        const cells:ColumnCell[]=[ [0,row.key],[1,row.name],[2,responseWorkbookLabels(language,row.status).status] ];
        for (const field of row.fields) {
          if (field.kind==='section') continue;
          const columnKey=row.template_id+':'+field.id;
          if (!columns.has(columnKey)) {
            if (headers.length===maximumColumns) throw exportLimit();
            columns.set(columnKey,headers.length);
            headers.push(job.request.templateId?field.label:row.name+' · '+field.label);
          }
          const value=answerCell(field,row.answers[field.id],attachments.get(row.issue_id)??emptyFiles);
          if (value!=='') cells.push([columns.get(columnKey)!,value]);
        }
        return JSON.stringify(cells);
      });
      yield {data:batch.join('\n')+'\n',rows:batch.length};
      if (rows.length<pageSize) break;
    }
  }

  private async present(client:PoolClient,actor:Actor,projectId:string,rows:SourceRow[],components:boolean) {
    const custom=new Set(rows.flatMap(row=>row.fields.flatMap(field=>
      typeof field.mapping==='object' ? [field.mapping.customFieldId] : [])));
    const permitted=await this.visibleCustomFields(client,projectId,rows,custom);
    const references=await this.refs.available(client,actor,projectId,rows.flatMap(row=>row.fields));
    for (const row of rows) {
      const masked=row.fields.filter(field=>{
        const target=field.mapping;
        if (typeof target==='object') return permitted.has(row.type_id+':'+target.customFieldId);
        return components || (target!=='components' && target!=='affectedServices');
      });
      const scoped=scopedFormFields(masked,references);
      row.answers=scopedFormAnswers(scoped,row.answers);
      row.fields=visibleFormFields(scoped,row.answers);
    }
  }

  private async visibleCustomFields(client:PoolClient,projectId:string,rows:SourceRow[],custom:Set<string>) {
    if (!custom.size) return new Set<string>();
    const {rows:permitted}=await client.query<{type_id:string;id:string}>(`
      SELECT type_id,d.id FROM unnest($1::uuid[]) AS t(type_id)
      CROSS JOIN customfield_definitions d
      WHERE d.id=ANY($2::uuid[]) AND customfield_visible(d,$3,type_id)`,
    [[...new Set(rows.map(row=>row.type_id))],[...custom],projectId]);
    return new Set(permitted.map(row=>row.type_id+':'+row.id));
  }

  private async attachmentNames(client:PoolClient,projectId:string,rows:SourceRow[]) {
    const names=new Map<string,Map<string,string>>();
    const refs=rows.flatMap(row=>formAttachmentIds(row.fields,row.answers).map(id=>[row.issue_id,id]));
    if (!refs.length) return names;
    const {rows:files}=await client.query<{id:string;name:string;issue_id:string}>(`
      SELECT a.id,a.name,a.issue_id FROM issue_attachments a
      WHERE (a.issue_id,a.id) IN (SELECT * FROM unnest($1::uuid[],$2::uuid[]))
        AND $3::uuid NOT IN (SELECT policy_blocked_projects('attachments'))`,
    [refs.map(([issue])=>issue),refs.map(([,id])=>id),projectId]);
    for (const file of files) {
      const lookup=names.get(file.issue_id)??new Map<string,string>();
      lookup.set(file.id,file.name);
      names.set(file.issue_id,lookup);
    }
    return names;
  }

  private async *sheetRows(headers:string[],input:NodeJS.ReadableStream) {
    const lines=createInterface({input,crlfDelay:Infinity});
    try {
      yield headers;
      for await (const line of lines) {
        const cells:WorkbookCell[]=[];
        for (const [column,value] of JSON.parse(line) as ColumnCell[]) cells[column]=value;
        yield cells;
      }
    } finally {
      lines.close();
    }
  }
}
