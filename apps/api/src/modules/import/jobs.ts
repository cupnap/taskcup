import {Inject, Injectable} from '@nestjs/common';
import {
  importJobInputSchema, importRunInputSchema, importSettingsSchema, type Actor, type ImportJob, type ImportJobOptions,
  type ImportPreview, type ImportRemoteJobInput, type ImportSettings, type ImportSourceMatches,
} from '@taskcup/shared';
import {createHash} from 'node:crypto';
import {Readable} from 'node:stream';
import {setTimeout as sleep} from 'node:timers/promises';
import {AccessService, ApiError, Database, parse, wakeWorkOnCommit, type Transaction} from '../../core';
import {currentQueuedActor,queueCredential,type QueuedCredential} from '../../core/queued-actor';
import {requireLiveMutationToken} from '../../core/token-admission';
import {assertImportMapping} from './preview';
import type {RemoteCheckpoint} from './remote-snapshot';
import {visibleSourcePlan,type SourceMatchSample} from './source-plan';

type RemoteSelection = Pick<ImportRemoteJobInput,'connectionId'|'sourceId'|'destination'>;
export const importWork = 'import.jobs';

export type JobRow = {
  id:string; actor_id:string; project_id:string|null; owner_key:string; credential:QueuedCredential;
  options:ImportJobOptions & {sourceMatches?:ImportSourceMatches}; mode:ImportJob['mode']; state:'uploading'|'running'|ImportJob['state'];
  digest:string|null; remote:RemoteSelection|null; report:ImportPreview|null; source_values:ImportJob['sourceValues'];
  source_namespace:string|null; source_plan:ImportJob['sourcePlan'];
  source_warnings:(SourceMatchSample|ImportJob['sourceWarnings'][number])[]|null;
  total:number; processed:number; created:number; updated:number; skipped:number; attempts:number;
  error_code:string|null; lease:string|null; remote_checkpoint:RemoteCheckpoint|null;
};

const settingsColumns = `max_file_bytes AS "maxFileBytes",max_unpacked_bytes::float8 AS "maxUnpackedBytes",
  max_sheet_rows AS "maxSheetRows",active_per_user AS "activePerUser",
  active_per_project AS "activePerProject",allow_user_creation AS "allowUserCreation",
  allow_project_role_grants AS "allowProjectRoleGrants",version`;
const missing = () => new ApiError(404,'NOT_FOUND','Resource not found');
const denied = () => new ApiError(403,'FORBIDDEN','Permission denied');
const active = `state IN ('uploading','queued','running')
  AND (state<>'uploading' OR NOT (options ? 'legacyPreview') OR ready_at>statement_timestamp())`;
const chunkSize = 1024 * 1024;

async function waitForImportSlot<T>(reserve:()=>Promise<T>):Promise<T> {
  const deadline = Date.now()+10_000;
  for (;;) {
    try { return await reserve(); }
    catch (error) {
      if (!(error instanceof ApiError) || error.getStatus() !== 429 || Date.now() >= deadline) throw error;
      await sleep(150);
    }
  }
}

export function completeImport(tx:Transaction,job:JobRow,state:'completed'|'cancelled'|'failed') {
  if (job.mode !== 'import' || !job.report) return;
  tx.publish({type:'import.completed',payload:{
    jobId:job.id,actorId:job.actor_id,status:state,...(job.project_id ? {projectId:job.project_id} : {}),
  }});
}

const importJobView = (job:JobRow,source?:Pick<ImportJob,'sourceWarnings'|'sourcePlan'>):ImportJob => ({
  id:job.id, mode:job.mode,
  state:job.state === 'running' ? job.report ? 'importing' : 'validating' : job.state === 'uploading' ? 'queued' : job.state,
  total:job.total,processed:job.processed,created:job.created,updated:job.updated,skipped:job.skipped,
  errorCode:job.error_code,report:job.report,sourceValues:job.source_values,
  sourceWarnings:source?.sourceWarnings ?? [],sourcePlan:source?.sourcePlan ?? null,
});

