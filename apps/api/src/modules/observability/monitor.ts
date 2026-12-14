import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { observabilityCheckNameSchema, type Actor, type ObservabilityHealth, type ObservabilityLogLevel, type ObservabilityPublicStatus } from '@taskcup/shared';
import { AccessService, Database, EventBus } from '../../core';
import { checkDatabaseConnection } from '../../core/database';
import { ClusterMembership } from '../../core/cluster';
import { databaseTransport } from '../../core/database-transport';
import { DiagnosticJobs } from '../../core/diagnostics/jobs';
import { DiagnosticTelemetry } from '../../core/diagnostics/telemetry';
import { positiveInteger } from '../../core/outbox/configuration';
import { QueryExecution } from '../query';
import { OperationalAlerts } from './alerts';
import { readQueues } from './signals';
import { requireOperationalWrite } from './write-access';

type Check = ObservabilityHealth['checks'][number];
type DatabaseIncident = {id:string;openedAt:string;resolvedAt:string};
type PoolSignal = ObservabilityHealth['pools'][number];
type Logs = ObservabilityLogLevel & {revision:string};
const localChecks = ['databasePool','tqlPool','eventLoop','memory'] as const;
const queueThresholds = {outbox:30,webhooks:300,mail:300,vcs:300};
const periodMs = 10_000;
const condition = (value:number, warning:number, critical:number): Check['state'] => value>=critical?'critical':value>=warning?'warning':'ok';
const availability = {ok:'operational',warning:'degraded',critical:'outage',unknown:'unknown'} as const;

@Injectable()
export class ObservabilityMonitor implements OnApplicationBootstrap, OnModuleInit, OnModuleDestroy {
  private readonly pool: Pool;
  private readonly job: ReturnType<DiagnosticJobs['register']>;
  private readonly replica = randomUUID();
  private readonly staleMs = positiveInteger('OUTBOX_CONSUMER_STALE_MS',86400000);
  private readonly dbCapacity = positiveInteger('DATABASE_POOL_SIZE',10);
  private timer?: NodeJS.Timeout;
  private unsubscribe?: () => void;
  private stopped = false;
  private inflight?: Promise<void>;
  private snapshot?: ObservabilityHealth;
  private databaseOutage?: Pick<DatabaseIncident,'id'|'openedAt'>;
  private readonly recoveredOutages: DatabaseIncident[] = [];

  constructor(@Inject(Database) private readonly db: Database, @Inject(EventBus) private readonly events: EventBus,
    @Inject(QueryExecution) private readonly tql: QueryExecution, @Inject(DiagnosticTelemetry) private readonly telemetry: DiagnosticTelemetry,
    @Inject(OperationalAlerts) private readonly alerts: OperationalAlerts, @Inject(AccessService) private readonly access: AccessService,
    @Inject(DiagnosticJobs) jobs: DiagnosticJobs, @Inject(ClusterMembership) cluster:ClusterMembership) {
    this.pool = new Pool({...databaseTransport,connectionString:this.db.pool.options.connectionString,max:1,
      connectionTimeoutMillis:800,statement_timeout:1000,query_timeout:1500,application_name:'taskcup-observability',onConnect:checkDatabaseConnection});
    this.pool.on('error',()=>Logger.warn('Probe connection closed','Database'));
    this.job = jobs.register('observability.sample');
    cluster.setDiagnostics(()=>({
      requests:this.telemetry.requests,serverErrors:this.telemetry.serverErrors,inFlight:this.telemetry.inFlight,
      runtime:this.telemetry.runtime(),jobs:jobs.list(),pools:this.pools(),
    }));
  }

  onModuleInit() {
    this.unsubscribe = this.events.subscribe(async event => {
      if (event.type==='observability.logging.changed') await this.loadLevels();
    },{mode:'broadcast',name:'observability.logging'});
  }

