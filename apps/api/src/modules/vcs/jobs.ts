import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { BackgroundPoll } from '../../core/background-poll';
import { SchedulerLeadership } from '../../core/scheduler-leadership';
import {siteOutbound} from '../../core/outbound';
import { Inject, Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import type { VcsJobKind } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { AccessService, Database, type Transaction } from '../../core';
import { withSchedulerLeaseCleanup } from '../../core/scheduler-fence';
import { saveNativeRecords } from './ci-store';
import { VcsConnections, vcsWork, type VcsConnectionConfig } from './connections';
import { linkItems, saveItems, upsertRepository } from './items';
import { branchSchema, providerLink, providerRepositorySchema, requestSchema } from './payload';
import { adapterFor, type Repository, type VcsAdapter } from './provider';
import { createProviderApi, ProviderFailure, retryAtSql, retryNoSooner } from './provider-api';
import { VcsSmartWork } from './smart-work';

type Job = {connection_id:string; kind:VcsJobKind; lease:string; attempts:number; exhausted:boolean; started_at:string; full_sync:boolean};
type RepositoryRow = Repository & {id:string; requests_synced_at:Date|null; ci_synced_at:Date|null; ci_mapping_version:number};
const capacity = 4;
const idleMs = 250;
const resyncMs = 15*60*1000;
const dayMs = 86_400_000;
const maxAttempts = 5;
const lostLease = Error('Git operation lease expired');

@Injectable()
export class VcsJobs implements OnModuleInit, OnModuleDestroy {
  private readonly stop = new AbortController();
  private readonly running = new Set<Promise<void>>();
  private readonly polling:BackgroundPoll;
  private unwatch?:()=>void;
  private readonly diagnostic: ReturnType<DiagnosticJobs['register']>;

  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(VcsConnections) private readonly connections:VcsConnections,
    @Inject(VcsSmartWork) private readonly smart:VcsSmartWork,
    @Inject(SchedulerLeadership) private readonly leadership:SchedulerLeadership,
    @Inject(DiagnosticJobs) jobs: DiagnosticJobs,
  ) {
    this.diagnostic = jobs.register(vcsWork);
    this.polling = new BackgroundPoll(async () =>
      await this.leadership.tryRun(vcsWork,this.stop.signal,signal=>this.poll(signal)) ?? 'idle', {
      idle:{initialMs:idleMs,maxMs:2000},
      diagnostic:this.diagnostic,
      onError:() => {
        if (!this.stop.signal.aborted) Logger.warn('Could not claim Git provider jobs','Git');
        return idleMs;
      },
    });
  }

  onModuleInit() {
    this.unwatch = this.db.onWork(vcsWork,() => this.polling.wake());
    this.polling.start();
  }
  async onModuleDestroy() {
    this.stop.abort();
    this.unwatch?.();
    await this.polling.stop();
    await Promise.all([...this.running,...this.smart.running]);
    this.diagnostic.remove();
  }

  private async poll(signal:AbortSignal) {
    if (!this.running.size && !this.smart.running.size) {
      // One indexed read handles the empty queue and future retry deadlines.
      const {rows:[next]} = await this.db.pool.query<{waitMs:number|null}>(`
        SELECT ceil((extract(epoch FROM least(
          (SELECT next_at FROM vcs_jobs WHERE next_at IS NOT NULL ORDER BY next_at LIMIT 1),
          (SELECT available_at FROM vcs_smart_work ORDER BY available_at LIMIT 1)))
          -extract(epoch FROM statement_timestamp()))*1000)::float8 AS "waitMs"`);
      if (next!.waitMs===null) return 'idle' as const;
      if (next!.waitMs>0) return {idleUntil:next!.waitMs};
    }
    await this.smart.poll(signal,this.stop.signal,() => this.polling.wake());
    while (!signal.aborted && this.running.size < capacity) {
      const job = await this.claim();
      if (!job) break;
      const running = this.run(job,signal).catch(() => {
        if (!this.stop.signal.aborted) Logger.warn('Could not update Git provider job','Git');
      }).finally(() => {
        this.running.delete(running);
        this.polling.wake();
      });
      this.running.add(running);
    }
    return idleMs;
  }

  private claim() {
    return this.db.transaction(async ({client}) => {
      const {rows:[connection]} = await client.query<{id:string}>(
        `SELECT c.id FROM vcs_connections c
         CROSS JOIN LATERAL (
           SELECT min(j.next_at) AS due FROM vcs_jobs j
           WHERE j.connection_id=c.id AND j.next_at<=statement_timestamp()
         ) next
         WHERE next.due IS NOT NULL AND NOT EXISTS (
           SELECT 1 FROM vcs_provider_backoff b WHERE b.connection_id=c.id AND b.until_at>statement_timestamp()
         ) AND NOT EXISTS (
           SELECT 1 FROM vcs_jobs j WHERE j.connection_id=c.id AND j.status='running' AND j.next_at>statement_timestamp()
         ) AND NOT EXISTS (
           SELECT 1 FROM vcs_smart_work w WHERE w.connection_id=c.id AND w.lease IS NOT NULL AND w.available_at>statement_timestamp()
         ) ORDER BY next.due,c.id LIMIT 1 FOR UPDATE OF c SKIP LOCKED`,
      );
      if (!connection) return;
      const {rows:[job]} = await client.query<Job>(
        `WITH candidate AS (
           SELECT j.connection_id,j.kind,(j.lease IS NOT NULL AND j.attempts >= $2) AS exhausted FROM vcs_jobs j
           WHERE j.connection_id=$1 AND j.next_at<=statement_timestamp()
             AND NOT EXISTS (
               SELECT 1 FROM vcs_jobs active WHERE active.connection_id=$1 AND
                 active.status='running' AND active.next_at>statement_timestamp()
             ) AND NOT EXISTS (
               SELECT 1 FROM vcs_smart_work w WHERE w.connection_id=$1 AND w.lease IS NOT NULL AND w.available_at>statement_timestamp()
             )
           ORDER BY j.next_at,j.kind LIMIT 1
         )
         UPDATE vcs_jobs j SET status='running',lease=gen_random_uuid(),error=NULL,
           next_at=clock_timestamp()+interval '2 minutes',updated_at=clock_timestamp(),
           attempts=CASE WHEN c.exhausted THEN j.attempts
             WHEN j.status IN ('completed','failed') THEN 1 ELSE j.attempts+1 END
         FROM candidate c WHERE j.connection_id=c.connection_id AND j.kind=c.kind
         RETURNING j.connection_id,j.kind,j.lease,j.attempts,j.full_sync,c.exhausted,statement_timestamp()::text AS started_at`,
        [connection.id,maxAttempts],
      );
      return job;
    });
  }

  private async run(job:Job, signal:AbortSignal) {
    const config = await this.connections.config(job.connection_id);
    if (!config) return;
    try {
      if (job.exhausted) throw new ProviderFailure('VCS_INTERRUPTED');
      const adapter = adapterFor(config.provider);
      const token = await this.connections.apiToken(config.id);
      if (!adapter || !token) throw new ProviderFailure('VCS_CONFIG');
      const outbound = siteOutbound(this.db.pool);
      const client = (url:string) => createProviderApi(outbound,url,adapter,token,signal,async () => {
        await this.connections.checkBackoff(config.id);
        await this.renew(job,config);
      },until => this.connections.deferProvider(config.id,config.version,until));
      const api = client(config.baseUrl);
      if (job.kind==='check') await this.check(job,config,adapter,api);
      else {
        for await (const page of adapter.repositories(api)) {
          const repos = page.map(repo => providerRepositorySchema.parse(repo));
          repos.sort((a,b) => a.externalId.localeCompare(b.externalId));
          await this.write(job,config,async client => {
            for (const repo of repos) await upsertRepository(client,config.id,{...repo,url:providerLink(config,repo.url)});
          });
        }
        // Data Center serves its paginated build status API alongside the versioned repository API.
        const historyRoot = config.provider==='bitbucket-dc'
          ? config.baseUrl.replace(/\/rest\/api\/(?:latest|1\.0)$/i,'')
          : config.baseUrl;
        const historyApi = historyRoot===config.baseUrl ? api : client(historyRoot);
        await this.syncRepositories(job,config,adapter,api,historyApi);
      }
      await this.finish(job,config);
    } catch (error) {
      if (signal.aborted) {
        await withSchedulerLeaseCleanup(() => this.finish(job,config,new ProviderFailure('VCS_INTERRUPTED',true)));
        return;
      }
      if (error===lostLease) {
        await this.release(job);
        return;
      }
      const failure = error instanceof ProviderFailure ? error : new ProviderFailure('VCS_RESPONSE');
      await this.finish(job,config,failure);
    }
  }

  private async check(
    job:Job, config:VcsConnectionConfig, adapter:NonNullable<ReturnType<typeof adapterFor>>,
    api:ReturnType<typeof createProviderApi>,
  ) {
    const override = await adapter.check(api);
    if (override) await this.write(job,config,async client => {
      await client.query('UPDATE vcs_connections SET detected_public_url=$2 WHERE id=$1 AND public_url IS NULL',
        [config.id,override]);
    });
  }

  private async syncRepositories(
    job:Job, config:VcsConnectionConfig, adapter:NonNullable<ReturnType<typeof adapterFor>>,
    api:ReturnType<typeof createProviderApi>, historyApi:ReturnType<typeof createProviderApi>,
  ) {
    let after:string|null = null;
    for (;;) {
      const {rows}: {rows:RepositoryRow[]} = await this.db.pool.query<RepositoryRow>(
        `SELECT id,external_id AS "externalId",name,path,url,requests_synced_at,ci_synced_at,ci_mapping_version FROM vcs_repositories r
         WHERE connection_id=$1 AND ($2::uuid IS NULL OR id>$2) AND EXISTS (
           SELECT 1 FROM vcs_repository_projects m WHERE m.repository_id=r.id
         ) ORDER BY id LIMIT 50`,[job.connection_id,after],
      );
      if (!rows.length) return;
      for (const repo of rows) {
        for await (const page of adapter.branches(api,repo)) {
          const branches = page.map(raw => {
            const item = branchSchema.parse(raw);
            return {...item,url:providerLink(config,item.url)};
          });
          await this.write(job,config,client => saveItems(client,repo.id,branches,job.started_at),repo.id);
        }
        await this.write(job,config,async client => {
          await client.query(
            `UPDATE vcs_items SET deleted=true,observed_at=$2 WHERE repository_id=$1 AND kind='branch' AND NOT deleted
             AND observed_at<$2`,[repo.id,job.started_at],
          );
        },repo.id);
        const started = Date.parse(job.started_at);
        const since = job.full_sync ? undefined : (repo.requests_synced_at?.toISOString() ??
          new Date(started-resyncMs).toISOString());
        let newest = repo.requests_synced_at?.getTime() ?? -Infinity;
        for await (const page of adapter.requests(api,repo,since)) {
          const requests = page.map(raw => {
            const item = requestSchema.parse(raw);
            if (item.updatedAt) newest = Math.max(newest,Date.parse(item.updatedAt));
            return {...item,url:providerLink(config,item.url)};
          });
          await this.write(job,config,client => saveItems(client,repo.id,requests,job.started_at),repo.id);
        }
        await this.write(job,config,async client => {
          await linkItems(client,repo.id);
          // Overlap the provider timestamp boundary with changes made during the scan.
          const safeTime = started-5000;
          const watermark = new Date(Number.isFinite(newest) ? Math.min(newest,safeTime) : safeTime);
          await client.query('UPDATE vcs_repositories SET requests_synced_at=greatest(requests_synced_at,$2) WHERE id=$1',
            [repo.id,watermark]);
        },repo.id);
        if (adapter.deployments) {
          for await (const records of adapter.deployments(api,repo)) {
            await this.write(job,config,(_client,tx) =>
              saveNativeRecords(tx,this.access,repo.id,config,records),repo.id);
          }
        }
        if (config.ciHistoryDays && adapter.ciHistory) await this.syncHistory(job,config,historyApi,repo,adapter.ciHistory);
      }
      after = rows.at(-1)!.id;
    }
  }

  private async syncHistory(job:Job,config:VcsConnectionConfig,api:ReturnType<typeof createProviderApi>,
    repo:RepositoryRow,history:NonNullable<VcsAdapter['ciHistory']>) {
    const to = new Date(job.started_at);
    const cutoff = to.getTime()-config.ciHistoryDays*dayMs;
    const from = new Date(job.full_sync || !repo.ci_synced_at
      ? cutoff : Math.max(cutoff,repo.ci_synced_at.getTime()-resyncMs));
    for await (const records of history(api,repo,{from,to,commits:this.historyCommits(repo.id,from,to)})) {
      if (records.length) await this.write(job,config,(_client,tx)=>
        saveNativeRecords(tx,this.access,repo.id,config,records),repo.id);
    }
    await this.write(job,config,async client=>{
      await client.query('UPDATE vcs_repositories SET ci_synced_at=$2 WHERE id=$1 AND ci_mapping_version=$3',
        [repo.id,to,repo.ci_mapping_version]);
    },repo.id);
  }

  private async *historyCommits(repositoryId:string,from:Date,to:Date) {
    let after:{time:string;id:string}|undefined;
    for (;;) {
      const {rows}: {rows:{sha:string;time:string;id:string}[]} = await this.db.pool.query(`
        SELECT external_id AS sha,happened_at::text AS time,id FROM vcs_items
        WHERE repository_id=$1 AND kind='commit' AND NOT deleted AND cardinality(issue_keys)>0
          AND happened_at BETWEEN $2 AND $3
          ${after ? 'AND (happened_at,id)>($4,$5)' : ''}
        ORDER BY happened_at,id LIMIT 50`,[repositoryId,from,to,...(after ? [after.time,after.id] : [])]);
      if (!rows.length) return;
      yield rows.map(row=>row.sha);
      after = rows.at(-1);
    }
  }

  private async write(job:Job, config:VcsConnectionConfig, work:(client:PoolClient,tx:Transaction) => Promise<void>, repository?:string) {
    await this.db.transaction(async tx => {
      const {client} = tx;
      const live = await this.connections.config(job.connection_id,client,true);
      if (live?.version!==config.version || job.kind==='sync' && live.ciHistoryDays!==config.ciHistoryDays) throw lostLease;
      const result = await client.query(
        'SELECT 1 FROM vcs_jobs WHERE connection_id=$1 AND kind=$2 AND lease=$3 FOR UPDATE',
        [job.connection_id,job.kind,job.lease],
      );
      if (!result.rowCount) throw lostLease;
      if (repository && !(await client.query('SELECT 1 FROM vcs_repositories WHERE id=$1 FOR UPDATE',[repository])).rowCount)
        return;
      await work(client,tx);
    });
  }

  private async renew(job:Job, config:VcsConnectionConfig) {
    await this.write(job,config,async client => {
      await client.query(
        "UPDATE vcs_jobs SET next_at=clock_timestamp()+interval '2 minutes' WHERE connection_id=$1 AND kind=$2 AND lease=$3",
        [job.connection_id,job.kind,job.lease],
      );
    });
  }

  private async finish(job:Job, config:VcsConnectionConfig, failure?:ProviderFailure) {
    await this.write(job,config,async client => {
      const retry = failure?.retry && (job.attempts < maxAttempts || failure.code==='VCS_RATE_LIMIT');
      const periodic = job.kind==='sync';
      const delay = retry ? Math.min(60000,1000*2**job.attempts) : periodic ? resyncMs : null;
      const next = delay===null ? undefined : retryNoSooner(delay,failure?.retryAt);
      await client.query(
        `UPDATE vcs_jobs SET
           status=CASE WHEN full_sync AND NOT $7 THEN 'queued' ELSE $4 END,lease=NULL,
           next_at=CASE WHEN full_sync AND NOT $7 THEN clock_timestamp() WHEN $5::double precision IS NULL THEN NULL
             ELSE ${retryAtSql(5,8)} END,
           full_sync=full_sync AND (NOT $7 OR $4='retrying'),
           error=$6,updated_at=clock_timestamp()
         WHERE connection_id=$1 AND kind=$2 AND lease=$3`,
        [job.connection_id,job.kind,job.lease,retry ? 'retrying' : failure ? 'failed' : 'completed',next?.afterMs ?? null,
          failure?.code ?? null,job.full_sync,next?.notBefore ?? null],
      );
    }).catch(async error => {
      if (error!==lostLease) throw error;
      await this.release(job);
    });
  }

  private async release(job:Job) {
    await this.db.transaction(({client}) => client.query(
      `UPDATE vcs_jobs SET status='queued',lease=NULL,next_at=clock_timestamp(),updated_at=clock_timestamp()
       WHERE connection_id=$1 AND kind=$2 AND lease=$3`,[job.connection_id,job.kind,job.lease],
    ));
  }
}
