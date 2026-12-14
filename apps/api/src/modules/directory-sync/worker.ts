import {Inject,Injectable,Logger,type OnApplicationBootstrap,type OnModuleDestroy,type OnModuleInit} from '@nestjs/common';
import {AccessService,Database,EventBus,type Transaction} from '../../core';
import {appendAudit} from '../../core/audit';
import {BackgroundPoll} from '../../core/background-poll';
import {SecretStore} from '../secrets';
import {DirectorySnapshotStore,InvalidSnapshot,validateSnapshot,type ApplyRun,type DirectorySnapshot} from './snapshot';
import {readDirectory,resetLdapPassword,writeLdapDirectory,type LdapChange} from './connectors';
import {passwordSecret,requestSync,sourceSecret,sourceSettings,type QueuedChange,type StoredSource} from './sources';

type PullSource = Exclude<StoredSource,{provider:'scim'}>;
@Injectable()
export class DirectoryTransport {
  read(db:Database,source:PullSource,secret:string,signal:AbortSignal):Promise<DirectorySnapshot> {
    return readDirectory(db,source,secret,signal);
  }
  reset(db:Database,source:Extract<PullSource,{provider:'ldap'}>,secret:string,externalId:string,password:string,signal:AbortSignal) {
    return resetLdapPassword(db,source,secret,externalId,password,signal);
  }
  write(db:Database,source:Extract<PullSource,{provider:'ldap'}>,secret:string,change:LdapChange,signal:AbortSignal) {
    return writeLdapDirectory(db,source,secret,change,signal);
  }
}

type Claim = {id:string;source_id:string;source_revision:number;lease:string;attempt:number;apply_attempt:number;
  phase:ApplyRun['phase'];ldap_change:QueuedChange|null};
const attempts = 3;
const idleMs = 500;

@Injectable()
export class DirectorySyncWorker implements OnModuleInit,OnApplicationBootstrap,OnModuleDestroy {
  private readonly stopped = new AbortController();
  private readonly poll = new BackgroundPoll(()=>this.tick(),{
    idle:{initialMs:idleMs,maxMs:2000},
    onError:()=>{
      Logger.warn('Directory synchronization will retry',DirectorySyncWorker.name);
      return 1000;
    },
  });
  private unsubscribe?:()=>void;

  constructor(@Inject(Database) private readonly db:Database,@Inject(EventBus) private readonly bus:EventBus,
    @Inject(SecretStore) private readonly secrets:SecretStore,
    @Inject(DirectorySnapshotStore) private readonly snapshot:DirectorySnapshotStore,
    @Inject(DirectoryTransport) private readonly transport:DirectoryTransport,
    @Inject(AccessService) private readonly access:AccessService) {}

  onModuleInit() {
    this.unsubscribe = this.bus.subscribe(async event=>{
      if (event.type==='directory-sync.requested')
        await this.db.pool.query(`UPDATE directory_sync_runs SET ready_at=statement_timestamp()
          WHERE id=$1 AND source_id=$2 AND status='queued' AND ready_at IS NULL`,[event.payload.runId,event.payload.sourceId]);
      this.poll.wake();
    },{name:'directory-sync.enqueue',mode:'durable',fromBeginning:true,types:['directory-sync.requested','directory-sync.source.changed']});
  }

  onApplicationBootstrap() { this.poll.start(1000); }

  async onModuleDestroy() {
    this.stopped.abort();
    this.unsubscribe?.();
    await this.poll.stop();
  }

  private async deadlines() {
    const {rows:[row]} = await this.db.pool.query<{source_ms:number|null;run_ms:number|null}>(`
      SELECT ((extract(epoch FROM source_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS source_ms,
             ((extract(epoch FROM run_at)-extract(epoch FROM statement_timestamp()))*1000)::float8 AS run_ms
      FROM (SELECT
        (SELECT min(next_sync_at) FROM directory_sync_sources WHERE provider<>'scim' AND enabled) AS source_at,
        (SELECT min(greatest(ready_at,lease_until)) FROM directory_sync_runs
         WHERE status IN ('queued','running') AND ready_at IS NOT NULL) AS run_at
      ) deadlines`);
    return {source:row!.source_ms??Infinity,run:row!.run_ms??Infinity};
  }

