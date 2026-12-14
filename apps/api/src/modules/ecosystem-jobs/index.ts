import {Inject,Injectable,Logger,Module} from '@nestjs/common';
import {ApiError,Database,wakeWorkOnCommit,type Transaction} from '../../core';
import {fairQueueTurnCtes} from '../../core/fair-queue';
import {Retention} from '../../core/retention';
import {TransferWorker} from '../../core/transfer-worker';

export type EcosystemJob = {
  id:string; projectId:string; subjectId:string; requestId:string; attempts:number;
};
type Job = EcosystemJob & {kind:string;leaseId:string};
type Handler = (job:EcosystemJob,signal:AbortSignal) => Promise<void|'discarded'|{readyAt:Date}>;

const logger=new Logger('EcosystemJobs');
const retryCapSeconds=3600;
const pollMs=125;
const workKey='ecosystem.jobs';

// A job is never dropped for a temporary failure: after the first attempts it waits for the next retry
// with a capped backoff, remains visible to the integration administrators and can be retried by hand.
export class RetryLater extends Error {
  constructor(readonly reason:string,readonly after?:Date) {super(reason);}
}

export function retryReason(error:unknown) {
  if (error instanceof RetryLater) return error.reason;
  if (error instanceof ApiError) return (error.getResponse() as {error:{code:string}}).error.code;
  return 'temporary-failure';
}

const laneCapacity=2;
const laneOf=(kind:string)=>{
  const [feature,action='']=kind.split('.');
  return feature==='incidents'?feature+'.'+action.split('-')[0]:feature!;
};
const pending='j.finished_at IS NULL AND j.ready_at<=statement_timestamp() AND (j.lease_until IS NULL OR j.lease_until<=statement_timestamp())';
const available=(project:string,lane='$1')=>`NOT EXISTS(SELECT FROM ecosystem_jobs active
  WHERE active.project_id=${project} AND ecosystem_job_lane(active.kind)=${lane} AND active.lease_until>statement_timestamp())`;
const configuredLimit=Number(process.env.ECOSYSTEM_QUEUE_PROJECT_LIMIT);
export const ecosystemProjectLimit=Number.isSafeInteger(configuredLimit) && configuredLimit>0 && configuredLimit<=2147483647
  ? configuredLimit : 1000;

@Injectable()
export class EcosystemJobs extends TransferWorker {
  private readonly handlers=new Map<string,Handler>();
  private readonly lanes=new Map<string,string[]>();
  private readonly runningJobs=new Map<Promise<void>,string>();
  private laneCursor=0;

  constructor(@Inject(Database) private readonly db:Database) {
    super({busyMs:0,idleMs:pollMs,maxIdleMs:5000,retryMs:1000,wakeOn:{db,queue:workKey}});
  }

  register(kind:string,handler:Handler) {
    if (this.handlers.has(kind)) throw new Error('Duplicate ecosystem job handler: '+kind);
    this.handlers.set(kind,handler);
    const lane=laneOf(kind);
    const existing=this.lanes.get(lane);
    if (existing) existing.push(kind);
    else this.lanes.set(lane,[kind]);
  }

