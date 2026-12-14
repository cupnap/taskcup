// @dataset-cache
import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdir,mkdtemp,rm,symlink} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {basename,dirname,join} from 'node:path';
import {test} from 'node:test';
import type {Pool} from 'pg';
import {sessionCookie,tokenHash} from '../src/core';
import {settleBackfills} from '../src/core/backfills';
import {migrationFiles} from '../src/core/migration-files';
import {migrate} from '../src/migrate';
import {seedPerfIssues} from '../src/seed-perf';
import {createTestServer} from './harness';
import {estimateIssueWrites,flushIssueStats,issueWalForTransactions,issueWriteCounters,issueWriteDelta,issueWriteSample,type IssueWriteMetrics} from './issue-write-metrics';
import {applyPreview} from './updated-order-migration-fixtures';
import {perfProject,perfSources,seedPool} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const key='WRITEORDER';
const count=200_000;
const sampleSize=4_000;
const patchSize=100;
// Full-schema control at fillfactor 100, before any edits.
const controlHeapPages=34_479;
const heapGrowthAllowance=1.02;
const vacuumIssueTables='VACUUM issues,query_document_issue_rows';
const tables=['issues','query_document_issue_rows','query_documents','projects','project_members'];
const updatedOrder=new Set(['3804','3806','3807','3808','3809','3810','3811','3812']);
// At fillfactor 100 the vacuumed control gave 61% HOT on the first pass and
// 74.67% across three passes. Keep about five percentage points of headroom.
const patchBaseline={firstHot:56,hot:70,wal:9700};
// The 20,000 SQL edits usually repeat exactly, but one of twelve measurements
// lost 1.2 points and gained 3.3% of WAL for a cause not isolated. The control
// itself varied between 79% and 81% HOT over 300 PATCH requests. An index on the
// timestamp would lower HOT to zero.
const allowance={sql:{hot:3,wal:1.05},patch:{hot:5,wal:1.15}};

// Preserve migrations from all other packages, including the ones numbered
// after the updated-order work. The original issue-index install was a preview.
async function controlMigrations(root:string) {
  for (const {file,path} of await migrationFiles()) {
    if (updatedOrder.has(file.slice(0,4))) continue;
    const group=join(root,basename(dirname(path)));
    await mkdir(group,{recursive:true});
    await symlink(path,join(group,file));
  }
}

async function seed(pool:Pool) {
  const writer=seedPool(pool.options.connectionString);
  try {
    await disablePerfAutoAnalyze(writer,tables);
    await seedPerfIssues(writer,key,count,{analyze:false,fixtureClock:'2026-10-12T10:00:00Z'});
  } finally {await writer.end();}
}

const freshIssues={name:'issueupdatedorderwrites',sources:[__filename,...perfSources],build:seed};

const heapPages=async (pool:Pick<Pool,'query'>)=>(await pool.query<{pages:number}>(
  "SELECT (pg_relation_size('issues')/current_setting('block_size')::int)::int AS pages")).rows[0]!.pages;

type StatsMode=ReturnType<typeof perfStatsModes>[number];

async function vacuumIssues(pool:Pool) {
  const writer=seedPool(pool.options.connectionString);
  try {await writer.query(vacuumIssueTables);}
  finally {await writer.end();}
}

async function patchSample(base:string,numbers:readonly number[],headers:Record<string,string>,storyPoints:number) {
  for (const number of numbers) {
    const result=await fetch(base+'/issues/'+key+'-'+number,{method:'PATCH',headers,
      body:JSON.stringify({extensions:{storyPoints}})});
    const body=await result.text();
    assert.equal(result.status,200,body);
    const issue=JSON.parse(body) as {extensions:{storyPoints:number}};
    assert.equal(issue.extensions.storyPoints,storyPoints);
  }
}

