import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { Pool } from 'pg';
import { ClusterMembership } from './cluster';
import { databaseTransport } from './database-transport';
import { timeoutMs } from './outbox/configuration';
import { schedulerFence } from './scheduler-fence';

type Lease = {generation:string; deadline:number; lost:AbortController; timer?:NodeJS.Timeout};

// Take an exclusive row lock before changing generations. Skip a row with
// in-flight fenced writes and let the next poll retry the takeover.
// Expire job leases atomically, leaving their attempt counts and claim tokens
// so workers can recognize interrupted work and enforce the retry limit.
const claim = `WITH expired AS (
  SELECT name FROM scheduler_leases
  WHERE name=$1 AND expires_at<=clock_timestamp() FOR UPDATE SKIP LOCKED
), takeover AS (
  UPDATE scheduler_leases lease SET node_id=$2,generation=lease.generation+1,
    expires_at=clock_timestamp()+$3::int*interval '1 millisecond'
  FROM expired WHERE lease.name=expired.name
  RETURNING lease.name,lease.generation
), initialized AS (
  INSERT INTO scheduler_leases(name,node_id,generation,expires_at)
  SELECT $1,$2,1,clock_timestamp()+$3::int*interval '1 millisecond'
  WHERE NOT EXISTS (SELECT 1 FROM scheduler_leases WHERE name=$1)
  ON CONFLICT(name) DO NOTHING
  RETURNING name,generation
), acquired AS (
  SELECT name,generation FROM takeover UNION ALL SELECT name,generation FROM initialized
), mail AS (
  UPDATE mail_inbox_handlers SET lease_id=NULL,lease_until=NULL
  WHERE lease_id IS NOT NULL AND EXISTS (SELECT 1 FROM acquired WHERE name='mail.incoming')
), git AS (
  UPDATE vcs_jobs SET next_at=least(next_at,clock_timestamp())
  WHERE status='running' AND lease IS NOT NULL AND EXISTS (SELECT 1 FROM acquired WHERE name='vcs.jobs')
), smart AS (
  UPDATE vcs_smart_work SET available_at=least(available_at,clock_timestamp())
  WHERE lease IS NOT NULL AND EXISTS (SELECT 1 FROM acquired WHERE name='vcs.jobs')
) SELECT generation FROM acquired`;

@Injectable()
export class SchedulerLeadership implements OnApplicationShutdown {
  private readonly ttl = timeoutMs('TASKCUP_SCHEDULER_LEASE_MS',45_000);
  private readonly pool = new Pool({
    ...databaseTransport,
    connectionString:process.env.DATABASE_URL,max:2,
    connectionTimeoutMillis:2000,statement_timeout:1800,query_timeout:2200,
    application_name:'taskcup-schedulers',
  });
  private readonly leases = new Map<string,Lease>();
  private stopped = false;

  constructor(@Inject(ClusterMembership) private readonly cluster:Pick<ClusterMembership,'id'>) {
    if (this.ttl<3000 || this.ttl>45_000) throw Error('TASKCUP_SCHEDULER_LEASE_MS must be between 3000 and 45000');
    this.pool.on('error',() => Logger.warn('Scheduler connection closed','Cluster'));
  }

  async tryRun<T>(name:string, shutdown:AbortSignal, work:(signal:AbortSignal)=>Promise<T>) {
    if (this.stopped || shutdown.aborted) return;
    let lease = this.leases.get(name);
    if (!lease) {
      const deadline = performance.now()+this.ttl;
      const {rows:[acquired]} = await this.pool.query<{generation:string}>(claim,[name,this.cluster.id,this.ttl]);
      if (!acquired) return;
      lease = {generation:acquired.generation,deadline,lost:new AbortController()};
      this.leases.set(name,lease);
      this.scheduleRenewal(name,lease);
    }
    const signal = AbortSignal.any([shutdown,lease.lost.signal]);
    if (!signal.aborted) return schedulerFence.run({name,generation:lease.generation,signal},()=>work(signal));
  }

  private scheduleRenewal(name:string, lease:Lease, wait=Math.floor(this.ttl/4)) {
    if (this.stopped) return;
    lease.timer = setTimeout(async () => {
      try {
        const deadline = performance.now()+this.ttl;
        const {rowCount} = await this.pool.query(`UPDATE scheduler_leases
          SET expires_at=clock_timestamp()+$3::int*interval '1 millisecond'
          WHERE name=$1 AND generation=$2 AND expires_at>clock_timestamp()`,[name,lease.generation,this.ttl]);
        if (rowCount) {
          lease.deadline = deadline;
          this.scheduleRenewal(name,lease);
          return;
        }
      } catch {
        if (performance.now()+250 < lease.deadline) {
          this.scheduleRenewal(name,lease,250);
          return;
        }
        Logger.warn('Scheduler could not renew lease','Cluster');
      }
      this.leases.delete(name);
      lease.lost.abort();
    },wait);
    lease.timer.unref();
  }

  async onApplicationShutdown() {
    this.stopped = true;
    await Promise.all([...this.leases].map(async ([name,lease]) => {
      clearTimeout(lease.timer);
      lease.lost.abort();
      await this.pool.query(`UPDATE scheduler_leases SET expires_at=clock_timestamp()
        WHERE name=$1 AND generation=$2`,[name,lease.generation]).catch(() => undefined);
    }));
    await this.pool.end();
  }
}
