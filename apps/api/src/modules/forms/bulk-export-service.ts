import {Inject,Injectable} from '@nestjs/common';
import {setTimeout as delay} from 'node:timers/promises';
import type {Actor,FormExportJob,FormExportRequest} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService,ApiError,Database,wakeWorkOnCommit} from '../../core';
import {currentQueuedActor,queueCredential,type QueuedCredential} from '../../core/queued-actor';
import {positiveSetting,requireLiveMutationToken} from '../../core/token-admission';
import {QueryService,SavedFilters} from '../query';
import {formMissing} from './fields';
import {findFormTemplate} from './store';

export type ExportRecord = {
  id:string; project_id:string; actor_id:string; credential:QueuedCredential; request:FormExportRequest;
  state:FormExportJob['state']; error_code:string|null;
};
export type ExportLease=ExportRecord & {lease_id:string;attempts:number};
export type ExportIssueScope = {sql:string;values:readonly unknown[]};
type Param = (value:unknown)=>string;

const waitForRoom=new Error('Wait for export capacity');
export const bulkFormExportWork = 'forms.bulk-export';

export const exportInProgress=()=>new ApiError(409,'FORM_EXPORT_IN_PROGRESS','The spreadsheet is still being prepared');
export const exportFailed=()=>new ApiError(409,'FORM_EXPORT_FAILED','This spreadsheet could not be prepared');
export const exportLimit=()=>new ApiError(422,'FORM_EXPORT_LIMIT','Reduce the number of form responses and try again');
export const exportRevoked=()=>new ApiError(403,'FORM_EXPORT_REVOKED','The export credential is unavailable');

function bindExportScope(scope:ExportIssueScope,bind:Param) {
  const bindings=scope.values.map(bind);
  return scope.sql.replace(/\$(\d+)/g,(_match,index:string)=>bindings[Number(index)-1]!);
}

