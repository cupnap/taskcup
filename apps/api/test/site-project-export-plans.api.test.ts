import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { test, type TestContext } from 'node:test';
import type { NextFunction, Request, Response } from 'express';
import type { Pool } from 'pg';
import { siteProjectStreamHeaderSchema } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { AccessService } from '../src/core';
import { projectAttachmentRangeSql } from '../src/modules/site-export/project-stream-attachment-range';
import { projectIssuePage } from '../src/modules/site-export/project-stream-page';
import { seedPerfIssues } from '../src/seed-perf';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze } from './perf-stats';
import { archiveLines, projectSeedPool, transferPath } from './site-project-transfer-fixture';

type Plan = {
  'Node Type':string;
  'Relation Name'?:string;
  'Index Name'?:string;
  'Index Cond'?:string;
  'Subplan Name'?:string;
  'Actual Rows':number;
  'Actual Loops':number;
  'Rows Removed by Filter'?:number;
  'Shared Hit Blocks'?:number;
  'Shared Read Blocks'?:number;
  Plans?:Plan[];
};
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const modes = ['stale','fresh'] as const;
const issueTables = ['issues','issue_types','users'];
const uploadTable = 'site_export_project_upload_records';
const issueCount = 200000;
const pageSize = 500;
const attachmentChunk = 48*1024;
const exportRequest = new AsyncLocalStorage<boolean>();

async function observeExportRequests() {
  const app = await createApp();
  app.use((req:Request,_res:Response,next:NextFunction)=>{
    if (req.path.endsWith('/site-export/archive')) exportRequest.run(true,next);
    else next();
  });
  return app;
}

function planNodes(plan:Plan):Plan[] {
  return [plan,...(plan.Plans ?? []).flatMap(planNodes)];
}

function buffers(plan:Plan) {
  return (plan['Shared Hit Blocks'] ?? 0)+(plan['Shared Read Blocks'] ?? 0);
}

