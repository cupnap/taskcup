import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import type {Pool,PoolClient} from 'pg';

export type IssueWriteMetrics = {updates:number;newPageUpdates:number;hot:number;walPerUpdate:number;walPerRequest:number;clusterWalPerRequest?:number};

export async function issueWriteCounters(client:Pick<PoolClient,'query'>) {
  await client.query('SELECT pg_stat_force_next_flush()');
  const {rows:[row]}=await client.query<{updates:number;newPageUpdates:number;hot:number;lsn:string}>(`
    SELECT n_tup_upd::int AS updates,n_tup_newpage_upd::int AS "newPageUpdates",
      n_tup_hot_upd::int AS hot,pg_current_wal_insert_lsn() AS lsn
    FROM pg_stat_user_tables WHERE relname='issues'`);
  return row!;
}

export async function issueWriteDelta(client:Pick<PoolClient,'query'>,before:Awaited<ReturnType<typeof issueWriteCounters>>,
  operations:number):Promise<IssueWriteMetrics> {
  const after=await issueWriteCounters(client);
  const {rows:[row]}=await client.query<{bytes:number}>(
    'SELECT pg_wal_lsn_diff($1,$2)::float8 AS bytes',[after.lsn,before.lsn]);
  const updates=after.updates-before.updates;
  assert.ok(updates>=operations,`Only ${updates} issue heap updates were measured across ${operations} operations`);
  return {updates,newPageUpdates:after.newPageUpdates-before.newPageUpdates,hot:100*(after.hot-before.hot)/updates,
    walPerUpdate:row!.bytes/updates,walPerRequest:row!.bytes/operations};
}

export async function flushIssueStats(pool:Pool) {
  // The PATCH requests use more than one database session. Flush each writer's
  // local counters before sampling the totals from the statistics collector.
  await delay(1100);
  const count=pool.totalCount;
  const clients:PoolClient[]=[];
  try {
    for (let index=0;index<count;index++) clients.push(await pool.connect());
    for (const client of clients) await client.query('SELECT pg_stat_force_next_flush()');
  } finally {
    for (const client of clients) client.release();
  }
}

export async function issueWalForTransactions(client:Pick<PoolClient,'query'>,
  before:Awaited<ReturnType<typeof issueWriteCounters>>,cluster:IssueWriteMetrics,ids:readonly string[],
):Promise<IssueWriteMetrics> {
  const {rows:[wal]}=await client.query<{bytes:number;transactions:number}>(`
    SELECT sum(w.record_length)::float8 AS bytes,
      count(*) FILTER (WHERE w.resource_manager='Transaction' AND w.record_type='COMMIT')::int AS transactions
    FROM pg_get_wal_records_info($1,pg_current_wal_lsn()) w
    JOIN unnest($2::xid[]) requested(id) ON requested.id=w.xid`,[before.lsn,ids]);
  assert.equal(wal?.transactions,ids.length,'WAL contains a commit for every sampled edit');
  return {...cluster,walPerUpdate:wal!.bytes/cluster.updates,walPerRequest:wal!.bytes/ids.length,
    clusterWalPerRequest:cluster.walPerRequest};
}

// Five independent transactions per issue. Attribute WAL to those transactions
// so cluster checkpoints, autovacuum and hint bits do not obscure the write cost.
export async function estimateIssueWrites(pool:Pool,ids:readonly string[]):Promise<IssueWriteMetrics> {
  const writer=await pool.connect();
  try {
    await writer.query('CREATE TEMP TABLE issue_write_transactions(id xid NOT NULL)');
    await writer.query("SET synchronous_commit='on'");
    await writer.query("SELECT set_config('taskcup.test_issue_write_sample',$1::uuid[]::text,false)",[ids]);
    const before=await issueWriteCounters(writer);
    await writer.query(`DO $writes$
      DECLARE ids uuid[] := current_setting('taskcup.test_issue_write_sample')::uuid[];
      BEGIN
        FOR pass IN 0..4 LOOP
          FOR ordinal IN 1..cardinality(ids) LOOP
            UPDATE issues SET story_points=pass+(ordinal-1)%8+1,updated_at=clock_timestamp()
            WHERE id=ids[ordinal];
            INSERT INTO issue_write_transactions VALUES(pg_current_xact_id()::xid);
            COMMIT;
          END LOOP;
        END LOOP;
      END;
      $writes$`);
    const operations=ids.length*5;
    const cluster=await issueWriteDelta(writer,before,operations);
    const {rows}=await writer.query<{id:string}>('SELECT id::text FROM issue_write_transactions');
    assert.equal(rows.length,operations);
    return await issueWalForTransactions(writer,before,cluster,rows.map(({id})=>id));
  } finally {writer.release(true);}
}

export async function issueWriteSample(pool:Pick<Pool,'query'>,projectId:string,numbers:[number,number],size=1000) {
  const {rows}=await pool.query<{id:string;number:number}>(`SELECT id,number FROM issues
    WHERE project_id=$1 AND number BETWEEN $2 AND $3 ORDER BY md5(number::text) LIMIT $4`,[projectId,...numbers,size]);
  assert.equal(rows.length,size);
  return rows;
}
