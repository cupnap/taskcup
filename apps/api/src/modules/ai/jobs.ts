import {createHash} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {Inject,Injectable,Logger} from '@nestjs/common';
import type {Actor,AiJob,AiJobInput,AiOutput} from '@taskcup/shared';
import {AccessService,ApiError,Database,errorDiagnostics,type Transaction} from '../../core';
import {restrictMcpActor} from '../../core/data-policy';
import {fairQueueCtes} from '../../core/fair-queue';
import {currentQueuedActor,queueCredential,type QueuedCredential} from '../../core/queued-actor';
import {SecretStore} from '../secrets';
import {AiProviderFailure,zeroMeter,type AiAnswer,type AiMeter} from './provider';
import {AiConfiguration,aiDisabled,isEmbeddingJob,type AiConnection} from './settings';
import {AiActionFailure,AiTasks,aiContextChanged,aiNotFound,type AiContextAccess,type AiTask} from './tasks';
import {AiUsage,aiUtcMonth} from './usage';

const ref=(id:string)=>({namespace:'ai.job',reference:id});
export const aiAttemptLimit=4;
export const aiWork = 'ai.jobs';
const leaseTime="interval '45 seconds'";
const columns='id,user_id,credential,feature,settings_version,month::text,status,error,attempts,lease,reservation_released,cardinality(provider_receipts)>0 AS answered';
const ready="j.status IN ('queued','running','sending') AND j.available_at<=statement_timestamp() AND j.expires_at>statement_timestamp()";
const ownerAvailable=(owner:string)=>`NOT EXISTS (
  SELECT FROM ai_jobs leased WHERE leased.user_id=${owner} AND leased.status IN ('running','sending')
  AND leased.available_at>statement_timestamp()
)`;
const fairClaim=fairQueueCtes({
  table:'ai_jobs',owners:'ai_job_owners',ownerColumn:'user_id',dispatchSequence:'ai_job_dispatch_order',
  ready,orderBy:'j.available_at,j.id',ownerAvailable:ownerAvailable('o.user_id'),skipLockedOwner:true,
});
export type AiJobRecord={
  id:string;user_id:string|null;credential:QueuedCredential & {mcp?:true};feature:AiJob['feature'];settings_version:number;
  month:string;status:AiJob['status']|'sending';error:AiJob['error'];attempts:number;lease:string|null;
  reservation_released:boolean;answered:boolean;
};
type Stored={input:AiJobInput;configuration?:string;answer?:string;output?:AiOutput;access?:AiContextAccess;proof?:string};
type Result={output:AiOutput;access:AiContextAccess};
type Outcome=Result|{error:NonNullable<AiJob['error']>};
const projection=(job:AiJobRecord,output:AiOutput|null=null):AiJob=>({
  id:job.id,feature:job.feature,status:job.status==='sending'?'running':job.status,output,error:job.error,
});
class QueueFull extends Error {}
// Jobs completed before context IDs were recorded have only the old proof.
const legacyProof=(task:AiTask)=>createHash('sha256')
  .update(JSON.stringify([task.access.target,task.context,task.instructions])).digest('hex');

@Injectable()
export class AiJobs {
  constructor(@Inject(Database) readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(AiConfiguration) private readonly settings:AiConfiguration,@Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(AiUsage) private readonly usage:AiUsage,@Inject(AiTasks) private readonly tasks:AiTasks) {}

  async create(actor:Actor,input:AiJobInput,record?:(tx:Transaction,job:AiJob)=>Promise<void>,channel?:'mcp') {
    if (input.feature==='agent') throw aiNotFound();
    const deadline=performance.now()+2000;
    for (;;) {
      try {
        return await this.db.transaction(async tx=>{
          const job=await this.enqueue(tx,actor,input,channel);
          await record?.(tx,job);
          return job;
        });
      } catch (error) {
        if (!(error instanceof QueueFull)) throw error;
        const remaining=deadline-performance.now();
        if (remaining<=0) throw new ApiError(429,'AI_BUSY','Too many pending AI jobs');
        await wait(Math.min(150,remaining));
      }
    }
  }

  createFromMcp(actor:Actor,input:Extract<AiJobInput,{feature:'semanticSearch'}>) {
    if (!actor.token) throw aiNotFound();
    return this.create(actor,input,undefined,'mcp');
  }

  createAgentJob(tx:Transaction,actor:Actor,input:Extract<AiJobInput,{feature:'agent'}>) {
    return this.enqueue(tx,actor,input);
  }

