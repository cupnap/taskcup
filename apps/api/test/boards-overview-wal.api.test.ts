import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seedPerfIssues} from '../src/seed-perf';
import {completeMigrationBackfills} from './backfill-fixture';

const scenarios = [
  ['title/description/priority',1,5000,"title=title||' · проверено',description=description||' Комментарий к накладной.',priority_id=(SELECT id FROM issue_priorities ORDER BY position DESC LIMIT 1)"],
  ['labels',5001,10000,"labels=labels || ARRAY['смена-' || (number%40)]"],
  ['assignee',10001,15000,"assignee_id=(SELECT id FROM users WHERE email='second-warehouse@example.test')"],
  ['status and estimate',15001,20000,"status_id=(SELECT id FROM issue_statuses WHERE project_id=issues.project_id AND category=CASE WHEN number%3=0 THEN 'in_progress' ELSE 'done' END ORDER BY position LIMIT 1),story_points=1+(number%21)"],
] as const;
type Stats={wal:number;updated:number;hot:number;countwrites:number;triggerCalls:number; breakdown:Record<string,string>};
type Single={wal:number;updated:number;hot:number;breakdown:Record<string,string>};

// Each edit is its own UPDATE and COMMIT, as from the API. All WAL records
// of these transactions count, with their COMMIT records.
async function measureSingle(pool:Pool) {
  const values:Single[]=[];
  const client=await pool.connect();
  try {
    await client.query('SET statement_timeout=0');
    await client.query('SET transaction_timeout=0');
    await client.query('SET synchronous_commit=on');
    await client.query('CREATE TEMP TABLE edit_xids (xid xid)');
    const statistics=async()=>{
      await client.query('SELECT pg_stat_force_next_flush()');
      await client.query('SELECT pg_stat_clear_snapshot()');
      const {rows:[data]}=await client.query<{updated:number;hot:number}>(`
        SELECT n_tup_upd::int AS updated,n_tup_hot_upd::int AS hot FROM pg_stat_user_tables WHERE relname='issues'`);
      return data!;
    };
    // The rolled-back batch measurement of another backend reports its counts late.
    for (let settled=await statistics(), checks=0; checks<50; checks++) {
      await new Promise(resolve=>setTimeout(resolve,200));
      const again=await statistics();
      if (again.updated===settled.updated && again.hot===settled.hot) break;
      settled=again;
    }
    for (const [,from,to,set] of scenarios) {
      await client.query('TRUNCATE edit_xids');
      await client.query(`
        CREATE OR REPLACE PROCEDURE pg_temp.edit_issues() LANGUAGE plpgsql AS $edit$
        DECLARE target integer; project uuid := (SELECT id FROM projects WHERE key='WRITE');
        BEGIN
          FOR target IN ${from}..${to} LOOP
            UPDATE issues SET ${set} WHERE project_id=project AND number=target;
            INSERT INTO edit_xids SELECT pg_current_xact_id()::text::xid;
            COMMIT;
          END LOOP;
        END
        $edit$`);
      const before=await statistics();
      const {rows:[beg]}=await client.query<{lsn:string}>('SELECT pg_current_wal_insert_lsn() AS lsn');
      await client.query('CALL pg_temp.edit_issues()');
      const {rows:[end]}=await client.query<{lsn:string}>('SELECT pg_current_wal_insert_lsn() AS lsn');
      const after=await statistics();
      const {rows: records}=await client.query<{kind:string;bytes:string}>(`
        SELECT resource_manager||'/'||record_type AS kind,sum(record_length)::bigint AS bytes
        FROM pg_get_wal_records_info($1,$2) WHERE xid IN (SELECT xid FROM edit_xids) GROUP BY 1 ORDER BY 1`,[beg!.lsn,end!.lsn]);
      values.push({wal:records.reduce((sum,row)=>sum+Number(row.bytes),0),updated:after.updated-before.updated,
        hot:after.hot-before.hot,breakdown:Object.fromEntries(records.map(row=>[row.kind,row.bytes]))});
    }
  } finally { client.release(true); }
  return values;
}

async function measure(pool:Pool) {
  const values:Stats[]=[];
  const client=await pool.connect();
  try {
    await client.query('SET statement_timeout=0');
    await client.query('SET transaction_timeout=0');
    for (const [name,from,to,set] of scenarios) {
      // Transaction statistics hold unflushed counts of the previous scenario.
      await client.query('SELECT pg_stat_force_next_flush()');
      await client.query('SELECT 1');
      await client.query('BEGIN');
      await client.query('SET LOCAL synchronous_commit=on');
      const {rows:[beg]}=await client.query<{xid:string; lsn:string}>(
        'SELECT pg_current_xact_id()::text AS xid,pg_current_wal_insert_lsn() AS lsn');
      const {rows:[p]}=await client.query<{'QUERY PLAN':[{Triggers:{'Trigger Name':string;Calls:number}[]}]}>(`
        EXPLAIN (ANALYZE, WAL, TIMING OFF, FORMAT JSON)
        UPDATE issues SET ${set} WHERE project_id=(SELECT id FROM projects WHERE key='WRITE') AND number BETWEEN $1 AND $2`,[from,to]);
      const {rows:[end]}=await client.query<{lsn:string;updated:number; hot:number; countwrites:number}>(`
        SELECT pg_current_wal_insert_lsn() AS lsn,
          (SELECT n_tup_upd::int FROM pg_stat_xact_user_tables WHERE relname='issues') AS updated,
          (SELECT n_tup_hot_upd::int FROM pg_stat_xact_user_tables WHERE relname='issues') AS hot,
          coalesce((SELECT sum(n_tup_ins+n_tup_upd+n_tup_del)::int FROM pg_stat_xact_user_tables
            WHERE relname LIKE 'board_issue_count%'),0) AS countwrites`);
      await client.query('COMMIT');
      assert.equal(end!.updated,to-from+1,name);
      const {rows: records}=await client.query<{kind:string;bytes:string}>(`
        SELECT resource_manager||'/'||record_type AS kind,sum(record_length)::bigint AS bytes
        FROM pg_get_wal_records_info($1,$2) WHERE xid=$3::xid GROUP BY 1 ORDER BY 1`,[beg!.lsn,end!.lsn,beg!.xid]);
      const wal=records.reduce((sum,row)=>sum+Number(row.bytes),0);
      assert.ok(wal>0);
      values.push({wal,updated:end!.updated,hot:end!.hot,countwrites:end!.countwrites,
        triggerCalls:p!['QUERY PLAN'][0].Triggers.find(tr=>tr['Trigger Name']==='board_count_update')?.Calls??0,
        breakdown:Object.fromEntries(records.map(row=>[row.kind,row.bytes]))});
    }
  } finally { await client.query('ROLLBACK'); client.release(true); }
  return values;
}

