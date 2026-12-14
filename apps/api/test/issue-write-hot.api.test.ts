import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Pool,type PoolClient} from 'pg';
import {test} from 'node:test';
import {migrate} from '../src/migrate';
import {seedPerfIssues} from '../src/seed-perf';
import {completeMigrationBackfills} from './backfill-fixture';

const edits=[
  ['title/description/priority',1,5000,"title=title||' · проверено',description=description||' Комментарий к накладной.',priority_id=(SELECT id FROM issue_priorities ORDER BY position DESC LIMIT 1)"],
  ['labels',5001,10000,"labels=labels || ARRAY['смена-' || (number%40)]"],
  ['assignee',10001,15000,"assignee_id=(SELECT id FROM users WHERE email='second-warehouse@example.test')"],
  ['status and estimate',15001,20000,"status_id=(SELECT id FROM issue_statuses WHERE project_id=issues.project_id AND category=CASE WHEN number%3=0 THEN 'in_progress' ELSE 'done' END ORDER BY position LIMIT 1),story_points=1+(number%21),updated_at=clock_timestamp()"],
] as const;

test('HOT and WAL for 20,000 mixed edits on 200,000 issues, including the core updated_at write',async t=>{
  const source=new URL(process.env.DATABASE_URL!);
  assert.match(source.pathname,/_test$/);
  const admin=new Pool({connectionString:source.href});
  const suffix=randomUUID().replaceAll('-','');
  const template='review_wal_template_'+suffix;
  const nameFor=(kind:string)=>'review_wal_'+kind+'_'+suffix;
  const url=(name:string)=>new URL('/'+name,source);
  const connect=(name:string)=>new Pool({connectionString:url(name).href,
    options:'-c transaction_timeout=0 -c statement_timeout=0'});
  const kinds=['batch','single'] as const;
  // The previous release, measured with the same fixture and PostgreSQL 17 settings.
  const baseline={batch:{wal:322111969,hot:918},single:{wal:207837012,hot:15555}};
  // Migration 3423 adds participant invalidation WAL. Budget its heap and two
  // indexes separately from the preexisting write budget: 483 B for a batch
  // and 1,557,920 B for 5,000 single reassignments on PostgreSQL 17.
  const journalBudget={batch:512,single:1_600_000};
  const totals=new Map<typeof kinds[number],{wal:number;hot:number;journalWal:number}>();
  t.after(async()=>{
    for (const name of [...kinds.map(nameFor),template]) await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE '+template);
  const seed=connect(template);
  try {
    await migrate(seed);
    await completeMigrationBackfills(url(template),1000);
    await seed.query('CREATE EXTENSION pg_walinspect');
    await seed.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
    await seedPerfIssues(seed,'WRITE',200_000,{analyze:false,fixtureClock:'2026-10-12T19:44:00Z'});
    await seed.query("INSERT INTO users(email,name) VALUES ('second-warehouse@example.test','Наталья Савельева')");
    await seed.query('VACUUM (FREEZE, ANALYZE) issues');
    const {rows:[dataset]}=await seed.query(`SELECT count(*)::int AS issues,
      count(*) FILTER(WHERE archived_at IS NULL AND deleted_at IS NULL)::int AS live,
      count(parent_id)::int AS children,
      to_regclass('issues_query_updated_order')::text AS index FROM issues`);
    assert.deepEqual([dataset.issues,dataset.live],[200_000,200_000]);
    t.diagnostic('dataset '+JSON.stringify(dataset));
  } finally {await seed.end();}

  for (const kind of kinds) {
    await admin.query('CREATE DATABASE '+nameFor(kind)+' TEMPLATE '+template);
    const pool=connect(nameFor(kind));
    const client=await pool.connect();
    try {
      const values=await measure(client,kind==='single');
      const total=values.reduce((sum,value)=>({wal:sum.wal+value.wal,updated:sum.updated+value.updated,
        hot:sum.hot+value.hot}),{wal:0,updated:0,hot:0});
      const journalWal=values.reduce((sum,{heapWal,indexWal})=>sum+(heapWal.ai_insight_visibility_changes??0)+
        (indexWal.ai_insight_visibility_changes_pkey??0)+(indexWal.ai_insight_changes_unmarked??0),0);
      assert.equal(total.updated,40000,kind);
      const {rows:[journal]}=await client.query<{edits:number}>(`SELECT count(*)::int AS edits
        FROM ai_insight_visibility_changes WHERE kind='participants'`);
      assert.equal(journal!.edits,kind==='batch'?1:5000,kind+' participant invalidations');
      totals.set(kind,{...total,journalWal});
      t.diagnostic(kind+' TOTAL '+JSON.stringify({...total,journalWal,walWithoutJournal:total.wal-journalWal,
        journalRows:journal!.edits,hotPercent:100*total.hot/total.updated}));
      for (const [i,value] of values.entries()) t.diagnostic(kind+' '+edits[i]![0]+' '+JSON.stringify(value));
    } finally {client.release(true);await pool.end();}
    await admin.query('DROP DATABASE '+nameFor(kind)+' WITH (FORCE)');
  }
  for (const kind of kinds) {
    const actual=totals.get(kind)!;
    assert.ok(actual.hot>=baseline[kind].hot*0.99,kind+' lost HOT updates: '+actual.hot);
    assert.ok(actual.journalWal>0 && actual.journalWal<=journalBudget[kind],kind+' participant journal WAL: '+actual.journalWal);
    assert.ok(actual.wal-actual.journalWal<=baseline[kind].wal*1.05,
      kind+' exceeded the 5% WAL budget outside the participant journal: '+(actual.wal-actual.journalWal));
  }
});

async function relationWrites(client:PoolClient,start:string,end:string) {
  const {rows}=await client.query<{name:string;is_index:boolean;bytes:string}>(`SELECT name,is_index,sum(bytes)::bigint AS bytes FROM (
    SELECT DISTINCT w.start_lsn,w.record_length AS bytes,c.relkind='i' AS is_index,
      coalesce(parent.relname||'_toast',c.relname) AS name
    FROM pg_get_wal_block_info($1,$2,false) w
    JOIN pg_class c ON c.relkind IN ('r','i','t') AND pg_relation_filenode(c.oid)=w.relfilenode
    LEFT JOIN pg_index i ON i.indexrelid=c.oid
    LEFT JOIN pg_class parent ON parent.reltoastrelid=coalesce(i.indrelid,c.oid)
    WHERE w.xid IN (SELECT xid FROM edit_xids)
      AND w.reldatabase=(SELECT oid FROM pg_database WHERE datname=current_database())
  ) records GROUP BY name,is_index ORDER BY name`,[start,end]);
  const entries=(isIndex:boolean):Record<string,number>=>Object.fromEntries(rows.filter(row=>row.is_index===isIndex)
    .map(({name,bytes})=>[name,Number(bytes)]));
  return {indexWal:entries(true),heapWal:entries(false)};
}

async function measure(client:PoolClient,single:boolean) {
  await client.query('SET synchronous_commit=on');
  await client.query('CREATE TEMP TABLE edit_xids (xid xid)');
  const stats=async()=>{
    await client.query('SELECT pg_stat_force_next_flush()');
    await client.query('SELECT pg_stat_clear_snapshot()');
    return (await client.query<{updated:number;hot:number}>("SELECT n_tup_upd::int AS updated,n_tup_hot_upd::int AS hot FROM pg_stat_user_tables WHERE relname='issues'")).rows[0]!;
  };
  const out=[];
  for (const [label,from,to,change] of edits) {
    await client.query('TRUNCATE edit_xids');
    const predicate=single?'target':'BETWEEN '+from+' AND '+to;
    const where='WHERE project_id=project AND number '+(single?'= ':'')+predicate;
    const steps=`UPDATE issues SET ${change} ${where};
      GET DIAGNOSTICS changed = ROW_COUNT;
      IF changed <> ${single?1:to-from+1} THEN RAISE EXCEPTION 'Missing edits: %',changed; END IF;
      UPDATE issues SET updated_at=clock_timestamp() ${where};
      INSERT INTO edit_xids SELECT pg_current_xact_id()::text::xid;
      COMMIT;`;
    await client.query(`
      CREATE OR REPLACE PROCEDURE pg_temp.edit_issues() LANGUAGE plpgsql AS $edit$
      DECLARE target integer; changed integer; project uuid := (SELECT id FROM projects WHERE key='WRITE');
      BEGIN
        ${single?`FOR target IN ${from}..${to} LOOP ${steps} END LOOP;`:steps}
      END
      $edit$`);
    const before=await stats();
    const {rows:[start]}=await client.query('SELECT pg_current_wal_insert_lsn() AS lsn');
    await client.query('CALL pg_temp.edit_issues()');
    const {rows:[end]}=await client.query('SELECT pg_current_wal_insert_lsn() AS lsn');
    const after=await stats();
    const {rows:records}=await client.query<{kind:string;bytes:string}>(`SELECT resource_manager||'/'||record_type AS kind,sum(record_length)::bigint AS bytes
      FROM pg_get_wal_records_info($1,$2) WHERE xid IN (SELECT xid FROM edit_xids) GROUP BY 1 ORDER BY 1`,[start!.lsn,end!.lsn]);
    const updated=after.updated-before.updated, hot=after.hot-before.hot;
    assert.equal(updated,2*(to-from+1),label);
    const wal=records.reduce((sum,row)=>sum+Number(row.bytes),0);
    assert.ok(wal>0);
    out.push({wal,updated,hot,breakdown:Object.fromEntries(records.map(row=>[row.kind,row.bytes])),
      ...await relationWrites(client,start!.lsn,end!.lsn)});
  }
  return out;
}