@Injectable()
export class ImportJobs {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService) {}

  settings(client:Pick<Transaction['client'],'query'> = this.db.pool) {
    return client.query<ImportSettings>('SELECT '+settingsColumns+' FROM import_settings').then(({rows}) => rows[0]!);
  }

  async updateSettings(actor:Actor,body:unknown) {
    const input = parse(importSettingsSchema,body);
    return this.db.transaction(async tx => {
      await this.authorize(tx,actor,null);
      const {rows:[saved]} = await tx.client.query<ImportSettings>(
        `UPDATE import_settings SET max_file_bytes=$2, active_per_user=$3, active_per_project=$4,
         allow_user_creation=$5,allow_project_role_grants=$6,max_unpacked_bytes=$7,max_sheet_rows=$8,version=version+1
         WHERE version=$1 AND version<2147483647 RETURNING ${settingsColumns}`,
        [input.version,input.maxFileBytes,input.activePerUser,input.activePerProject,input.allowUserCreation,input.allowProjectRoleGrants,
          input.maxUnpackedBytes,input.maxSheetRows],
      );
      if (!saved) throw new ApiError(409,'CONFLICT','Import settings changed. Reload and try again');
      return saved;
    });
  }

  async requireWrite(actor:Actor,projectId:string|null, client?:Transaction['client']) {
    if (projectId) {
      await this.access.requireProject(actor,'import.project',projectId,client);
      await this.access.requireProject(actor,'issue.create',projectId,client);
    } else if (!await this.access.can(actor,'import.system',{},client)) throw denied();
  }

  // Reading an own job stays possible after the project is archived, so a failed import shows why.
  private async requireView(actor:Actor,projectId:string|null) {
    if (projectId) await this.access.requireProject(actor,'import.project',projectId,this.db.pool,undefined,'read');
    else if (!await this.access.can(actor,'import.system',{})) throw denied();
  }

  async authorize(tx:Transaction,actor:Actor,projectId:string|null) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    await this.authorizeLocked(tx,actor,projectId);
  }

  private async authorizeLocked(tx:Transaction,actor:Actor,projectId:string|null) {
    await requireLiveMutationToken(tx.client,actor,projectId ?? undefined);
    await this.requireWrite(actor,projectId,tx.client);
  }

  async resumeActor(tx:Transaction,job:JobRow) {
    await this.access.lockPermissionChanges(tx.client,'shared');
    const actor = await currentQueuedActor(tx.client,job.actor_id,job.project_id,job.credential);
    if (!actor) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    await this.authorizeLocked(tx,actor,job.project_id);
    return actor;
  }

  private async reserve(tx:Transaction, actor:Actor, projectId:string|null) {
    projectId = projectId?.toLowerCase() ?? null;
    const owner = projectId ? 'project:'+projectId : 'admin:'+actor.id;
    await tx.client.query("SELECT pg_advisory_xact_lock(hashtext('import.actors'),hashtext($1))",[actor.id]);
    if (projectId) await tx.client.query("SELECT pg_advisory_xact_lock(hashtext('import.projects'),hashtext($1))",[projectId]);
    const limits = await this.settings(tx.client);
    const {rows:[usage]} = await tx.client.query<{actor:number;project:number}>(
      `SELECT (SELECT count(*)::int FROM import_jobs WHERE actor_id=$1 AND ${active}) AS actor,
         (SELECT count(*)::int FROM import_jobs WHERE project_id=$2 AND ${active}) AS project`,[actor.id,projectId],
    );
    if (usage!.actor >= limits.activePerUser || usage!.project >= limits.activePerProject)
      throw new ApiError(429,'IMPORT_JOB_LIMIT','Wait for an import to finish or cancel it');
    await tx.client.query('INSERT INTO import_job_owners(owner_key) VALUES($1) ON CONFLICT DO NOTHING',[owner]);
    return {owner,limits};
  }

  async stage(actor:Actor,projectId:string|null,source:Readable) {
    const {id,limit} = await waitForImportSlot(() => this.beginUpload(actor,projectId));
    try {
      const {digest,size} = await this.writeChunks(source,limit,(ordinal,bytes) => this.saveChunk(id,ordinal,bytes));
      if (!size) throw new ApiError(400,'INVALID_INPUT','Select a non-empty import file');
      return {id,digest,size};
    } catch (error) {
      await this.removeUpload(id);
      throw error;
    }
  }

  private beginUpload(actor:Actor,projectId:string|null,legacyPreview=false) {
    return this.db.transaction(async tx => {
      await this.authorize(tx,actor,projectId);
      const {owner,limits} = await this.reserve(tx,actor,projectId);
      const {rows:[job]} = await tx.client.query<{id:string}>(
        `INSERT INTO import_jobs(actor_id,project_id,owner_key,credential,options,mode,ready_at)
         VALUES($1,$2,$3,$4,$5,'preview',clock_timestamp()+interval '1 minute') RETURNING id`,
        [actor.id,projectId,owner,queueCredential(actor),legacyPreview ? {legacyPreview:true} : {}],
      );
      return {id:job!.id,limit:limits.maxFileBytes};
    });
  }

  async withPreviewSlot<T>(actor:Actor,projectId:string|null,work:()=>Promise<T>):Promise<T> {
    const {id} = await waitForImportSlot(() => this.beginUpload(actor,projectId,true));
    try { return await work(); }
    finally { await this.removeUpload(id); }
  }

  private async writeChunks(source:AsyncIterable<unknown>,limit:number,save:(ordinal:number,bytes:Buffer)=>Promise<unknown>) {
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(chunkSize);
    let size = 0;
    let used = 0;
    let ordinal = 0;
    for await (const item of source) {
      const bytes = item as Buffer;
      size += bytes.length;
      if (size > limit) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Import file exceeds the configured size limit');
      hash.update(bytes);
      for (let offset=0;offset<bytes.length;) {
        const copied = bytes.copy(buffer,used,offset,offset+chunkSize-used);
        offset += copied;
        used += copied;
        if (used === chunkSize) {
          await save(ordinal++,buffer);
          used = 0;
        }
      }
    }
    if (used) await save(ordinal,buffer.subarray(0,used));
    return {digest:hash.digest('hex'),size};
  }

  private async saveChunk(id:string,ordinal:number,bytes:Buffer) {
    await this.db.pool.query(
      `WITH upload AS (UPDATE import_jobs SET updated_at=clock_timestamp() WHERE id=$1 AND state='uploading' RETURNING id)
       INSERT INTO import_file_chunks(job_id,ordinal,bytes) SELECT id,$2,$3 FROM upload`,[id,ordinal,bytes],
    );
  }

  async removeUpload(id:string) {
    await this.db.pool.query("DELETE FROM import_jobs WHERE id=$1 AND state='uploading'",[id]);
  }

  async submit(actor:Actor,projectId:string|null,id:string,digest:string,configuration:unknown) {
    const options = parse(importJobInputSchema,configuration);
    if (options.mapping) assertImportMapping(options.mapping,!projectId);
    if (options.format === 'csv' && options.mode === 'import' && !options.mapping)
      throw new ApiError(400,'IMPORT_MAPPING_REQUIRED','Map the CSV columns first');
    return this.db.transaction(async tx => {
      await this.authorize(tx,actor,projectId);
      const settings = await this.settings(tx.client);
      await this.requireOptions(tx,actor,projectId,options,settings);
      const {rows:[job]} = await tx.client.query<JobRow>(
        `UPDATE import_jobs SET options=$4,mode=$5,digest=$6,state='queued',ready_at=clock_timestamp(),updated_at=clock_timestamp()
         WHERE id=$1 AND actor_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid AND state='uploading' RETURNING *`,
        [id,actor.id,projectId,options,options.mode,digest],
      );
      if (!job) throw missing();
      wakeWorkOnCommit(tx.client,importWork);
      return importJobView(job);
    });
  }

  async submitRemote(actor:Actor,projectId:string|null,input:ImportRemoteJobInput & {namespace:string}) {
    const {connectionId,sourceId,destination,namespace} = input;
    const options = parse(importJobInputSchema,{...input.options,encoding:'utf-8'});
    if (options.mapping) assertImportMapping(options.mapping,!projectId);
    if ((projectId === null) !== (destination !== undefined))
      throw new ApiError(400,'INVALID_INPUT','Select a destination project for a system import');
    return waitForImportSlot(() => this.db.transaction(async tx => {
      await this.authorize(tx,actor,projectId);
      const {owner,limits} = await this.reserve(tx,actor,projectId);
      await this.requireOptions(tx,actor,projectId,options,limits);
      const {rows:[job]} = await tx.client.query<JobRow>(
        `INSERT INTO import_jobs(actor_id,project_id,owner_key,credential,options,mode,digest,remote,state)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,'queued') RETURNING *`,
        [actor.id,projectId,owner,queueCredential(actor),options,options.mode,namespace,{connectionId,sourceId,destination}],
      );
      wakeWorkOnCommit(tx.client,importWork);
      return importJobView(job!);
    }));
  }

  private async requireOptions(tx:Transaction,actor:Actor,projectId:string|null,options:ImportJobOptions,settings:ImportSettings) {
    if (options.createUsers && (projectId || !settings.allowUserCreation ||
        !await this.access.can(actor,'admin.users.manage',{},tx.client))) throw denied();
    if (options.grantProjectRoles && (projectId || !settings.allowProjectRoleGrants)) throw denied();
  }

  private async own(client:Pick<Transaction['client'],'query'>,actor:Actor,projectId:string|null,id:string,lock = false) {
    const {rows:[job]} = await client.query<JobRow>(
      `SELECT * FROM import_jobs WHERE id=$1 AND actor_id=$2 AND project_id IS NOT DISTINCT FROM $3::uuid
       AND ($4::uuid IS NULL OR credential->>'tokenId'=$4::text) AND state<>'uploading' ${lock ? 'FOR UPDATE' : ''}`,
      [id,actor.id,projectId,actor.token?.id ?? null],
    );
    if (!job) throw missing();
    return job;
  }

  async status(actor:Actor,projectId:string|null,id:string) {
    await this.requireView(actor,projectId);
    const job = await this.own(this.db.pool,actor,projectId,id);
    if (job.mode !== 'preview' || !job.source_plan) return importJobView(job);
    const source = job.source_warnings?.length ? await this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      return visibleSourcePlan(client,this.access,actor,job);
    }) : await visibleSourcePlan(this.db.pool,this.access,actor,job);
    return importJobView(job,source);
  }

  async report(actor:Actor,projectId:string|null,id:string) {
    await this.requireView(actor,projectId);
    const job = await this.own(this.db.pool,actor,projectId,id);
    if (!job.report) throw new ApiError(409,'IMPORT_NOT_READY','Validate the import first');
    return Readable.from(this.reportChunks(id,job.report));
  }

  private async *reportChunks(id:string,report:ImportPreview) {
    const {problems:_sample,...summary} = report;
    yield JSON.stringify(summary).slice(0,-1)+',"problems":[';
    let after = -1;
    for (;;) {
      const {rows} = await this.db.pool.query<{ordinal:number;problem:string}>(
        `SELECT ordinal,problem::text FROM import_job_problems
         WHERE job_id=$1 AND ordinal>$2 AND ordinal<$3 ORDER BY ordinal LIMIT 200`,[id,after,report.problemCount],
      );
      if (!rows.length) break;
      yield (after < 0 ? '' : ',')+rows.map(row => row.problem).join(',');
      after = rows.at(-1)!.ordinal;
    }
    yield ']}';
  }

  async cancel(actor:Actor,projectId:string|null,id:string) {
    return this.db.transaction(async tx => {
      await this.authorize(tx,actor,projectId);
      const job = await this.own(tx.client,actor,projectId,id,true);
      if (!['queued','running','ready'].includes(job.state)) return importJobView(job);
      const {rows:[cancelled]} = await tx.client.query<JobRow>(
        `UPDATE import_jobs SET state='cancelled',lease=NULL,updated_at=clock_timestamp() WHERE id=$1 RETURNING *`,[id],
      );
      completeImport(tx,job,'cancelled');
      await tx.client.query('DELETE FROM import_file_chunks WHERE job_id=$1',[id]);
      if (job.remote) {
        await tx.client.query('DELETE FROM import_remote_responses WHERE job_id=$1',[id]);
        await tx.client.query('DELETE FROM import_remote_visited WHERE job_id=$1',[id]);
      }
      wakeWorkOnCommit(tx.client,importWork);
      return importJobView(cancelled!);
    });
  }

  async run(actor:Actor,projectId:string|null,id:string,body:unknown) {
    const {sourceMatches} = parse(importRunInputSchema,body === undefined ? {} : body);
    return waitForImportSlot(() => this.db.transaction(async tx => {
      await this.authorize(tx,actor,projectId);
      const job = await this.own(tx.client,actor,projectId,id,true);
      if (job.mode === 'import') return importJobView(job);
      if (job.state !== 'ready' || job.report?.valid == null)
        throw new ApiError(409,'IMPORT_NOT_READY','Validate a configured import first');
      // A ready dry run does not hold an active slot.
      await this.reserve(tx,actor,projectId);
      const {rows:[queued]} = await tx.client.query<JobRow>(
        `UPDATE import_jobs SET mode='import',credential=$2,state='queued',processed=total-(report->>'valid')::int,
          options=options||jsonb_build_object('sourceMatches',$3::text),
          ready_at=clock_timestamp(),updated_at=clock_timestamp()
         WHERE id=$1 RETURNING *`,[id,queueCredential(actor),sourceMatches],
      );
      wakeWorkOnCommit(tx.client,importWork);
      return importJobView(queued!);
    }));
  }
}
