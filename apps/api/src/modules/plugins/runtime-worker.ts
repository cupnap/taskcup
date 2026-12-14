import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { AccessService, EventBus } from '../../core';
import { BackgroundPoll } from '../../core/background-poll';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { claimFairOwner } from '../../core/fair-queue';
import { siteOutbound } from '../../core/outbound';
import { insertRuntimeJob, runtimePath, type PluginRuntimeKind, type RuntimeInstallation } from '../../core/plugin-runtime';
import { pluginSigningKey } from '../../core/plugin-signing';
import { Retention } from '../../core/retention';
import { positiveSetting } from '../../core/token-admission';
import { webhookSignature, WebhookSubscriptions } from '../webhooks';
import { pluginServiceOrigin } from './origin';
import { PluginService, signingRef } from './service';

const jobPending=`j.runnable AND j.admitted AND j.state IN ('pending','running')`;
const jobReady=`${jobPending} AND j.ready_at<=statement_timestamp()`;
type Job={
  id:string;installation_id:string;generation:string;kind:PluginRuntimeKind;module_key:string;
  payload:string;actor_id:string|null;project_id:string|null;issue_id:string|null;attempts:number;lease:string;
};
type Result='done'|'failed';

@Injectable()
export class PluginRuntimeRetention extends Retention {
  constructor(@Inject(PluginService) private readonly plugins:PluginService) {super();}
  async purge() {
    const days=positiveSetting('PLUGIN_HISTORY_RETENTION_DAYS',30);
    const hourly=await this.plugins.db.pool.query(`
      WITH expired AS (SELECT installation_id,hour,state FROM plugin_runtime_hourly WHERE hour<now()-$1*interval '1 day'
        ORDER BY hour LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM plugin_runtime_hourly h USING expired e
      WHERE h.installation_id=e.installation_id AND h.hour=e.hour AND h.state=e.state`,[Math.max(days,2)]);
    const {rowCount}=await this.plugins.db.pool.query(`
      WITH expired AS (SELECT id FROM plugin_runtime_jobs WHERE finished_at<now()-$1*interval '1 day'
        ORDER BY finished_at LIMIT 1000 FOR UPDATE SKIP LOCKED)
      DELETE FROM plugin_runtime_jobs j USING expired WHERE j.id=expired.id`,[days]);
    return Math.max(hourly.rowCount??0,rowCount??0);
  }
}

@Injectable()
export class PluginRuntimeWorker implements OnModuleInit, OnApplicationBootstrap, OnModuleDestroy {
  private readonly stopping=new AbortController();
  private readonly diagnostic:ReturnType<DiagnosticJobs['register']>;
  private readonly running=new Set<Promise<void>>();
  private unsubscribe?:()=>void;
  private unsubscribeWake?:()=>void;
  private readonly poll:BackgroundPoll;

  constructor(@Inject(PluginService) private readonly plugins:PluginService,
    @Inject(AccessService) private readonly access:AccessService,@Inject(WebhookSubscriptions) private readonly hooks:WebhookSubscriptions,
    @Inject(EventBus) private readonly events:EventBus,@Inject(DiagnosticJobs) jobs:DiagnosticJobs) {
    this.diagnostic=jobs.register('plugins.runtime');
    this.poll=new BackgroundPoll(() => this.fill(), {
      idle:{initialMs:250,maxMs:5000},
      diagnostic:this.diagnostic,
      onError:() => { this.warn(); return 250; },
    });
  }

  onModuleInit() {
    this.unsubscribe=this.events.subscribe(async event=>{
      if (event.type!=='plugins.runtime.queued') return;
      const {rowCount}=await this.plugins.db.pool.query(
        'UPDATE plugin_runtime_jobs SET admitted=true WHERE id=$1 AND NOT admitted',[event.payload.jobId]);
      if (rowCount) this.poll.wake();
    },{mode:'durable',name:'plugins.runtime',fromBeginning:true,types:['plugins.runtime.queued']});
    this.unsubscribeWake=this.plugins.db.onWork('plugins.runtime', () => this.poll.wake());
  }