test('20,000 mixed issue edits, in batches and one per transaction, stay within 5% WAL overhead and preserve HOT',async t=>{
  const source=new URL(process.env.DATABASE_URL!);
  assert.ok(source.pathname.endsWith('_test'));
  const server=new Pool({connectionString:source.href});
  const suffix=randomUUID().replaceAll('-','');
  // Single edits run on their own copies: after the batches they would
  // repeat values already set and change no counter at all.
  const base='r3_write_base_'+suffix, head='r3_write_head_'+suffix;
  const baseSingle='r3_single_base_'+suffix, headSingle='r3_single_head_'+suffix;
  const url=(dbname:string)=>new URL('/'+dbname,source);
  const connect=(dbname:string)=>new Pool({connectionString:url(dbname).href,options:'-c transaction_timeout=15min'});
  t.after(async()=>{
    for (const name of [headSingle,baseSingle,head,base]) await server.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await server.end();
  });
  await server.query('CREATE DATABASE '+base);
  const seed=connect(base);
  try {
    await migrate(seed,'4149');
    await seed.query('CREATE EXTENSION pg_walinspect');
    await seed.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
    await seedPerfIssues(seed,'WRITE',20_000,{analyze:false});
    await seed.query("INSERT INTO users(email,name) VALUES ('second-warehouse@example.test','Наталья Савельева')");
    await seed.query('VACUUM (FREEZE) issues');
  } finally { await seed.end(); }
  for (const name of [head,baseSingle,headSingle]) await server.query('CREATE DATABASE '+name+' TEMPLATE '+base);
  const migrated=async(name:string,work:(pool:Pool)=>Promise<void>)=>{
    const pool=connect(name);
    try {
      await migrate(pool);
      await completeMigrationBackfills(url(name), 1000);
      await pool.query('VACUUM (FREEZE) issues');
      await work(pool);
    } finally { await pool.end(); }
  };
  let actual:Stats[]=[], single:Single[]=[], previous:Stats[]=[], previousSingle:Single[]=[];
  await migrated(head,async pool=>{ actual=await measure(pool); });
  await migrated(headSingle,async pool=>{ single=await measureSingle(pool); });
  const control=connect(base);
  try { previous=await measure(control); } finally { await control.end(); }
  const controlSingle=connect(baseSingle);
  try { previousSingle=await measureSingle(controlSingle); } finally { await controlSingle.end(); }
  let baseWal=0, headWal=0;
  for (const [i,[name]] of scenarios.entries()) {
    const b=previous[i]!, a=actual[i]!;
    t.diagnostic(name+' base='+JSON.stringify(b)+' head='+JSON.stringify(a)+
      ' deltaWal='+((a.wal/b.wal-1)*100).toFixed(2)+'%');
    baseWal+=b.wal;
    headWal+=a.wal;
    assert.ok(a.hot>=b.hot,name+' reduced HOT');
    assert.ok(a.countwrites<a.updated,name+' applied counter deltas per issue instead of per bucket');

  }
  t.diagnostic('mixed WAL base='+baseWal+' head='+headWal+' overhead='+((headWal/baseWal-1)*100).toFixed(2)+'%');
  let baseSingleWal=0, headSingleWal=0;
  for (const [i,[name,from,to]] of scenarios.entries()) {
    const b=previousSingle[i]!, a=single[i]!;
    t.diagnostic(name+' single base='+JSON.stringify(b)+' head='+JSON.stringify(a)+
      ' deltaWal='+((a.wal/b.wal-1)*100).toFixed(2)+'%');
    assert.equal(a.updated,to-from+1,name);
    assert.ok(a.hot>=b.hot,name+' reduced HOT of single edits');
    baseSingleWal+=b.wal;
    headSingleWal+=a.wal;
  }
  t.diagnostic('single-edit WAL base='+baseSingleWal+' head='+headSingleWal+' overhead='+((headSingleWal/baseSingleWal-1)*100).toFixed(2)+'%');
  assert.ok(headWal*100<=baseWal*105,'counter updates exceeded 5% mixed WAL overhead');
  assert.ok(headSingleWal*100<=baseSingleWal*105,'counter updates exceeded 5% WAL overhead on single edits');
});