@Injectable()
export class BulkFormExports {
  private readonly projectLimit=positiveSetting('FORMS_EXPORT_PROJECT_ACTIVE_JOBS',4);
  private readonly lifetimeHours=positiveSetting('FORMS_EXPORT_RETENTION_HOURS',24);
  readonly maxRows=Math.min(positiveSetting('FORMS_EXPORT_MAX_ROWS',50_000),1_048_575);

  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(QueryService) private readonly queries:QueryService,@Inject(SavedFilters) private readonly filters:SavedFilters) {}

  private result(job:ExportRecord):FormExportJob {
    return {id:job.id,state:job.state,errorCode:job.error_code};
  }

  async checkPolicy(client:PoolClient,projectId:string) {
    const {rowCount}=await client.query("SELECT 1 FROM policy_blocked_projects('export') blocked(id) WHERE id=$1",[projectId]);
    if (rowCount) throw new ApiError(403,'POLICIES_EXPORT_DENIED','Data policy prohibits exporting these issues');
  }

  async searchScope(actor:Actor,projectId:string,client:PoolClient,request:FormExportRequest) {
    const bounded={...actor,readProjectId:projectId};
    if (!(request.tql || request.filterId)) return {actor:bounded,q:''};
    if (!await this.access.can(actor,'query.search',{},client,'read'))
      throw new ApiError(403,'FORBIDDEN','Search permission required');
    const filter=request.filterId ? await this.filters.find(actor,request.filterId,client) : undefined;
    const readProject=filter?.share.kind==='public'?filter.share.id:undefined;
    if (readProject && readProject!==projectId) throw formMissing();
    return {actor:bounded,q:request.tql ?? filter?.q ?? ''};
  }

  async enqueue(actor:Actor,projectId:string,request:FormExportRequest,signal:AbortSignal) {
    const deadline=performance.now()+1000;
    for (;;) {
      try {
        return await this.db.transaction(async ({client})=>{
          await this.access.lockPermissionChanges(client,'shared');
          await this.access.requireProject(actor,'forms.manage',projectId,client,undefined,'write');
          await requireLiveMutationToken(client,actor,projectId);
          await this.checkPolicy(client,projectId);
          if (request.templateId) await findFormTemplate(client,request.templateId,projectId);
          const selection=await this.searchScope(actor,projectId,client,request);
          if (selection.q) await this.queries.validateInTransaction(client,selection.actor,selection.q);
          await client.query('INSERT INTO form_export_turns(project_id) VALUES($1) ON CONFLICT DO NOTHING',[projectId]);
          await client.query('SELECT project_id FROM form_export_turns WHERE project_id=$1 FOR UPDATE',[projectId]);
          const {rows:[job]}=await client.query<ExportRecord>(`
            INSERT INTO form_export_jobs(project_id,actor_id,credential,request,expires_at)
            SELECT $1,$2,$3,$4,statement_timestamp()+$5*interval '1 hour'
            WHERE (SELECT count(*) FROM form_export_jobs WHERE project_id=$1 AND state IN ('queued','running')
              AND expires_at>statement_timestamp())<$6
            RETURNING id,state,error_code`,
          [projectId,actor.id,queueCredential(actor),request,this.lifetimeHours,this.projectLimit]);
          if (!job) throw waitForRoom;
          wakeWorkOnCommit(client,bulkFormExportWork);
          return this.result(job);
        });
      } catch (error) {
        if (error!==waitForRoom) throw error;
        if (performance.now()>=deadline)
          throw new ApiError(429,'FORM_EXPORT_BUSY','The project export queue is full. Try again shortly');
        if (signal.aborted) throw new ApiError(499,'CLIENT_CLOSED_REQUEST','The client closed the request');
        await delay(100,undefined,{signal}).catch(()=>undefined);
      }
    }
  }

  async find(actor:Actor,projectId:string,id:string,client:Pick<PoolClient,'query'>=this.db.pool) {
    const {rows:[job]}=await client.query<ExportRecord>(`
      SELECT id,project_id,actor_id,credential,request,state,error_code FROM form_export_jobs
      WHERE id=$1 AND project_id=$2 AND actor_id=$3 AND expires_at>statement_timestamp()`,[id,projectId,actor.id]);
    if (!job) throw formMissing();
    return job;
  }

  async status(actor:Actor,projectId:string,id:string) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const job=await this.find(actor,projectId,id,client);
      if (job.request.filterId) await this.searchScope(actor,projectId,client,job.request);
      return this.result(job);
    });
  }

  async currentActor(client:Pick<PoolClient,'query'>,job:ExportRecord) {
    const actor=await currentQueuedActor(client,job.actor_id,job.project_id,job.credential);
    if (!actor || !await this.access.can(actor,'forms.manage',{projectId:job.project_id},client,'read'))
      throw exportRevoked();
    return actor;
  }

  // Both selection and subsequent download add the per-issue read grant to
  // the core issue visibility fragment. The grant is evaluated once per project.
  readableForms(actor:Actor,projectId:string,scope:ExportIssueScope,bind:Param) {
    const issues=bindExportScope(scope,bind);
    const grants=this.access.issueReadGrantScope(actor,'forms.read');
    const grantsSql=bindExportScope(grants,bind);
    const project=bind(projectId);
    const person=bind(actor.id);
    return `WITH grants AS MATERIALIZED (SELECT * FROM (${grantsSql}) g WHERE g.id=${project})
      SELECT i.* FROM (${issues}) i JOIN grants g ON g.id=i.project_id
      WHERE i.project_id=${project} AND (g.general OR g.author AND i.author_id=${person}
        OR g.assignee AND i.assignee_id=${person})`;
  }

  async selectTargets(job:ExportRecord,signal:AbortSignal) {
    const actor=await this.currentActor(this.db.pool,job);
    const selection=await this.db.transaction(async ({client})=>
      this.searchScope(actor,job.project_id,client,job.request));
    return this.queries.exportSnapshot(actor,selection.q,async (client,plan,_catalog,reader)=>{
      const values:unknown[]=[];
      const bind=(value:unknown)=>'$'+values.push(value);
      const scope={sql:plan.selectMatches('i.id,i.project_id,i.author_id,i.assignee_id'),values:plan.values};
      const readable=this.readableForms(reader,job.project_id,scope,bind);
      const template=job.request.templateId?'AND f.template_id='+bind(job.request.templateId):'';
      const {rows}=await client.query<{id:string}>(`
        SELECT f.id FROM (${readable}) i JOIN issue_forms f ON f.issue_id=i.id
        WHERE f.status IN ('submitted','locked') ${template}
        LIMIT ${bind(this.maxRows+1)}`,values);
      if (rows.length>this.maxRows) throw exportLimit();
      return rows.map(row=>row.id);
    },signal,async client=>{
      const currentActor=await this.currentActor(client,job);
      await this.checkPolicy(client,job.project_id);
      const current=await this.searchScope(currentActor,job.project_id,client,job.request);
      if (current.q!==selection.q) throw filterChanged();
      return current.actor;
    });
  }
}

export const filterChanged=()=>new ApiError(409,'FORM_EXPORT_FILTER_CHANGED','The saved filter changed during export');