  private async enqueue({client,publish}:Transaction,actor:Actor,input:AiJobInput,channel?:'mcp') {
    const config=await this.settings.config(client,true);
    // Event-driven agent calls are already accepted by their initiating
    // operation. They wait in the durable queue and reserve credit at dispatch.
    const deferred=input.feature==='agent';
    if (!deferred) {
      if (!this.settings.allows(config,input.feature)) throw aiDisabled();
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,2950))',[actor.id]);
      const count=await client.query(`SELECT id FROM ai_jobs WHERE user_id=$1 AND feature<>'agent'
        AND status IN ('queued','running','sending') LIMIT 3`,[actor.id]);
      if ((count.rowCount??0)>=3) throw new QueueFull();
      await this.tasks.checkAdmission(actor,input,client);
    }
    const month=deferred?null:await this.usage.reserve(client,actor.id,config);
    await client.query('INSERT INTO ai_job_owners(user_id) VALUES($1) ON CONFLICT DO NOTHING',[actor.id]);
    const credential={...queueCredential(actor),...(channel==='mcp' && {mcp:true})};
    const {rows:[job]}=await client.query<AiJobRecord>(`INSERT INTO ai_jobs(user_id,credential,feature,settings_version,month,reservation_released)
      VALUES($1,$2,$3,$4,coalesce($5::date,${aiUtcMonth}),$5::date IS NULL) RETURNING `+columns,
    [actor.id,JSON.stringify(credential),input.feature,config.version,month]);
    const configuration=this.settings.jobConfiguration(config,input.feature);
    await this.secrets.put(client,ref(job!.id),JSON.stringify({input,configuration}));
    publish({type:'ai.job.queued',payload:{id:job!.id}});
    return projection(job!);
  }

  read(actor:Actor,id:string,channel?:'mcp'):Promise<AiJob> {
    return this.db.transaction<AiJob>(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const {rows:[job]}=await client.query<AiJobRecord>(`SELECT ${columns} FROM ai_jobs
        WHERE id=$1 AND user_id=$2 AND expires_at>statement_timestamp()`,[id,actor.id]);
      if (!job || job.feature==='agent' || job.feature==='chat' || (channel==='mcp' && !job.credential.mcp) ||
        job.credential.sessionId!==(actor.sessionId||null) || job.credential.tokenId!==(actor.token?.id??null)) throw aiNotFound();
      if (job.status!=='succeeded') return projection(job);
      try {
        const stored=await this.stored(job,client);
        if (!stored.output) throw aiContextChanged();
        const current=await this.actor(job,stored.input,client,'read');
        if (stored.access) await this.tasks.verify(current,stored.input,stored.access,client);
        else {
          const task=await this.tasks.prepare(current,stored.input,client);
          if (legacyProof(task)!==stored.proof) throw aiContextChanged();
        }
        if (stored.output.feature==='tql') {
          const task=await this.tasks.prepare(current,stored.input,client);
          await task.output?.(stored.output.query,current);
        }
        return projection(job,stored.output);
      } catch (error) {
        // Access can return. The worker has already settled the reservation.
        const code=this.jobError(error,job.feature);
        return {...projection(job),status:'failed',error:job.feature==='tql' && code==='AI_INVALID_RESULT'?'AI_CONTEXT_CHANGED':code};
      }
    });
  }

  async ownedJob(actor:Actor,id:string,feature:AiJob['feature'],client:AiConnection,lock=false) {
    const {rows:[job]}=await client.query<AiJobRecord>(`SELECT ${columns} FROM ai_jobs
      WHERE id=$1 AND user_id=$2 AND feature=$3 AND expires_at>statement_timestamp()${lock?' FOR UPDATE':''}`,[id,actor.id,feature]);
    if (!job) throw aiNotFound();
    if (job.credential.tokenId!==(actor.token?.id??null)) throw aiNotFound();
    const stored=await this.stored(job,client).catch(error=>{
      if (job.status==='failed' && error instanceof ApiError && error.getStatus()===404) return null;
      throw error;
    });
    if (!stored) return {job:projection(job),input:null,access:null};
    if (job.status!=='succeeded') return {job:projection(job),input:stored.input,access:null};
    try {
      if (!stored.access || !stored.output) throw aiContextChanged();
      await this.tasks.verify(actor,stored.input,stored.access,client);
      return {job:projection(job,stored.output),input:stored.input,access:stored.access};
    } catch (error) {
      return {job:{...projection(job),status:'failed' as const,error:this.jobError(error,job.feature)},input:stored.input,access:null};
    }
  }

  async activate(id:string) {
    const result = await this.db.pool.query(`UPDATE ai_jobs SET available_at=statement_timestamp()
      WHERE id=$1 AND status='queued' AND available_at='infinity'`,[id]);
    if (result.rowCount) this.db.wakeWork(aiWork);
    return result;
  }

  async waitUntilNextJob() {
    const {rows:[next]} = await this.db.pool.query<{waitMs:number}>(`
      SELECT ceil((extract(epoch FROM available_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM ai_jobs WHERE status IN ('queued','running','sending') AND user_id IS NOT NULL
        AND expires_at>statement_timestamp() AND available_at<expires_at ORDER BY available_at,id LIMIT 1`);
    return next?.waitMs;
  }

  async claim() {
    const pending=await this.db.pool.query(`SELECT FROM ai_jobs j
      WHERE ${ready} AND j.user_id IS NOT NULL AND ${ownerAvailable('j.user_id')} LIMIT 1`);
    if (!pending.rowCount) return;
    return this.db.transaction(async ({client})=>{
      const {rows:[next]}=await client.query<{id:string}>(`WITH ${fairClaim} SELECT id FROM next`);
      if (!next) return;
      // Once the owner is locked, see any lease committed during the preceding selection.
      const {rows:[job]}=await client.query<AiJobRecord & {exhausted:boolean}>(`UPDATE ai_jobs j
        SET status='running',
          lease=gen_random_uuid(),available_at=statement_timestamp()+${leaseTime},
          attempts=least(j.attempts+1,$2)
        FROM (SELECT id AS claimed_id,attempts AS previous_attempts FROM ai_jobs WHERE id=$1) prior
        WHERE j.id=$1 AND ${ready} AND ${ownerAvailable('j.user_id')}
        RETURNING ${columns},previous_attempts >= $2 AS exhausted`,[next.id,aiAttemptLimit]);
      return job;
    });
  }

  async stored(job:AiJobRecord,client:AiConnection=this.db.pool):Promise<Stored> {
    const value=await this.secrets.read(client,ref(job.id));
    if (!value) throw aiContextChanged();
    return JSON.parse(value) as Stored;
  }

  private async compatibleConfiguration(job:AiJobRecord,stored:Stored,client:AiConnection) {
    const config=await this.settings.config(client,true);
    const same=stored.configuration===undefined ? config.version===job.settings_version
      : this.settings.jobConfiguration(config,stored.input.feature)===stored.configuration;
    if (!same || !this.settings.allows(config,stored.input.feature)) throw aiDisabled();
    return config;
  }

  private async actor(job:AiJobRecord,input:AiJobInput,client:AiConnection,intent:'write'|'read') {
    const actor=job.user_id && await (this.tasks.deferredActor(job.user_id,job.id,input,client)
      ?? currentQueuedActor(client,job.user_id,null,job.credential));
    const permissionIntent=job.credential.mcp?'read':intent;
    if (!actor || !await this.access.can(actor,'ai.use',{},client,permissionIntent)) throw aiContextChanged();
    return job.credential.mcp ? restrictMcpActor(client,actor) : actor;
  }

  async reserveAtDispatch(job:AiJobRecord) {
    if (!job.reservation_released) return;
    await this.db.transaction(async ({client})=>{
      const config=await this.settings.config(client,true);
      const {rows:[current]}=await client.query<Pick<AiJobRecord,'user_id'|'reservation_released'>>(`
        SELECT user_id,reservation_released FROM ai_jobs WHERE id=$1 AND lease=$2 AND status='running' FOR UPDATE`,[job.id,job.lease]);
      if (!current?.user_id) throw aiContextChanged();
      if (!current.reservation_released) return;
      await this.usage.reserve(client,current.user_id,config,job.month);
      await client.query('UPDATE ai_jobs SET reservation_released=false WHERE id=$1',[job.id]);
    });
  }

  async admit(job:AiJobRecord,stored:Stored) {
    return this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      const config=await this.compatibleConfiguration(job,stored,client);
      const actor=await this.actor(job,stored.input,client,'write');
      const task=await this.tasks.prepare(actor,stored.input,client);
      const provider=await this.settings.provider(config,isEmbeddingJob(stored.input.feature),client);
      const {rows:[sending]}=await client.query<{answered:boolean}>(`UPDATE ai_jobs SET status='sending'
        WHERE id=$1 AND lease=$2 AND status='running' AND available_at>clock_timestamp()
        RETURNING cardinality(provider_receipts)>0 AS answered`,[job.id,job.lease]);
      if (!sending) throw aiContextChanged();
      await task.start?.();
      return {task,actor,provider,answered:sending.answered};
    });
  }

  async complete(job:AiJobRecord,stored:Stored,result:Result) {
    await this.db.transaction(async tx=>{
      const {client}=tx;
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await this.compatibleConfiguration(job,stored,client);
      const actor=await this.actor(job,stored.input,client,'write');
      await this.tasks.verify(actor,stored.input,result.access,client);
      await this.finish(job,result,stored.input,tx);
    });
  }

  retry(job:AiJobRecord,seconds:number,lastAttempt=false) {
    // A provider can still be processing a timed-out request. Persist the
    // remaining attempt in the lease record so a restart keeps the same bound.
    return this.db.pool.query(`UPDATE ai_jobs SET status='queued',lease=NULL,available_at=statement_timestamp()+$3*interval '1 second',
      attempts=CASE WHEN $4 THEN $5 ELSE attempts END WHERE id=$1 AND lease=$2`,
    [job.id,job.lease,seconds,lastAttempt,aiAttemptLimit-1]);
  }

  // The attempt is given back: nothing has failed.
  postpone(job:AiJobRecord,seconds:number) {
    return this.db.pool.query(`UPDATE ai_jobs SET status='queued',lease=NULL,attempts=greatest(attempts-1,0),
      available_at=statement_timestamp()+$3*interval '1 second' WHERE id=$1 AND lease=$2`,[job.id,job.lease,seconds]);
  }

  renew(job:AiJobRecord,client:AiConnection=this.db.pool) {
    return client.query(`UPDATE ai_jobs SET available_at=statement_timestamp()+${leaseTime}
      WHERE id=$1 AND lease=$2 AND status='sending'`,[job.id,job.lease]);
  }

  // After a wait of any length: the job is still ours and may still be processed.
  async resume(job:AiJobRecord,stored:Stored) {
    await this.db.transaction(async ({client})=>{
      if (!(await this.renew(job,client)).rowCount) throw aiContextChanged();
      await this.compatibleConfiguration(job,stored,client);
      await this.actor(job,stored.input,client,'write');
    });
  }

  async received(job:AiJobRecord,stored:Stored,{text,...meter}:AiAnswer,access?:AiContextAccess) {
    await this.recordReceipt(job,job.lease!,meter,{...stored,access,answer:text});
  }

  // Charge the first successful call independently of the worker lease. Only
  // the current worker can save an answer, and replaying a receipt is idempotent.
  async recordReceipt(job:AiJobRecord,receipt:string,meter:AiMeter,stored?:Stored) {
    const kept=await this.db.transaction(async ({client})=>{
      const {rows:[current]}=await client.query<{owned:boolean|null;duplicate:boolean;released:boolean;user_id:string|null}>(`
        SELECT lease=$2 AS owned,$3=ANY(provider_receipts) AS duplicate,reservation_released AS released,user_id
        FROM ai_jobs WHERE id=$1 FOR UPDATE`,[job.id,job.lease,receipt]);
      if (!current) return false;
      if (!current.duplicate) {
        await client.query(`UPDATE ai_jobs SET provider_receipts=array_append(provider_receipts,$2),charged=true,
          reservation_released=false WHERE id=$1`,[job.id,receipt]);
        await this.usage.record(client,job.month,current.user_id,current.released?1:0,meter);
        if (current.owned && stored) await this.secrets.put(client,ref(job.id),JSON.stringify(stored));
      }
      return current.owned;
    });
    if (!kept) throw aiContextChanged();
  }

  async suspend(job:AiJobRecord) {
    await this.db.transaction(async ({client})=>{
      const {rows:[previous]}=await client.query<Pick<AiJobRecord,'user_id'|'reservation_released'>>(`
        WITH current_job AS MATERIALIZED (
          SELECT id,reservation_released FROM ai_jobs WHERE id=$1 AND lease=$2 FOR UPDATE
        )
        UPDATE ai_jobs j SET status='queued',lease=NULL,available_at=statement_timestamp(),charged=false,reservation_released=true
        FROM current_job locked WHERE j.id=locked.id
        AND cardinality(j.provider_receipts)=0
        RETURNING j.user_id,locked.reservation_released`,[job.id,job.lease]);
      if (previous && !previous.reservation_released) await this.usage.record(client,job.month,previous.user_id,-1,zeroMeter);
    });
  }

  async finish(job:AiJobRecord,outcome:Outcome,input?:AiJobInput,transaction?:Transaction) {
    const settle=async ({client,publish}:Transaction)=>{
      const failed='error' in outcome;
      const {rows:[finished]}=await client.query<{user_id:string|null;refund:boolean}>(`
        WITH current_job AS MATERIALIZED (
          SELECT id,NOT reservation_released AND cardinality(provider_receipts)=0 AS refund
          FROM ai_jobs WHERE id=$1 AND lease=$2 FOR UPDATE
        )
        UPDATE ai_jobs j SET status=$3,error=$4,lease=NULL,charged=cardinality(provider_receipts)>0,
          reservation_released=cardinality(provider_receipts)=0,
          expires_at=CASE WHEN feature='chat' THEN statement_timestamp()+interval '30 days' ELSE expires_at END
        FROM current_job locked WHERE j.id=locked.id RETURNING user_id,locked.refund`,
      [job.id,job.lease,failed?'failed':'succeeded',failed?outcome.error:null]);
      if (!finished) return;
      if (finished.refund) await this.usage.record(client,job.month,finished.user_id,-1,zeroMeter);
      if (!failed) await this.secrets.put(client,ref(job.id),JSON.stringify({input,...outcome}));
      else if (job.feature!=='chat') await this.secrets.remove(client,ref(job.id));
      else {
        const value=await this.secrets.read(client,ref(job.id));
        if (value) await this.secrets.put(client,ref(job.id),JSON.stringify({input:(JSON.parse(value) as Stored).input}));
      }
      if (job.feature==='agent') publish({type:'ai.job.finished',payload:{
        id:job.id,feature:job.feature,success:!failed,...(failed && {error:outcome.error}),
      }});
    };
    if (transaction) await settle(transaction);
    else await this.db.transaction(settle);
  }

  jobError(error:unknown,feature:AiJob['feature']):NonNullable<AiJob['error']> {
    if (error instanceof AiProviderFailure) {
      Logger.warn({event:'ai_job_failed',source:'provider',feature},AiJobs.name);
      return error.invalid?'AI_INVALID_RESULT':'AI_PROVIDER_UNAVAILABLE';
    }
    if (error instanceof AiActionFailure) {
      Logger.warn({event:'ai_job_failed',source:'action',feature,errorClass:AiActionFailure.name},AiJobs.name);
      return 'AI_AGENT_ACTION_UNAVAILABLE';
    }
    if (error instanceof ApiError) {
      const body=error.getResponse() as {error:{code:string}};
      if (body.error.code==='AI_DISABLED' || body.error.code==='AI_INVALID_RESULT' || body.error.code==='AI_QUOTA_EXHAUSTED')
        return body.error.code;
      if ([401,403,404].includes(error.getStatus())) return 'AI_CONTEXT_CHANGED';
    }
    const {errorClass,code}=errorDiagnostics(error);
    Logger.error({event:'ai_job_failed',source:'taskcup',feature,errorClass,code},AiJobs.name);
    return 'AI_INTERNAL_ERROR';
  }

  async purge() {
    return this.db.transaction(async ({client,publish})=>{
      const {rows}=await client.query<Pick<AiJobRecord,'id'|'feature'|'status'|'month'|'user_id'> & {refund:boolean;charged:boolean}>(`WITH expired AS (
        SELECT id FROM ai_jobs WHERE (expires_at<=statement_timestamp() OR user_id IS NULL)
          AND NOT (cardinality(provider_receipts)=0 AND status IN ('running','sending') AND available_at>statement_timestamp())
        ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED
      ) DELETE FROM ai_jobs WHERE id IN (SELECT id FROM expired)
      RETURNING id,feature,status,month::text,user_id,charged,NOT reservation_released AND cardinality(provider_receipts)=0 AS refund`);
      for (const job of rows) {
        if (['queued','running','sending'].includes(job.status)) {
          if (job.refund) {
            // Older workers persisted agent answers before receipt IDs existed.
            const legacy=job.charged && await this.secrets.read(client,ref(job.id));
            if (!legacy || (JSON.parse(legacy) as Stored).answer===undefined)
              await this.usage.record(client,job.month,job.user_id,-1,zeroMeter);
          }
          if (job.feature==='agent') publish({type:'ai.job.finished',payload:{
            id:job.id,feature:job.feature,success:false,error:'AI_INTERNAL_ERROR',
          }});
        }
        await this.secrets.remove(client,ref(job.id));
      }
      return rows.length===100?1000:rows.length;
    });
  }
}