  onApplicationBootstrap() {
    this.poll.start(250);
  }

  async onModuleDestroy() {
    this.unsubscribe?.();
    this.unsubscribeWake?.();
    this.stopping.abort();
    await this.poll.stop();
    await Promise.allSettled(this.running);
    this.diagnostic.remove();
  }

  private warn() {Logger.warn('Plugin runtime worker interrupted','Plugins');}

  private async fill() {
    if (this.running.size>=4) return 250;
    const {rows:[next]}=await this.plugins.db.pool.query<{wait_ms:number|null}>(`
      SELECT ceil((extract(epoch FROM least(
        (SELECT ready_at FROM plugin_runtime_jobs j WHERE ${jobPending} ORDER BY ready_at LIMIT 1),
        (SELECT due_at FROM plugin_schedules ORDER BY due_at LIMIT 1)
      ))-extract(epoch FROM statement_timestamp()))*1000)::double precision AS wait_ms`);
    const wait = next?.wait_ms;
    if (wait == null) return 'idle';
    if (wait>0) return {idleUntil:wait};
    while (!this.stopping.signal.aborted && this.running.size<4) {
      const job=await this.claim();
      if (!job) return 250;
      const running=this.deliver(job).catch(()=>this.warn()).finally(()=>{
        this.running.delete(running);
        this.poll.wake();
      });
      this.running.add(running);
    }
    return 250;
  }

  private claim() {
    return this.plugins.db.transaction(async tx=>{
      const app=await claimFairOwner<RuntimeInstallation>(tx.client,{
        table:'plugin_installations',lastServed:'runtime_served_at',
        ready:`owner.enabled AND owner.error_code IS NULL AND (EXISTS (SELECT FROM plugin_runtime_jobs j WHERE j.installation_id=owner.id AND ${jobReady}) OR
          EXISTS (SELECT FROM plugin_schedules s WHERE s.installation_id=owner.id AND s.due_at<=statement_timestamp()))
          AND NOT EXISTS (SELECT FROM plugin_runtime_jobs j WHERE j.installation_id=owner.id AND j.state='running'
            AND j.ready_at>statement_timestamp())`,
      });
      if (!app) return;
      await tx.client.query('UPDATE plugin_installations SET runtime_served_at=clock_timestamp() WHERE id=$1',[app.id]);
      const {rows}=await tx.client.query<{key:string;dueAt:Date}>(`
        WITH due AS (SELECT key,due_at FROM plugin_schedules WHERE installation_id=$1 AND due_at<=statement_timestamp())
        UPDATE plugin_schedules s SET due_at=clock_timestamp()+interval_seconds*interval '1 second'
        FROM due WHERE s.installation_id=$1 AND s.key=due.key RETURNING s.key,due.due_at AS "dueAt"`,[app.id]);
      for (const row of rows) await insertRuntimeJob(tx,app,{
        kind:'scheduled',moduleKey:row.key,payload:JSON.stringify({scheduledAt:row.dueAt.toISOString()}),
        requestKey:row.dueAt.toISOString(),
      },true);
      const {rows:[job]}=await tx.client.query<Job>(`
        WITH ready AS (SELECT j.id FROM plugin_runtime_jobs j WHERE j.installation_id=$1 AND ${jobReady}
          ORDER BY j.ready_at,j.id LIMIT 1 FOR UPDATE OF j)
        UPDATE plugin_runtime_jobs j SET state='running',lease=$2,attempts=attempts+1,ready_at=now()+interval '1 minute'
        FROM ready WHERE j.id=ready.id RETURNING j.*`,[app.id,randomUUID()]);
      return job;
    });
  }