async function explain(pool:Pool,sql:string,values:unknown[]) {
  const {rows:[result]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(
    'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+sql,values);
  assert.ok(result);
  return result['QUERY PLAN'][0].Plan;
}

async function captureExportPage(t:TestContext,f:Fixture,projectId:string) {
  const {pool} = f.db;
  const query = pool.query.bind(pool);
  const queries:unknown[][] = [];
  const observation = t.mock.method(pool,'query',(...args:unknown[])=>{
    if (exportRequest.getStore()) queries.push(args);
    return Reflect.apply(query,pool,args);
  });
  try {
    const result = await f.request(f.admin,transferPath(projectId)+'/archive?mode=project');
    assert.equal(result.status,200,result.ok ? undefined : await result.text());
    assert.ok(result.body);
    for await (const _record of archiveLines(result.body)) {
      const pages = queries.flatMap(([sql,values],index)=>typeof sql==='string' && sql.includes(' AS exportable')
        ? [{sql,values,index}] : []);
      if (pages.length<2) continue;
      const first = pages[0]!, next = pages[1]!;
      assert.ok(next.index-first.index<=40,`Export used ${next.index-first.index} database calls on one page`);
      assert.ok(Array.isArray(first.values));
      return {sql:first.sql,values:first.values,queries:next.index-first.index};
    }
    return assert.fail('Expected the archive to issue two candidate-page queries');
  } finally {
    observation.mock.restore();
  }
}

test('streamed export page bounds indexed reads to 500 candidates on 200k issues before and after ANALYZE',
{timeout:240000},async t=>{
  const f = await issueFixture(t,observeExportRequests);
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool,issueTables);
  await pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const seeder = projectSeedPool();
  const {id} = await seedPerfIssues(seeder,'PERF',issueCount,{analyze:false}).finally(()=>seeder.end());
  await pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[id,f.admin.id]);
  const {rows:[epicType]} = await pool.query<{id:string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND hierarchy_level=1 ORDER BY position LIMIT 1',[id]);
  assert.ok(epicType);
  const parent = await response<{id:string}>(await f.request(f.admin,'/projects/'+id+'/issues','POST',{
    title:'Отгрузка первой партии',typeId:epicType.id,
  }),201);
  await pool.query(`UPDATE issues i SET parent_id=$2 FROM issue_types t
    WHERE i.project_id=$1 AND i.number<=150 AND i.type_id=t.id AND t.hierarchy_level=0`,[id,parent.id]);

  const access = f.app.get(AccessService);
  const visible = access.visibleIssues({id:f.admin.id,sysadmin:true,sessionId:'',readProjectId:id});
  const numbers = Array.from({length:pageSize},(_,index)=>37+index*399);
  const closure = projectIssuePage(visible,id,{numbers});
  for (const mode of modes) {
    await analyzePerfTables(pool,mode,issueTables);
    const page = await captureExportPage(t,f,id);
    const plan = await explain(pool,page.sql,page.values);
    const nodes = planNodes(plan);
    const issueReads = nodes.filter(node=>node['Relation Name']==='issues');
    const candidateLimit = nodes.find(node=>node['Node Type']==='Limit' && node['Subplan Name']==='CTE candidates');
    assert.ok(candidateLimit,mode+': missing candidate limit');
    assert.equal(candidateLimit['Actual Rows'],pageSize);
    const candidates = planNodes(candidateLimit);
    assert.ok(candidates.every(node=>!node['Node Type'].includes('Sort')),mode+': candidate selection sorts before LIMIT');
    const keysetRead = candidates.find(node=>node['Relation Name']==='issues');
    assert.match(keysetRead?.['Index Name'] ?? '',/^issues_project_(page|id_number_key)$/,mode+': candidate scan must start with the project');
    assert.match(keysetRead?.['Index Cond'] ?? '',/project_id.*number.*number/);
    assert.ok(issueReads.every(node=>node['Index Name']),mode+': archive page reads issues without an index');
    const total = issueReads.reduce((count,node)=>count+
      (node['Actual Rows']+(node['Rows Removed by Filter'] ?? 0))*node['Actual Loops'],0);
    assert.ok(total<=2*pageSize+1,mode+': archive page examines '+total+' issue rows');
    assert.ok(buffers(plan)<=24000,mode+': archive page touches '+buffers(plan)+' shared blocks');
    t.diagnostic(mode+': '+JSON.stringify({queries:page.queries,issueRows:total,sharedBlocks:buffers(plan),
      indexes:issueReads.map(node=>node['Index Name'])}));

    const late = await explain(pool,closure.sql,closure.values);
    const lateNodes = planNodes(late);
    const lateLimit = lateNodes.find(node=>node['Node Type']==='Limit' && node['Subplan Name']==='CTE candidates');
    assert.ok(lateLimit,mode+': closure is missing its candidate limit');
    assert.equal(lateLimit['Actual Rows'],pageSize);
    const lateCandidates = planNodes(lateLimit);
    const lateKeyset = lateCandidates.find(node=>node['Relation Name']==='issues');
    assert.equal(lateKeyset?.['Index Name'],'issues_project_id_number_key');
    assert.match(lateKeyset?.['Index Cond'] ?? '',/project_id.*number.*wanted\.number/);
    assert.equal(lateKeyset?.['Actual Loops'],pageSize);
    assert.ok(lateCandidates.every(node=>!node['Node Type'].includes('Sort')),mode+': closure sorts before LIMIT');
    const lateReads = lateNodes.filter(node=>node['Relation Name']==='issues');
    assert.ok(lateReads.every(node=>node['Index Name']),mode+': closure reads issues without an index');
    const lateTotal = lateReads.reduce((count,node)=>count+
      (node['Actual Rows']+(node['Rows Removed by Filter'] ?? 0))*node['Actual Loops'],0);
    assert.ok(lateTotal<=2*pageSize+1,mode+': closure examines '+lateTotal+' issue rows');
    assert.ok(buffers(late)<=24000,mode+': closure touches '+buffers(late)+' shared blocks');
    t.diagnostic(mode+' closure: '+JSON.stringify({issueRows:lateTotal,sharedBlocks:buffers(late),
      indexes:lateReads.map(node=>node['Index Name'])}));

  }
});

test('attachment range reads constrain upload, file and offsets before and after ANALYZE',{timeout:180000},async t=>{
  const f = await issueFixture(t);
  const {pool} = f.db;
  await disablePerfAutoAnalyze(pool,[uploadTable]);
  const target = await f.project('ENCLOSURE');
  const source = await f.request(f.admin,transferPath(f.main.id)+'/archive?mode=configuration&stream=true');
  assert.equal(source.status,200);
  const header = siteProjectStreamHeaderSchema.parse(JSON.parse((await source.text()).split('\n')[0]!));
  const path = transferPath(target.id);
  const {revision} = await response<{revision:string}>(await f.request(f.admin,path+'/configuration-state'),200);
  const {id:upload} = await response<{id:string}>(await f.request(f.admin,path+'/uploads','POST',{revision,header}),201);
  await pool.query(`
    WITH files AS (SELECT n,gen_random_uuid() AS id FROM generate_series(1,40) n)
    INSERT INTO site_export_project_upload_records(upload_id,position,record)
    SELECT $1,(n-1)*54+chunk,jsonb_build_object('kind','attachmentChunk','data',jsonb_build_object(
      'id',id,'offset',chunk*$2::int,'bytes',encode(convert_to(repeat(md5(n||':'||chunk),$2::int/32),'UTF8'),'base64')))
    FROM files CROSS JOIN generate_series(0,53) chunk`,[upload,attachmentChunk]);
  const {rows:[file]} = await pool.query<{id:string}>(
    "SELECT record->'data'->>'id' AS id FROM site_export_project_upload_records WHERE upload_id=$1 AND position=2106",[upload]);
  assert.ok(file);

  for (const mode of modes) {
    await analyzePerfTables(pool,mode,[uploadTable]);
    const plan = await explain(pool,projectAttachmentRangeSql,[upload,file.id,attachmentChunk,7*attachmentChunk,6,attachmentChunk,2560*1024]);
    const reads = planNodes(plan).filter(node=>node['Relation Name']===uploadTable);
    assert.equal(reads.length,1);
    const read = reads[0]!;
    assert.equal(read['Index Name'],'site_export_project_upload_attachment_chunks');
    const condition = read['Index Cond'] ?? '';
    assert.match(condition,/upload_id\s*=/);
    assert.match(condition,/'id'::text\).*?=/);
    assert.match(condition,/'offset'::text.*?>=/);
    assert.match(condition,/'offset'::text.*?<\s/);
    assert.equal(read['Actual Rows']*read['Actual Loops'],6);
    assert.equal(plan['Actual Rows'],1,'Six present chunks must produce one range result');
    assert.ok(buffers(plan)<=32,mode+': attachment range touches '+buffers(plan)+' shared blocks');
    t.diagnostic(mode+': '+JSON.stringify({index:read['Index Name'],chunks:read['Actual Rows'],sharedBlocks:buffers(plan)}));
  }
});
