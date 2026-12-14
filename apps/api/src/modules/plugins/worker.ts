import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleInit, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import { EventBus, wakeWorkOnCommit, type Transaction } from '../../core';
import { BackgroundPoll } from '../../core/background-poll';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { claimFairOwner } from '../../core/fair-queue';
import { siteOutbound } from '../../core/outbound';
import { pluginSigningKey } from '../../core/plugin-signing';
import { webhookSignature } from '../webhooks';
import { issueInstallProof } from './install-proof';
import { pluginServiceOrigin } from './origin';
import { isSqlRoleUnavailable } from './sql-roles';
import { jobRef, lockKey, PluginService, pluginReleaseWork, type Operation, type Credentials } from './service';

@Injectable()
export class PluginWorker implements OnApplicationBootstrap,OnModuleInit,OnModuleDestroy {
  private readonly poll:BackgroundPoll;
  private readonly running=new Set<Promise<void>>();
  private nextRotationCheck=0;
  private readonly abort=new AbortController();
  private unsubscribe?:()=>void;
  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;
  constructor(@Inject(PluginService) private readonly plugins:PluginService, @Inject(EventBus) private readonly events:EventBus, @Inject(DiagnosticJobs) jobs: DiagnosticJobs) {
    this.diagnostic = jobs.register('plugins.operations');
    this.poll = new BackgroundPoll(() => this.drain(), {
      idle:{initialMs:250,maxMs:2000},
      diagnostic:this.diagnostic,
      onError:() => { this.warn(); return 250; },
    });
  }
  onModuleInit() {
    this.unsubscribe=this.events.subscribe(async event=>{
      if (event.type!=='plugins.operation') return;
      const {rowCount}=await this.plugins.db.pool.query(
        'UPDATE plugin_operations SET admitted=true WHERE id=$1 AND NOT admitted',[event.payload.operationId]);
      if (rowCount) this.poll.wake();
    },{mode:'durable',name:'plugins.operations',fromBeginning:true,types:['plugins.operation']});
  }
  onApplicationBootstrap() {
    this.poll.start(250);
  }
  async onModuleDestroy() {
    this.unsubscribe?.();
    this.abort.abort();
    await this.poll.stop();
    await Promise.allSettled(this.running);
    this.diagnostic.remove();
  }

  private warn() {Logger.warn('Plugin operation worker interrupted','Plugins');}

  private claim() {
    const ready=`j.status='pending' AND j.admitted AND j.available_at<=now()
      AND NOT EXISTS (SELECT FROM plugin_operations prior WHERE prior.key=j.key AND prior.sequence<j.sequence AND prior.status='pending')`;
    return this.plugins.db.transaction(async ({client})=>{
      const owner=await claimFairOwner<{id:string}>(client,{table:'plugin_operation_owners',lastServed:'last_served_at',
        ready:`EXISTS (SELECT FROM plugin_operations j WHERE j.key=owner.id AND ${ready})`});
      if (!owner) return;
      await client.query('UPDATE plugin_operation_owners SET last_served_at=clock_timestamp() WHERE id=$1',[owner.id]);
      const {rows:[job]}=await client.query<Operation>(
        `WITH ready AS (SELECT j.id FROM plugin_operations j WHERE j.key=$2 AND ${ready}
          ORDER BY j.sequence LIMIT 1 FOR UPDATE OF j)
         UPDATE plugin_operations j SET lease=$1,attempts=attempts+1,available_at=now()+interval '1 minute'
         FROM ready WHERE ready.id=j.id RETURNING j.*`,[randomUUID(),owner.id]);
      return job;
    });
  }

  private async drain() {
    if (this.running.size>=4) return 250;
    if (!this.abort.signal.aborted && performance.now()>=this.nextRotationCheck) {
      this.nextRotationCheck=performance.now()+2000;
      await this.plugins.scheduleRotation();
    }
    const {rows:[next]}=await this.plugins.db.pool.query<{wait_ms:number}>(`
      SELECT greatest(0,ceil((extract(epoch FROM available_at)-extract(epoch FROM statement_timestamp()))*1000))::double precision AS wait_ms
      FROM plugin_operations WHERE status='pending' AND admitted ORDER BY available_at LIMIT 1`);
    if (!next || next.wait_ms>0) return {
      idleUntil:Math.min(next?.wait_ms ?? Infinity,this.nextRotationCheck-performance.now()),
    };
    while (!this.abort.signal.aborted && this.running.size<4) {
      const job=await this.claim();
      if (!job) return 250;
      const running=this.run(job).catch(async (error:unknown)=>{
        if (!this.abort.signal.aborted) await this.failed(job,error);
      }).catch(()=>this.warn()).finally(()=>{this.running.delete(running);this.poll.wake();});
      this.running.add(running);
    }
    return 250;
  }

  private async held<T>(job:Operation,work:(tx:Transaction)=>Promise<T>) {
    return this.plugins.db.transaction(async tx=>{
      await lockKey(tx.client,job.key);
      const lease=await tx.client.query("SELECT 1 FROM plugin_operations WHERE id=$1 AND lease=$2 AND status='pending' FOR UPDATE",[job.id,job.lease]);
      if (lease.rowCount) return work(tx);
    });
  }

