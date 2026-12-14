import {Inject,Injectable,Logger} from '@nestjs/common';
import {AccessService,ApiError,Database} from '../../core';
import {fairQueueCtes} from '../../core/fair-queue';
import {TransferWorker} from '../../core/transfer-worker';
import {positiveSetting} from '../../core/token-admission';
import {BulkFormExports,bulkFormExportWork,type ExportLease} from './bulk-export-service';

const activeJob="j.state IN ('queued','running') AND j.expires_at>statement_timestamp()";
const claim=fairQueueCtes({
  table:'form_export_jobs',owners:'form_export_turns',ownerColumn:'project_id',
  dispatchSequence:'form_export_dispatch',orderBy:'j.ready_at,j.id',skipLockedOwner:true,
  ownerAvailable:'o.lease_until<=statement_timestamp()',
  ready:`${activeJob} AND j.ready_at<=statement_timestamp()`,
});
const userErrors=new Set(['FORM_EXPORT_LIMIT','FORM_EXPORT_REVOKED','POLICIES_EXPORT_DENIED']);
const exportCode=(error:ApiError) => (error.getResponse() as {error:{code:string}}).error.code;

@Injectable()
export class BulkFormExportWorker extends TransferWorker {
  private readonly leaseSeconds=Math.ceil(positiveSetting('QUERY_EXPORT_TIMEOUT_MS',60_000)/1000)+40;
  private nextCleanup=0;

  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService,
    @Inject(BulkFormExports) private readonly exports:BulkFormExports) {
    super({busyMs:25,idleMs:750,maxIdleMs:5000,retryMs:2000,wakeOn:{db,queue:bulkFormExportWork}});
  }

  protected transferFailed() {
    Logger.warn('Could not advance the form export queue',BulkFormExportWorker.name);
  }

  protected async transferBatch() {
    if (performance.now()>=this.nextCleanup) {
      this.nextCleanup=performance.now()+60_000;
      await this.db.pool.query(`WITH expired AS (
        SELECT id FROM form_export_jobs WHERE expires_at<=statement_timestamp()
        ORDER BY expires_at,id LIMIT 2 FOR UPDATE SKIP LOCKED
      ) DELETE FROM form_export_jobs j USING expired e WHERE j.id=e.id`);
    }
    const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
      SELECT ceil((extract(epoch FROM min(greatest(j.ready_at,t.lease_until)))
        -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"
      FROM form_export_jobs j JOIN form_export_turns t USING (project_id)
      WHERE ${activeJob} AND greatest(j.ready_at,t.lease_until)<j.expires_at`);
    if (next!.waitMs===null || next!.waitMs>0)
      return {idleUntil:Math.min(next!.waitMs ?? Infinity,this.nextCleanup-performance.now())};
    const job=await this.db.transaction(async ({client})=>{
      const {rows:[job]}=await client.query<ExportLease>(`WITH ${claim}
        UPDATE form_export_jobs j SET state='running',ready_at=statement_timestamp()+$1*interval '1 second',
          lease_id=gen_random_uuid(),attempts=j.attempts+1
        FROM next WHERE j.id=next.id RETURNING j.*`,[this.leaseSeconds]);
      if (job) await client.query(`UPDATE form_export_turns SET lease_until=(SELECT ready_at FROM form_export_jobs WHERE id=$1)
        WHERE project_id=$2`,[job.id,job.project_id]);
      return job;
    });
    if (!job) return false;
    try {
      const ids=await this.exports.selectTargets(job,this.transferSignal);
      await this.settle(job,{ids});
    } catch (error) {
      const code=error instanceof ApiError ? exportCode(error) : undefined;
      const permanent=!!code && (userErrors.has(code) || ['NOT_FOUND','TQL_INVALID','FORBIDDEN'].includes(code));
      if (this.transferSignal.aborted) await this.settle(job,{retry:true});
      else await this.settle(job,permanent || job.attempts>=4 ?
        {code:code && userErrors.has(code)?code:'FORM_EXPORT_FAILED'} : {retry:true});
    }
    return true;
  }

  private async settle(job:ExportLease,outcome:{ids:string[]}|{code:string}|{retry:true}) {
    await this.db.transaction(async ({client})=>{
      if ('ids' in outcome) await this.access.lockPermissionChanges(client,'shared');
      await client.query('SELECT project_id FROM form_export_turns WHERE project_id=$1 FOR UPDATE',[job.project_id]);
      const {rowCount}=await client.query(`SELECT id FROM form_export_jobs WHERE id=$1
        AND lease_id=$2 AND state='running' AND expires_at>statement_timestamp() FOR UPDATE`,[job.id,job.lease_id]);
      if (!rowCount) return;
      if ('ids' in outcome) {
        await this.exports.currentActor(client,job);
        await this.exports.checkPolicy(client,job.project_id);
        if (outcome.ids.length) await client.query(`INSERT INTO form_export_targets(job_id,form_id)
          SELECT $1,id FROM unnest($2::uuid[]) AS target(id)`,[job.id,outcome.ids]);
        await client.query("UPDATE form_export_jobs SET state='completed',lease_id=NULL,error_code=NULL WHERE id=$1",[job.id]);
      } else if ('code' in outcome) {
        await client.query("UPDATE form_export_jobs SET state='failed',lease_id=NULL,error_code=$2 WHERE id=$1",[job.id,outcome.code]);
      } else {
        const delay=Math.min(30,2**job.attempts);
        await client.query(`UPDATE form_export_jobs SET state='queued',lease_id=NULL,
          ready_at=statement_timestamp()+$2*interval '1 second' WHERE id=$1`,[job.id,delay]);
      }
      await client.query("UPDATE form_export_turns SET lease_until='-infinity' WHERE project_id=$1",[job.project_id]);
    });
  }
}