  private prepare(job:Job) {
    return this.plugins.db.transaction(async tx=>{
      const {rows:[app]}=await tx.client.query<RuntimeInstallation & {enabled:boolean;error_code:string|null}>(`
        SELECT id,key,manifest,runtime_generation,enabled,error_code FROM plugin_installations WHERE id=$1 FOR SHARE`,[job.installation_id]);
      if (app?.manifest.kind!=='remote') return {state:'gone'} as const;
      if (!app.enabled || app.error_code) return {state:'defer'} as const;
      const {rowCount}=await tx.client.query(`SELECT 1 FROM plugin_runtime_jobs
        WHERE id=$1 AND lease=$2 AND state='running' AND runnable`,[job.id,job.lease]);
      const path=runtimePath(app.manifest,job.kind,job.module_key);
      if (!rowCount || !path) return {state:'defer'} as const;
      const appActor=await this.access.pluginServiceActor(app.id,tx.client);
      if (!appActor) return {state:'denied'} as const;
      if (job.project_id && job.issue_id && job.actor_id) {
        const actor=await this.hooks.loadActor(tx.client,job.actor_id);
        const scope={projectId:job.project_id,issueId:job.issue_id};
        if (!actor || !await this.access.can(actor,'issue.view',scope,tx.client,'read') ||
          !await this.access.can(appActor,'issue.view',scope,tx.client,'read')) return {state:'denied'} as const;
      }
      const secret=await this.plugins.secrets.read(tx.client,signingRef(app.id));
      if (!secret) return {state:'denied'} as const;
      return {state:'ready',app,baseUrl:app.manifest.baseUrl,path,secret} as const;
    });
  }

  private async deliver(job:Job) {
    const maxAttempts=job.kind==='scheduled'?1:4;
    try {
      const target=await this.prepare(job);
      if (target.state==='gone') return;
      if (target.state==='defer') {
        await this.plugins.db.pool.query(`UPDATE plugin_runtime_jobs SET state='pending',lease=NULL,
          attempts=attempts-1,ready_at=clock_timestamp() WHERE id=$1 AND lease=$2 AND state='running'`,[job.id,job.lease]);
        return;
      }
      if (target.state==='denied') return await this.finish(job,'failed','PLUGIN_RUNTIME_ACCESS_LOST');
      if (job.attempts>maxAttempts) return await this.finish(job,'failed','PLUGIN_RUNTIME_INTERRUPTED');
      const body=JSON.stringify({
        id:job.id,installationId:target.app.id,version:target.app.manifest.version,kind:job.kind,key:job.module_key,
        projectId:job.project_id??undefined,issueId:job.issue_id??undefined,payload:JSON.parse(job.payload) as unknown,
      });
      const signature=webhookSignature(body,Math.floor(Date.now()/1000),[pluginSigningKey(target.secret,'runtime')]);
      const result=await siteOutbound(this.plugins.db.pool).request(new URL(target.path,pluginServiceOrigin(target.baseUrl)).href,{
        method:'POST',body,headers:{'content-type':'application/json','x-taskcup-signature':signature},
        captureBytes:1,signal:AbortSignal.any([this.stopping.signal,AbortSignal.timeout(10000)]),
      });
      if (result.status>=200 && result.status<300) return await this.finish(job,'done');
      if (result.status<500 && result.status!==429) return await this.finish(job,'failed','PLUGIN_RUNTIME_REJECTED');
    } catch {
      if (this.stopping.signal.aborted) return;
    }
    if (job.attempts>=maxAttempts) return this.finish(job,'failed','PLUGIN_REMOTE_UNAVAILABLE');
    await this.plugins.db.pool.query(`UPDATE plugin_runtime_jobs SET state='pending',lease=NULL,error_code='PLUGIN_REMOTE_UNAVAILABLE',
      ready_at=clock_timestamp()+$3*interval '1 second' WHERE id=$1 AND lease=$2 AND state='running'`,[job.id,job.lease,2**(job.attempts-1)]);
  }

  private async finish(job:Job,result:Result,error?:string) {
    await this.plugins.db.transaction(async ({client})=>{
      const app=await client.query('SELECT id FROM plugin_installations WHERE id=$1 FOR SHARE',[job.installation_id]);
      if (!app.rowCount) return;
      await client.query(`UPDATE plugin_runtime_jobs SET state=$3,error_code=$4,lease=NULL,payload='{}',
        finished_at=clock_timestamp() WHERE id=$1 AND lease=$2 AND state='running'`,[job.id,job.lease,result,error??null]);
    });
  }
}