  private async run(job:Operation) {
    const data=await this.plugins.secrets.read(this.plugins.db.pool,jobRef(job.id));
    if (!data) throw Error('Missing operation credentials');
    const credentials=JSON.parse(data) as Credentials;
    if (job.phase==='notify') {
      if (job.event==='updated' && !job.staged_token_id) {
        const token=await this.held(job,({client})=>this.plugins.stageUpdate(client,job,credentials));
        if (!token) return;
        job.staged_token_id=token;
      }
      if (job.event==='enabled') {
        const ready=await this.held(job,async ({client})=>{
          const error=await this.plugins.queuedEnableError(client,job);
          if (!error) return true;
          await this.finish(client,job,'failed',error);
          return false;
        });
        if (!ready) return;
      }
      await this.callback(job,credentials);
      const advanced=await this.held(job,async ({client})=>{
        await client.query("UPDATE plugin_operations SET phase='activate',failures=0,error_code=NULL WHERE id=$1",[job.id]);
        return true;
      });
      if (!advanced) return;
      job.phase='activate';
      job.failures=0;
    }
    if (job.phase==='compensate') await this.callback(job,credentials);
    await this.held(job,async tx=>{
      if (job.phase==='activate' && (job.event==='installed' || job.event==='updated')) {
        await this.plugins.activate(tx,job,credentials);
        if (!job.rotation) tx.publish({type:'plugins.deployment.changed',payload:{
          installationId:job.installation_id,operation:job.event,environment:job.environment,
        }});
      }
      await this.finish(tx.client,job,job.phase==='compensate'?'failed':'done');
    });
  }

  private async finish(client:PoolClient,job:Operation,status:'done'|'failed',error?:string) {
    await client.query(`UPDATE plugin_operations SET status=$2,
      error_code=CASE WHEN $2='failed' THEN coalesce($3,error_code) END WHERE id=$1`,[job.id,status,error??null]);
    await this.plugins.secrets.remove(client,jobRef(job.id));
    wakeWorkOnCommit(client,pluginReleaseWork);
  }

  private async callback(job:Operation,credentials:Credentials) {
    if (job.manifest.kind!=='remote') return;
    const compensating=job.phase==='compensate';
    const event=compensating?(job.event==='installed'?'uninstalled':'disabled'):job.event;
    const issued=event==='installed'?credentials:event==='updated'?{apiToken:credentials.apiToken}:{};
    const body=JSON.stringify({id:compensating?job.compensation_id:job.id,installationId:job.installation_id,
      key:job.manifest.key,version:job.manifest.version,event,baseUrl:job.manifest.baseUrl,
      ...(job.environment==='production'?{}:{environment:job.environment,deploymentKey:job.key}),...issued});
    const stamp=Math.floor(Date.now()/1000);
    const signature=webhookSignature(body,stamp,[pluginSigningKey(credentials.sharedSecret,'lifecycle')]);
    const headers:Record<string,string>={'content-type':'application/json','x-taskcup-signature':signature};
    if (event==='installed') headers['x-taskcup-install-proof']=await issueInstallProof(this.plugins.db,stamp,body);
    const result=await siteOutbound(this.plugins.db.pool).request(new URL('/lifecycle/'+event,pluginServiceOrigin(job.manifest.baseUrl)).href,{
      method:'POST',body,headers,captureBytes:1,signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(30000)]),
    });
    if (result.status<200 || result.status>=300) throw Error('Callback unsuccessful');
  }

  private async failed(job:Operation,error:unknown) {
    const code=job.phase==='notify'?'PLUGIN_REMOTE_UNAVAILABLE':
      job.phase!=='activate'?'PLUGIN_COMPENSATION_FAILED':
        isSqlRoleUnavailable(error)?'PLUGIN_SQL_ROLE_UNAVAILABLE':'PLUGIN_ACTIVATION_FAILED';
    const failures=job.failures+1;
    await this.held(job,async ({client})=>{
      const acknowledgedInstall=job.phase==='activate' && job.event==='installed';
      const notifiedUpdate=job.phase!=='compensate' && job.event==='updated' && job.staged_token_id;
      if (failures>=3 && job.manifest.kind==='remote' && (acknowledgedInstall || notifiedUpdate)) {
        await this.plugins.startCompensation(client,job,code);
        return;
      }
      if (failures>=3 && job.staged_token_id)
        await client.query('UPDATE api_tokens SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1',[job.staged_token_id]);
      await client.query(`UPDATE plugin_operations SET status=$2,error_code=$3,failures=$4,
        available_at=now()+$5*interval '1 second' WHERE id=$1`,
        [job.id,failures<3?'pending':'failed',code,failures,2**(failures-1)]);
      if (failures>=3) {
        await this.plugins.secrets.remove(client,jobRef(job.id));
        wakeWorkOnCommit(client,pluginReleaseWork);
      }
    });
  }
}