  async enqueue({client}:Transaction,projectId:string,kind:string,subjectId:string,requestId:string,readyAt?:Date) {
    const lane=laneOf(kind);
    await client.query('INSERT INTO ecosystem_job_owners(project_id) VALUES($1) ON CONFLICT DO NOTHING',[projectId]);
    await client.query('INSERT INTO ecosystem_job_turns(lane,owner_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[lane,projectId]);
    // Keep admission independent of the short dispatch lock and of external I/O.
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',['ecosystem.admit:'+lane+':'+projectId]);
    if ((await client.query('SELECT FROM ecosystem_jobs WHERE kind=$1 AND subject_id=$2 AND request_id=$3',
      [kind,subjectId,requestId])).rowCount) return;
    const {rows:[usage]}=await client.query<{full:boolean}>(
      'SELECT count(*) >= $3::int AS full FROM ecosystem_jobs WHERE ecosystem_job_lane(kind)=$1 AND project_id=$2 AND finished_at IS NULL',
      [lane,projectId,ecosystemProjectLimit]);
    if (usage?.full) throw new ApiError(429,'ECOSYSTEM_QUEUE_FULL','The project has too many pending integration jobs');
    const {rowCount}=await client.query(`
      INSERT INTO ecosystem_jobs(project_id,kind,subject_id,request_id,ready_at)
      VALUES($1,$2,$3,$4,coalesce($5,statement_timestamp())) ON CONFLICT DO NOTHING`,
    [projectId,kind,subjectId,requestId,readyAt??null]);
    if (rowCount) wakeWorkOnCommit(client,workKey);
  }

  private claim(lane:string,kinds:string[]) {
    return this.db.transaction(async ({client})=>{
      const ctes=fairQueueTurnCtes({
        owners:'ecosystem_job_turns',ownerColumn:'owner_id',positionColumn:'served_at',advance:'clock_timestamp()',lane:'$1',
        ready:`${available('turn.owner_id')} AND EXISTS (SELECT FROM ecosystem_jobs j
          WHERE ecosystem_job_lane(j.kind)=$1 AND j.project_id=turn.owner_id AND j.kind=ANY($2::text[]) AND ${pending})`,
      });
      const {rows:[owner]}=await client.query<{owner_id:string}>(`WITH ${ctes} SELECT owner_id FROM dispatched`,[lane,kinds]);
      if (!owner) return;
      const {rows:[job]}=await client.query<Job>(`
        WITH next AS (
          SELECT j.id FROM ecosystem_jobs j
          WHERE ecosystem_job_lane(j.kind)=$1 AND j.project_id=$3 AND j.kind=ANY($2::text[]) AND ${pending} AND ${available('j.project_id')}
          ORDER BY j.ready_at,j.id LIMIT 1 FOR UPDATE
        )
        UPDATE ecosystem_jobs j SET lease_id=gen_random_uuid(),lease_until=clock_timestamp()+interval '90 seconds',
          attempts=attempts+1 FROM next WHERE j.id=next.id
        RETURNING j.id,j.project_id AS "projectId",j.subject_id AS "subjectId",j.request_id AS "requestId",
          j.lease_id AS "leaseId",j.kind,j.attempts`,[lane,kinds,owner.owner_id]);
      return job;
    });
  }

  protected async transferBatch() {
    const names=[...this.lanes.keys()];
    const active=[...this.runningJobs.values()];
    const candidates=names.filter(lane=>active.filter(running=>running===lane).length<laneCapacity);
    if (!candidates.length) return false;
    // Keep an idle tick to one read. Take the fair turn lock only in a lane
    // where a registered job can run, then recheck eligibility when claiming it.
    const {rows}=await this.db.pool.query<{lane:string}>(`
      SELECT wanted.lane FROM unnest($1::text[]) wanted(lane)
      WHERE EXISTS (SELECT FROM ecosystem_jobs j
        WHERE ecosystem_job_lane(j.kind)=wanted.lane AND j.kind=ANY($2::text[])
          AND ${pending} AND ${available('j.project_id','wanted.lane')})`,
    [candidates,[...this.handlers.keys()]]);
    const ready=new Set(rows.map(({lane})=>lane));
    if (!ready.size) return this.nextAttempt(candidates);
    for (let checked=0;checked<names.length;checked++) {
      const lane=names[this.laneCursor++%names.length]!;
      if (!ready.has(lane)) continue;
      const job=await this.claim(lane,this.lanes.get(lane)!);
      if (!job) continue;
      const work=this.run(job).catch(()=>logger.warn('Could not record integration job outcome'))
        .finally(()=>{
          this.runningJobs.delete(work);
          this.wake();
        });
      this.runningJobs.set(work,lane);
      return true;
    }
    return {idleUntil:pollMs};
  }

  private async nextAttempt(lanes:string[]) {
    const {rows:[next]}=await this.db.pool.query<{waitMs:number|null}>(`
      SELECT extract(epoch FROM min(greatest(ready_at,lease_until))-statement_timestamp())::float8*1000 AS "waitMs"
      FROM ecosystem_jobs WHERE finished_at IS NULL AND kind=ANY($1::text[]) AND ecosystem_job_lane(kind)=ANY($2::text[])
        AND ready_at<=statement_timestamp()+interval '10 seconds'`,[[...this.handlers.keys()],lanes]);
    return next?.waitMs==null ? false : {idleUntil:Math.max(pollMs,next.waitMs)};
  }

  protected transferFailed() {logger.warn('Could not claim integration job');}

  override async onModuleDestroy() {
    await super.onModuleDestroy();
    await Promise.all(this.runningJobs.keys());
  }

  private async run(job:Job) {
    const signal=AbortSignal.any([this.transferSignal,AbortSignal.timeout(60_000)]);
    let outcome:string|null=null;
    let readyAt:Date|null=null;
    let interrupted=false;
    let failure:{reason:string;after:Date|null}|null=null;
    try {
      const handler=this.handlers.get(job.kind)!;
      const result=await handler(job,signal);
      if (result && typeof result==='object') readyAt=result.readyAt;
      else outcome=result??'done';
    } catch (error) {
      if (this.transferSignal.aborted) interrupted=true;
      else failure={reason:retryReason(error).slice(0,120),after:error instanceof RetryLater?error.after??null:null};
    }
    await this.db.pool.query(`
      UPDATE ecosystem_jobs SET lease_id=NULL,lease_until=NULL,outcome=$3,
        finished_at=CASE WHEN $3::text IS NOT NULL THEN clock_timestamp() END,
        attempts=CASE WHEN $5::boolean THEN greatest(attempts-1,0)
          WHEN $4::timestamptz IS NOT NULL THEN 0 ELSE attempts END,
        last_error=CASE WHEN $6::text IS NOT NULL THEN $6 WHEN $5::boolean THEN last_error END,
        ready_at=coalesce($4,greatest($7::timestamptz,
          clock_timestamp()+least($8::int,power(2,least(attempts-1,20)))*interval '1 second'))
      WHERE id=$1 AND lease_id=$2`,
    [job.id,job.leaseId,outcome,interrupted?new Date():readyAt,interrupted,failure?.reason??null,failure?.after??null,retryCapSeconds]);
  }

  async retryNow(client:Pick<Transaction['client'],'query'>,projectId:string,lane:string,jobIds?:string[]) {
    const {rowCount}=await client.query(`
      UPDATE ecosystem_jobs SET ready_at=statement_timestamp()
      WHERE ecosystem_job_lane(kind)=$1 AND project_id=$2 AND finished_at IS NULL AND attempts>0
        AND ($3::uuid[] IS NULL OR id=ANY($3::uuid[])) AND (lease_until IS NULL OR lease_until<=statement_timestamp())`,
    [lane,projectId,jobIds??null]);
    if (rowCount) wakeWorkOnCommit(client,workKey);
    return rowCount??0;
  }
}

@Injectable()
class EcosystemJobRetention extends Retention {
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    const result=await this.db.pool.query(`
      DELETE FROM ecosystem_jobs WHERE id IN (
        SELECT id FROM ecosystem_jobs WHERE finished_at<statement_timestamp()-interval '30 days'
        ORDER BY finished_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED)`);
    return result.rowCount??0;
  }
}

@Module({providers:[EcosystemJobs,EcosystemJobRetention],exports:[EcosystemJobs]})
export class featureModule {}