async function patchWrites(pool:Pool,base:string,ownerId:string,numbers:readonly number[],mode:StatsMode) {
  const secret=randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",[ownerId,tokenHash(secret)]);
  const headers={cookie:sessionCookie+'='+secret,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
  assert.equal(numbers.length,patchSize);
  // Give the same issues a prior edit and let vacuum reclaim their old tuple versions.
  await patchSample(base,numbers,headers,3);
  await flushIssueStats(pool);
  await vacuumIssues(pool);
  await analyzePerfTables(pool,mode,tables);
  const rounds:IssueWriteMetrics[]=[];
  for (const storyPoints of [13,8,5]) {
    const before=await issueWriteCounters(pool);
    await patchSample(base,numbers,headers,storyPoints);
    await flushIssueStats(pool);
    const cluster=await issueWriteDelta(pool,before,numbers.length);
    // Each tuple belongs to the single transaction that made the edit, including
    // projection writes, triggers, history and outbox attributable to that request.
    const {rows}=await pool.query<{xid:string}>(`
      SELECT i.xmin::text AS xid FROM issues i JOIN projects p ON p.id=i.project_id
      WHERE p.key=$1 AND i.number=ANY($2::int[])`,[key,numbers]);
    assert.equal(rows.length,numbers.length);
    rounds.push(await issueWalForTransactions(pool,before,cluster,rows.map(({xid})=>xid)));
  }
  const updates=rounds.reduce((sum,round)=>sum+round.updates,0);
  const median=[...rounds].sort((a,b)=>a.walPerRequest-b.walPerRequest)[1]!;
  return {...median,updates,first:rounds[0]!,newPageUpdates:rounds.reduce((sum,round)=>sum+round.newPageUpdates,0),
    hot:rounds.reduce((sum,round)=>sum+round.hot*round.updates,0)/updates};
}

type Installation='control'|'upgraded'|'new';

async function sqlWrites(connectionString:string|undefined,ids:readonly string[]) {
  const writer=seedPool(connectionString);
  try {
    await writer.query(vacuumIssueTables);
    const metrics=await estimateIssueWrites(writer,ids);
    return {metrics,pages:await heapPages(writer)};
  }
  finally {await writer.end();}
}

async function measure(installation:Installation,controlRoot:string,mode:StatsMode) {
  const server=installation==='new' ? await createTestServer(undefined,freshIssues) :
    await createTestServer(undefined,undefined,undefined,async pool=>{
      await settleBackfills(pool);
      await seed(pool);
      if (installation==='control') return;
      await applyPreview(pool,'3804_jira_compat_issue_updated_order_concurrent.sql','3806_jira_compat_compact_update_order.sql',
        '3808_jira_compat_compact_updated_order_concurrent.sql','3809_jira_compat_issue_update_moves.sql');
      await migrate(pool);
      await settleBackfills(pool);
    },{legacy:controlRoot,current:installation==='control' ? controlRoot : undefined});
  try {
    const pool=server.db.pool;
    await pool.query('CREATE EXTENSION IF NOT EXISTS pg_walinspect');
    const {rows:[layout]}=await pool.query<{fillfactor:number}>(`SELECT coalesce((SELECT option_value::int
      FROM pg_options_to_table(reloptions) WHERE option_name='fillfactor'),100) AS fillfactor
      FROM pg_class WHERE oid='issues'::regclass`);
    const initialPages=await heapPages(pool);
    const project=await perfProject(pool,key);
    const sample=await issueWriteSample(pool,project.id,[1,count],sampleSize+patchSize);
    const patch=await patchWrites(pool,server.base,project.ownerId,sample.slice(0,patchSize).map(({number})=>number),mode);
    const patchPages=await heapPages(pool);
    // Outbox and other workers can pin old row versions while the SQL workload
    // is trying to reuse their space. Finish the HTTP workload and stop them first.
    await server.stopApp();
    const {metrics:sql,pages}=await sqlWrites(pool.options.connectionString,sample.slice(patchSize).map(({id})=>id));
    return {fillfactor:layout!.fillfactor,initialPages,patchPages,pages,sql,patch};
  } finally {await server.close();}
}

const describe=(metrics:IssueWriteMetrics)=>`HOT ${metrics.hot.toFixed(2)}%, WAL ${metrics.walPerRequest.toFixed(0)} B per request`+
  ` (${metrics.updates} heap updates, ${metrics.newPageUpdates} moved to a different heap page, cluster LSN ${metrics.clusterWalPerRequest?.toFixed(0)} B)`;

for (const mode of perfStatsModes()) test(`issue edits keep HOT and WAL and the heap keeps its size on new and upgraded pages, ${mode} statistics`,async t=>{
  // PostgreSQL keeps the target heap block for inserts and updates in each
  // backend. Reuse a single backend for the sequential PATCH workload.
  const poolSize=process.env.DATABASE_POOL_SIZE;
  process.env.DATABASE_POOL_SIZE='1';
  t.after(()=>{
    if (poolSize===undefined) delete process.env.DATABASE_POOL_SIZE;
    else process.env.DATABASE_POOL_SIZE=poolSize;
  });
  const root=await mkdtemp(join(tmpdir(),'taskcup-updated-control-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  await controlMigrations(root);
  const control=await measure('control',root,mode);
  const failures:string[]=[];
  for (const installation of ['control','upgraded','new'] as const) {
    const result=installation==='control' ? control : await measure(installation,root,mode);
    t.diagnostic(`${installation}: fillfactor ${result.fillfactor}, SQL ${describe(result.sql)}, PATCH ${describe(result.patch)}, first PATCH ${describe(result.patch.first)}, heap ${result.initialPages}→${result.patchPages}→${result.pages} pages (seed, PATCH, SQL)`);
    for (const kind of ['sql','patch'] as const) {
      const metrics=result[kind], reference=control[kind];
      if (metrics.hot<reference.hot-allowance[kind].hot || metrics.walPerRequest>reference.walPerRequest*allowance[kind].wal)
        failures.push(`${installation} ${kind}: ${describe(metrics)} against control ${describe(reference)}`);
    }
    if (result.patch.hot<patchBaseline.hot || result.patch.walPerRequest>patchBaseline.wal)
      failures.push(`${installation} PATCH: ${describe(result.patch)} (requires ${patchBaseline.hot}% HOT, at most ${patchBaseline.wal} B)`);
    if (result.patch.first.hot<patchBaseline.firstHot || result.patch.updates!==patchSize*3)
      failures.push(`${installation} first PATCH: ${result.patch.first.hot.toFixed(2)}% HOT (requires ${patchBaseline.firstHot}%), ${result.patch.updates} heap updates across ${patchSize*3} requests`);
    if (result.fillfactor!==100) failures.push(`${installation} heap fillfactor: ${result.fillfactor}, requires 100`);
    if (result.initialPages>Math.min(controlHeapPages,control.initialPages)*heapGrowthAllowance ||
      result.patchPages>Math.min(controlHeapPages,control.patchPages)*heapGrowthAllowance || result.pages>control.pages*heapGrowthAllowance)
      failures.push(`${installation} heap: ${result.initialPages}→${result.patchPages}→${result.pages} pages, control ${control.initialPages}→${control.patchPages}→${control.pages} (reference ${controlHeapPages})`);
  }
  assert.deepEqual(failures,[]);
});
