import { Inject, Injectable, Logger, type OnApplicationBootstrap, type OnModuleDestroy } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { DatabaseError, Pool } from 'pg';
import type { ClusterNodeDiagnostics, ClusterStatus } from '@taskcup/shared';
import { Database, EventBus } from './database';
import { activeHeartbeat } from './cluster-heartbeat';
import { ApiError } from './errors';
import { timeoutMs } from './outbox/configuration';
import { supportedPostgresMajor } from './release-compatibility';

const releasePattern = /^[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}$/;
const databaseProbeGraceMs = 5000;
const databaseStatus = `current_setting('server_version_num')::integer / 10000 AS major,
  NOT pg_is_in_recovery() AND current_setting('transaction_read_only')='off' AS writable`;
// Overlapping probes may also wait for a connection held by a slow one or open a new one that PostgreSQL does not answer yet.
const slowMessages=new Set([
  'Query read timeout','timeout exceeded when trying to connect','Connection terminated due to connection timeout',
]);
const slowProbe=(error:unknown)=>(error instanceof DatabaseError && error.code==='57014') ||
  (error instanceof Error && slowMessages.has(error.message));

@Injectable()
export class ClusterMembership implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly pool: Pool;
  readonly id = randomUUID();
  private readonly startedAt = new Date();
  private readonly release = process.env.TASKCUP_RELEASE_VERSION ?? 'development';
  private readonly livenessGraceMs = timeoutMs('TASKCUP_OUTBOX_LIVENESS_GRACE_MS',10_000);
  private nextPrune = 0;
  private timer?: NodeJS.Timeout;
  private heartbeat?: Promise<void>;
  private draining = false;
  private databaseProbeAt = -Infinity;
  private databaseReadyAt = -Infinity;
  private diagnostics?:()=>Omit<ClusterNodeDiagnostics,'databaseLatencyMs'>;

  constructor(@Inject(Database) private readonly db: Database, @Inject(EventBus) private readonly events: EventBus) {
    if (!releasePattern.test(this.release)) throw Error('Invalid TASKCUP_RELEASE_VERSION');
    this.pool = new Pool({
      ...db.pool.options, max:2, connectionTimeoutMillis:900,
      statement_timeout:2600, query_timeout:3200, application_name:'taskcup-cluster',
    });
    this.pool.on('error', () => Logger.warn('Cluster probe connection closed', 'Cluster'));
  }

  isLive(extraGraceMs = 0) {
    return this.events.stalledForMs() < this.livenessGraceMs+extraGraceMs;
  }

  setDiagnostics(sample:()=>Omit<ClusterNodeDiagnostics,'databaseLatencyMs'>) {
    this.diagnostics = sample;
  }

  async forget(id:string) {
    await this.db.transaction(async ({client}) => {
      const {rowCount} = await client.query(`DELETE FROM cluster_nodes
        WHERE id=$1 AND seen_at < ${activeHeartbeat}`,[id]);
      if (rowCount) {
        await client.query(`UPDATE scheduler_leases SET expires_at=clock_timestamp()
          WHERE node_id=$1 AND expires_at>statement_timestamp()`,[id]);
        return {id};
      }
      if ((await client.query('SELECT 1 FROM cluster_nodes WHERE id=$1',[id])).rowCount)
        throw new ApiError(409,'CONFLICT','Cluster node still reports heartbeats');
      throw new ApiError(404,'NOT_FOUND','Resource not found');
    });
  }

  async onApplicationBootstrap() {
    this.heartbeat = this.beat();
    await this.heartbeat;
    this.schedule();
  }

  beginDrain() {
    if (this.draining) return this.heartbeat;
    this.draining = true;
    clearTimeout(this.timer);
    if (this.heartbeat) this.heartbeat = this.heartbeat.then(()=>this.beat());
    return this.heartbeat;
  }

  async onModuleDestroy() {
    await this.beginDrain();
    await this.pool.end();
  }

  private schedule() {
    if (this.draining) return;
    this.timer = setTimeout(() => {
      this.heartbeat = this.beat().finally(() => this.schedule());
    },5000);
    this.timer.unref();
  }

  private async beat() {
    const state = this.draining ? 'draining' : this.events.isHealthy() ? 'ready' : 'degraded';
    try {
      const start = performance.now();
      await this.pool.query('SELECT 1');
      const databaseLatencyMs = performance.now()-start;
      const sample = this.diagnostics?.();
      const heartbeat = sample ? {...sample,databaseLatencyMs} : null;
      await this.pool.query(`INSERT INTO cluster_nodes(id,release,started_at,state,diagnostics) VALUES($1,$2,$3,$4,$5)
        ON CONFLICT(id) DO UPDATE SET state=excluded.state,diagnostics=excluded.diagnostics,seen_at=clock_timestamp()`,
      [this.id,this.release,this.startedAt,state,heartbeat]);
      if (!this.draining && performance.now() >= this.nextPrune) {
        await this.pool.query("DELETE FROM cluster_nodes WHERE seen_at < statement_timestamp() - interval '1 day'");
        this.nextPrune = performance.now() + 3600_000;
      }
    } catch {
      Logger.warn('Could not record replica heartbeat', 'Cluster');
    }
  }

  async readiness() {
    if (!this.draining && this.events.isHealthy()) {
      const startedAt = performance.now();
      const {status,slow} = await this.pool.query<ClusterStatus['database'] & {registered:boolean}>(
        `SELECT ${databaseStatus},EXISTS (
           SELECT FROM cluster_nodes WHERE id=$1 AND seen_at>=${activeHeartbeat}
         ) AS registered`,[this.id],
      ).then(({rows})=>({status:rows[0],slow:false}), (error:unknown)=>({status:undefined,slow:slowProbe(error)}));
      const now = performance.now();
      if (!slow && startedAt >= this.databaseProbeAt) {
        this.databaseProbeAt = startedAt;
        this.databaseReadyAt = status?.writable && status.major === supportedPostgresMajor && status.registered
          ? now : -Infinity;
      }
      // A slow query can use a recent success. A refusal, read-only database or
      // missing heartbeat makes the replica unavailable immediately.
      if ((status || slow) && !this.draining && this.events.isHealthy() && now-this.databaseReadyAt < databaseProbeGraceMs) return;
    }
    throw new ApiError(503,'SERVICE_UNAVAILABLE','Service unavailable');
  }

  async snapshot(): Promise<ClusterStatus> {
    type Result = Pick<ClusterStatus,'nodes'|'leaders'> & {sampledAt:Date; major:number; writable:boolean};
    const result = await this.pool.query<Result>(`SELECT statement_timestamp() AS "sampledAt", ${databaseStatus},
      (SELECT coalesce(jsonb_agg(to_jsonb(node) ORDER BY node."startedAt",node.id),'[]'::jsonb) FROM (
        SELECT id, release, started_at AS "startedAt", seen_at AS "lastSeenAt", diagnostics,
          CASE WHEN seen_at < ${activeHeartbeat}
            THEN CASE WHEN state='draining' THEN 'stopped' ELSE 'unreachable' END ELSE state END AS state
        FROM cluster_nodes WHERE seen_at >= statement_timestamp()-interval '1 day' ORDER BY seen_at DESC,id LIMIT 1000
      ) node) AS nodes,
      (SELECT coalesce(jsonb_agg(to_jsonb(leader) ORDER BY name),'[]'::jsonb) FROM (
        SELECT name,node_id AS "nodeId",expires_at AS "expiresAt"
        FROM scheduler_leases WHERE expires_at>statement_timestamp()
      ) leader) AS leaders`).catch(() => undefined);
    const row = result?.rows[0];
    if (!row) throw new ApiError(503,'SERVICE_UNAVAILABLE','Cluster status unavailable');
    return {
      sampledAt:row.sampledAt.toISOString(),
      database:{major:row.major,writable:row.writable},
      leaders:row.leaders.map(leader=>({...leader,expiresAt:new Date(leader.expiresAt).toISOString()})),
      nodes:row.nodes.map(node=>({
        ...node, startedAt:new Date(node.startedAt).toISOString(), lastSeenAt:new Date(node.lastSeenAt).toISOString(),
      })),
    };
  }
}