  onApplicationBootstrap() { this.schedule(0); }
  async onModuleDestroy() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.unsubscribe?.();
    await this.inflight;
    this.job.remove();
    await this.pool.end();
  }

  private schedule(ms: number) {
    if (this.stopped) return;
    this.job.schedule(ms);
    this.timer = setTimeout(() => { void this.refresh().finally(() => this.schedule(periodMs)); },ms);
    this.timer.unref();
  }

  refresh() {
    return this.inflight ??= this.sample().catch(()=>Logger.warn('Sampling failed','Diagnostics')).finally(()=>{ this.inflight=undefined; });
  }

  async health(): Promise<ObservabilityHealth> {
    if (!this.snapshot) await this.refresh();
    const sampling = this.snapshot ?? {sampledAt:new Date().toISOString(),queues:[],
      checks:observabilityCheckNameSchema.options.map(name=>({name,state:'unknown' as const}))};
    return {...sampling,pools:this.pools(),runtime:this.telemetry.runtime(),
      requests:this.telemetry.requests,serverErrors:this.telemetry.serverErrors};
  }

  status(policyUnavailable: boolean): ObservabilityPublicStatus {
    const state = (name:Check['name']) => this.snapshot?.checks.find(check=>check.name===name)?.state ?? 'unknown';
    const database = policyUnavailable ? 'outage' : availability[state('database')==='ok'?state('databaseWritable'):state('database')];
    const outbox = this.events.isHealthy() ? availability[state('outbox')] : 'outage';
    const status = database==='outage' || outbox==='outage' ? 'outage'
      : database==='degraded' || outbox==='degraded' ? 'degraded'
      : database==='unknown' || outbox==='unknown' ? 'unknown' : 'operational';
    return {status,checkedAt:policyUnavailable ? new Date().toISOString() : this.snapshot?.sampledAt ?? new Date().toISOString()};
  }

  levels() { return this.telemetry.levels(); }
  async updateLog(actor: Actor, input: ObservabilityLogLevel) {
    const row = await this.db.transaction(async tx => {
      await tx.client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup:observability:log:'||$1,0))",[input.component]);
      await requireOperationalWrite(this.access,tx.client,actor,true);
      const {rows:[result]} = await tx.client.query<Logs>(`INSERT INTO observability_log_levels(component,level) VALUES($1,$2)
        ON CONFLICT(component) DO UPDATE SET level=excluded.level,revision=nextval('observability_log_revision')
        RETURNING component,level,revision`,[input.component,input.level]);
      tx.publish({type:'observability.logging.changed',payload:input});
      return result!;
    });
    this.telemetry.configure([row]);
    return input;
  }

  private async loadLevels() {
    const {rows} = await this.pool.query<Logs>('SELECT component,level,revision FROM observability_log_levels');
    this.telemetry.configure(rows);
  }

  private pools(): PoolSignal[] {
    const pool = this.db.pool;
    return [{name:'database',size:pool.totalCount,idle:pool.idleCount,used:pool.totalCount-pool.idleCount,
      waiting:pool.waitingCount,capacity:this.dbCapacity},this.tql.diagnostics()];
  }

  private async probe() {
    const start = Date.now();
    const {rows:[row]} = await this.pool.query<{at:string;writable:boolean;searchIndex:boolean}>(`SELECT
      clock_timestamp()::text AS at,NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off' AS writable,
      (SELECT count(*)=2 AND bool_and(indisvalid AND indisready) FROM pg_index
       WHERE indexrelid IN (to_regclass('query_issues_fts'),to_regclass('query_issue_title_terms'))) AS "searchIndex"`);
    if (!row) return;
    return {...row,clockSkew:Math.abs(Date.parse(row.at)-(start+Date.now())/2)/1000};
  }

  private trackDatabase(state: boolean, at: string) {
    if (!state) {
      this.databaseOutage ??= {id:randomUUID(),openedAt:at};
    } else if (this.databaseOutage) {
      this.recoveredOutages.push({...this.databaseOutage,resolvedAt:at});
      this.databaseOutage = undefined;
    }
  }

  private async sample() {
    this.job.run();
    let failed = false;
    try {
      const probe = await this.probe().catch(()=>undefined);
      const queues = probe ? await readQueues(this.pool,this.staleMs).catch(()=>[]) : [];
      this.telemetry.resetRuntimeWindow();
      const runtime = this.telemetry.runtime();
      const sampledAt = new Date().toISOString();
      this.trackDatabase(!!probe?.writable,sampledAt);
      const states = new Map<Check['name'],Check['state']>([
        ['database',probe?'ok':'critical'],
        ['databaseWritable',probe?(probe.writable?'ok':'critical'):'unknown'],
        ['databaseClock',probe?condition(probe.clockSkew,2,10):'unknown'],
        ['searchIndex',probe?(probe.searchIndex?'ok':'critical'):'unknown'],
        ['eventLoop',condition(runtime.eventLoopDelaySeconds,0.2,1)],
        ['memory',condition(runtime.heapUsedBytes/runtime.heapLimitBytes,0.8,0.95)],
      ]);
      const pools = this.pools();
      for (const {name,waiting,capacity} of pools) states.set(name==='database'?'databasePool':'tqlPool',condition(waiting,1,capacity*2));
      for (const {name,oldestSeconds,failed} of queues) {
        const state = condition(oldestSeconds,queueThresholds[name],queueThresholds[name]*4);
        states.set(name,state==='ok' && failed>0 ? 'warning' : state);
      }
      const outboxHealthy = this.events.isHealthy();
      const checks = observabilityCheckNameSchema.options.map(name=>({name,state:states.get(name) ?? 'unknown'}));
      this.snapshot = {sampledAt,pools,queues,runtime,requests:this.telemetry.requests,serverErrors:this.telemetry.serverErrors,
        checks:checks.map(check=>check.name==='outbox' && !outboxHealthy ? {...check,state:'critical'} : check)};
      failed = !probe || !queues.length;
      if (!probe) return;
      const local = checks.filter(check=>localChecks.some(name=>name===check.name));
      const shared = checks.filter(check=>!local.includes(check));
      local.push({name:'outbox',state:outboxHealthy?'ok':'critical'});
      if (probe.writable) {
        while (this.recoveredOutages[0]) {
          await this.alerts.recordDatabaseOutage(this.recoveredOutages[0]);
          this.recoveredOutages.shift();
        }
        await this.alerts.reconcile(probe.at,shared,local,this.replica);
      }
      await this.loadLevels();
    } catch (error) {
      failed = true;
      throw error;
    } finally { this.job.finish(failed); }
  }
}