  private async scheduleSource() {
    return this.db.transaction(async tx=>{
      const {rows:[source]} = await tx.client.query<{id:string;revision:number}>(`
        SELECT id,revision FROM directory_sync_sources WHERE provider<>'scim' AND enabled AND next_sync_at<=statement_timestamp()
        ORDER BY next_sync_at,id LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!source) return false;
      await tx.client.query(`UPDATE directory_sync_sources SET next_sync_at=statement_timestamp()+interval_minutes*interval '1 minute'
        WHERE id=$1`,[source.id]);
      await requestSync(tx,source.id,source.revision);
      return true;
    });
  }

  private async tick():Promise<number|'idle'|{idleUntil:number}> {
    const started = performance.now();
    const {source,run:nextRun} = await this.deadlines();
    const next = Math.min(source,nextRun);
    if (next>0)
      return Number.isFinite(next) ? {idleUntil:Math.ceil(next-(performance.now()-started))} : 'idle';
    const scheduled = source<=0 && await this.scheduleSource();
    if (nextRun>0) return scheduled ? 0 : idleMs;
    const {rows:[run]} = await this.db.pool.query<Claim>(`
      WITH head AS (
        SELECT id FROM directory_sync_runs WHERE ready_at<=statement_timestamp() AND status IN ('queued','running')
          AND (lease_until IS NULL OR lease_until<=statement_timestamp())
        ORDER BY ready_at,id LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      UPDATE directory_sync_runs r SET status='running',
        attempt=attempt+CASE WHEN r.phase IS NULL THEN 1 ELSE 0 END,
        apply_attempt=apply_attempt+CASE WHEN r.phase IS NULL THEN 0 ELSE 1 END,
        started_at=coalesce(started_at,statement_timestamp()),
        lease=gen_random_uuid(),lease_until=statement_timestamp()+interval '1 minute'
      FROM head WHERE r.id=head.id RETURNING r.id,source_id,source_revision,lease,attempt,phase,apply_attempt,ldap_change`);
    if (!run) return scheduled ? 0 : idleMs;
    await this.execute(run);
    return 0;
  }

  private async execute(run:Claim) {
    try {
      const {rows:[source]} = await this.db.pool.query<StoredSource>(`SELECT ${sourceSettings}
        FROM directory_sync_sources s WHERE s.id=$1 AND s.enabled AND s.revision=$2`,[run.source_id,run.source_revision]);
      if (!source || source.provider==='scim') {
        await this.fail(run,'configuration-changed','cancelled');
        return;
      }
      if (run.phase) {
        if (run.apply_attempt>attempts) await this.fail(run,'apply-failed','failed');
        else await this.apply(run);
        return;
      }
      if (run.attempt>attempts) {
        await this.fail(run,'provider-unavailable','failed');
        return;
      }
      const secret = await this.secrets.read(this.db.pool,sourceSecret(source.id));
      if (!secret) {
        await this.fail(run,'credential-required','failed');
        return;
      }
      const signal = AbortSignal.any([AbortSignal.timeout(30_000),this.stopped.signal]);
      if (run.ldap_change) {
        if (source.provider!=='ldap' || source.config.mode!=='read-write') {
          await this.fail(run,'configuration-changed','cancelled');
          return;
        }
        const change = run.ldap_change;
        if (change.operation==='password-reset') {
          const password = await this.secrets.read(this.db.pool,passwordSecret(run.id));
          if (!password) {
            await this.fail(run,'credential-required','failed');
            return;
          }
          await this.transport.reset(this.db,source,secret,change.externalId,password,signal);
        } else {
          await this.transport.write(this.db,source,secret,change,signal);
        }
        signal.throwIfAborted();
        await this.finishWrite(run);
        return;
      }
      const data = validateSnapshot(await this.transport.read(this.db,source,secret,signal));
      signal.throwIfAborted();
      await this.snapshot.prepare();
      if (await this.advance(run,data)) {
        run.phase = 'users';
        await this.apply(run);
      }
    } catch (error) {
      if (this.stopped.signal.aborted) {
        await this.fail(run,'interrupted');
        return;
      }
      if (error instanceof InvalidSnapshot) await this.fail(run,'invalid-snapshot','failed');
      else if (run.phase) await this.fail(run,'apply-failed',run.apply_attempt>=attempts?'failed':undefined);
      else await this.fail(run,'provider-unavailable',run.attempt>=attempts?'failed':undefined);
    }
  }

  private async apply(run:Claim) {
    await this.snapshot.prepare();
    while (!this.stopped.signal.aborted && await this.advance(run)) {
      // The page and cursor are committed together before the worker can take the next page.
    }
    if (this.stopped.signal.aborted) await this.fail(run,'interrupted');
  }

  private async advance(claim:Claim,data?:ReturnType<typeof validateSnapshot>) {
    return this.db.transaction(async tx=>{
      const {client} = tx;
      // The apply phase can take account and graph locks. Order them after the
      // permission lock, as in the other directory writers.
      if (!data) await this.access.lockPermissionChanges(client);
      const {rows:[source]} = await client.query<{id:string;max_deactivation_percent:number}>(`
        SELECT id,max_deactivation_percent FROM directory_sync_sources WHERE id=$1 AND revision=$2 AND enabled FOR UPDATE`,
      [claim.source_id,claim.source_revision]);
      if (!source) return false;
      const {rows:[run]} = await client.query<ApplyRun>(`SELECT id,phase,apply_cursor,baseline,source_revision
        FROM directory_sync_runs WHERE id=$1 AND lease=$2 AND status='running'
          AND lease_until>statement_timestamp() FOR UPDATE`,[claim.id,claim.lease]);
      if (!run) return false;
      const result = data ? await this.snapshot.stage(tx,run,source,data) : await this.snapshot.advance(tx,run,source);
      if (!result) {
        await client.query(`UPDATE directory_sync_runs
          SET lease_until=statement_timestamp()+interval '1 minute',apply_attempt=0,reason=NULL WHERE id=$1`,[run.id]);
        return true;
      }
      await this.finishApply(tx,run.id,source.id,result);
      return false;
    });
  }

  private async finishApply(tx:Transaction,runId:string,sourceId:string,
    result:{status:'succeeded'|'blocked';deactivated?:number}) {
    const {client} = tx;
    const {rows:[run]} = await client.query<{created:number;updated:number;deactivated:number;affected_projects:string[]}>(`
      UPDATE directory_sync_runs SET status=$2,finished_at=statement_timestamp(),lease=NULL,lease_until=NULL,
        phase=NULL,apply_cursor=0,reason=$3,deactivated=coalesce($4,deactivated) WHERE id=$1
      RETURNING created,updated,deactivated,affected_projects`,
    [runId,result.status,result.status==='blocked'?'deactivation-threshold':null,result.deactivated??null]);
    await client.query('DELETE FROM directory_sync_stage WHERE run_id=$1',[runId]);
    await this.snapshot.reportOrphans(tx,run!.affected_projects,sourceId);
    await appendAudit(client,{id:sourceId},{action:'directory-sync.manage',via:'system',actorId:null,credentialId:null,
      projectId:null,objectId:sourceId,ip:null,userAgent:'other',details:{method:'SYNC',route:'directory-sync/'+result.status}});
    if (result.status==='succeeded')
      tx.publish({type:'directory-sync.completed',payload:{sourceId,created:run!.created,updated:run!.updated,deactivated:run!.deactivated}});
  }

  private async finishWrite(run:Claim) {
    await this.db.transaction(async ({client})=>{
      const source = await client.query('SELECT FROM directory_sync_sources WHERE id=$1 AND revision=$2 AND enabled FOR UPDATE',
        [run.source_id,run.source_revision]);
      if (!source.rowCount) return;
      const done = await client.query(`UPDATE directory_sync_runs SET status='succeeded',finished_at=statement_timestamp(),
        lease=NULL,lease_until=NULL,reason=NULL,ldap_change=NULL WHERE id=$1 AND lease=$2 AND status='running'`,[run.id,run.lease]);
      if (!done.rowCount) return;
      await this.secrets.remove(client,passwordSecret(run.id));
      await client.query('UPDATE directory_sync_sources SET next_sync_at=statement_timestamp() WHERE id=$1',[run.source_id]);
      await appendAudit(client,{id:run.source_id},{action:'directory-sync.manage',via:'system',actorId:null,credentialId:null,
        projectId:null,objectId:run.source_id,ip:null,userAgent:'other',details:{method:'SYNC',route:'directory-sync/ldap-write'}});
    });
  }

  private async fail(run:Claim,reason:string,status?:'failed'|'cancelled') {
    await this.db.transaction(async tx=>{
      const {client} = tx;
      const {rows:[updated]} = await client.query<{affected_projects:string[]}>(`
        UPDATE directory_sync_runs SET status=coalesce($3::text,'queued'),reason=$4,
        ready_at=statement_timestamp()+($5::int*interval '1 second'),
        finished_at=CASE WHEN $3 IS NULL THEN NULL ELSE statement_timestamp() END,
        ldap_change=CASE WHEN $3 IS NULL THEN ldap_change ELSE NULL END,
        phase=CASE WHEN $3 IS NULL THEN phase ELSE NULL END,lease=NULL,lease_until=NULL
        WHERE id=$1 AND lease=$2 AND status='running' RETURNING affected_projects`,[run.id,run.lease,status??null,reason,run.attempt*5]);
      if (status && updated) {
        await this.snapshot.reportOrphans(tx,updated.affected_projects,run.source_id);
        await client.query('DELETE FROM directory_sync_stage WHERE run_id=$1',[run.id]);
        await this.secrets.remove(client,passwordSecret(run.id));
      }
    });
  }
}
