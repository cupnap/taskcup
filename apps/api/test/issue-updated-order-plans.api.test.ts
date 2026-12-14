import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Client} from 'pg';
import {sessionCookie,tokenHash} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {requestSqlCapture} from './graph-sql-counter';
import {createTestServer} from './harness';
import {perfIssues,perfProject,seedPool} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';
import {nodes,sharedBlocks,type PlanNode} from './query-plan-inspection';
import {actualRows,issueHeapBlocks,updatedPageReadBudget,updatedPageReadProblem,updatedPageShapeProblems} from './updated-page-plan-budget';

const key='UPDEAST';
const west='UPDWEST';
const count=200_000;
const eastCount=125_000;
const limit=50;
const countReadBudget=6_000;
const scopes=[`project = ${key}`,`project in (${key},${west})`,''];
const tables=['issues','query_document_issue_rows','projects'];
const dataset=perfIssues(key,eastCount);
const twoProjects={...dataset,name:'updatedtwoprojects',sources:[...dataset.sources,__filename],async build(pool:Parameters<typeof dataset.build>[0]) {
  await disablePerfAutoAnalyze(pool,tables);
  await seedPerfIssues(pool,key,eastCount,{analyze:false});
  await seedPerfIssues(pool,west,count-eastCount,{analyze:false});
}};

type Explained={sql:string;plan:Promise<PlanNode>};

const issueRows=/\b(?:issues|query_document_issue_rows|query_search_snapshots)\b/;

function statement(args:unknown[]) {
  if (args.some(arg=>typeof arg==='function')) return;
  const [first,second]=args as [unknown,unknown];
  const sql=typeof first==='string' ? first : (first as {text?:unknown})?.text;
  if (typeof sql!=='string') return;
  const reads=sql.includes('INSERT INTO query_search_snapshots') ||
    /^\s*(?:SELECT|WITH)\b/i.test(sql) && issueRows.test(sql) &&
      !/\b(?:INSERT|UPDATE|DELETE)\b|\bFOR\s+(?:UPDATE|SHARE|NO\s+KEY)\b|api_limit_admit/i.test(sql);
  if (!reads) return;
  return {sql,values:Array.isArray(second) ? second : (first as {values?:unknown[]})?.values};
}

for (const mode of perfStatsModes()) test(`updated pages and exact totals use read-only plans across ${count} issues and 8000 edits, ${mode} statistics`,async t=>{
  const timeout=process.env.QUERY_TIMEOUT_MS;
  process.env.QUERY_TIMEOUT_MS='5000';
  t.after(()=>{
    if (timeout===undefined) delete process.env.QUERY_TIMEOUT_MS;
    else process.env.QUERY_TIMEOUT_MS=timeout;
  });
  let explained:Explained[]|undefined;
  const capture=requestSqlCapture(()=>true,(client,args)=>{
    const read=explained && statement(args);
    if (!read) return;
    const plan=capture.original(client as Client,'EXPLAIN (ANALYZE, BUFFERS, WAL, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+read.sql,read.values)
      .then(({rows})=>(rows[0] as {'QUERY PLAN':[{Plan:PlanNode}]})['QUERY PLAN'][0].Plan);
    plan.catch(()=>undefined);
    explained!.push({sql:read.sql,plan});
  });
  t.after(capture.restore);
  const f=await createTestServer(capture.makeApp,twoProjects);
  t.after(f.close);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  const project=await perfProject(f.db.pool,key);
  const writer=seedPool(f.db.pool.options.connectionString);
  try {
    const change=await writer.query(`UPDATE issues SET due_date=coalesce(due_date,current_date)+7,updated_at=clock_timestamp()
      WHERE (project_id=$1 AND number % 17=0) OR (project_id<>$1 AND number % 107=0)`,[project.id]);
    assert.ok(change.rowCount!>=8_000);
  } finally {await writer.end();}
  // Set hint bits on the cloned heap first. Statistics stay as the bulk load left them.
  await f.db.pool.query('SELECT count(*) FROM issues');
  await f.db.pool.query('SELECT count(*) FROM query_document_issue_rows');
  await analyzePerfTables(f.db.pool,mode,tables);
  const heapBlocks=await issueHeapBlocks(f.db.pool);
  t.diagnostic(mode+' fixture issue heap blocks: '+heapBlocks);
  const session=randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
    [project.ownerId,tokenHash(session)]);
  const token='trk_'+randomBytes(32).toString('base64url');
  await f.db.pool.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
    VALUES($1,$2,'Сверка изменённых задач',ARRAY['read'],now()+interval '1 day')`,[project.ownerId,tokenHash(token)]);
  const browser={cookie:sessionCookie+'='+session,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
  const bearer={authorization:'Bearer '+token};
  type Read={keys:string[];cursor?:string|null};
  const routes:Record<string,(q:string,cursor?:string)=>Promise<Read>>={
    native:async (q,cursor)=>{
      const url=new URL('/api/query/search',f.base);
      url.search=new URLSearchParams({q,limit:String(limit),...(cursor && {cursor})}).toString();
      const body=await json<{items:{key:string}[];nextCursor:string|null;count:number}>(await fetch(url,{headers:browser}));
      assert.equal(body.count,q.startsWith('project = ') ? 125_000 : count);
      return {keys:body.items.map(item=>item.key),cursor:body.nextCursor};
    },
    jira3:async (q,cursor)=>{
      const url=new URL('/rest/api/3/search/jql',f.base);
      url.search=new URLSearchParams({jql:q,maxResults:String(limit),fields:'summary',...(cursor && {nextPageToken:cursor})}).toString();
      const body=await json<{issues:{key:string}[];nextPageToken?:string}>(await fetch(url,{headers:bearer}));
      return {keys:body.issues.map(issue=>issue.key),cursor:body.nextPageToken};
    },
    jira2:async (q,cursor)=>{
      const url=new URL('/rest/api/2/search',f.base);
      url.search=new URLSearchParams({jql:q,maxResults:String(limit),fields:'summary',...(cursor && {nextPageToken:cursor})}).toString();
      const body=await json<{issues:{key:string}[];nextPageToken?:string;total:number}>(await fetch(url,{headers:bearer}));
      assert.equal(body.total,q.startsWith('project = ') ? 125_000 : count);
      return {keys:body.issues.map(issue=>issue.key),cursor:body.nextPageToken};
    },
    graphql:async (q,cursor)=>{
      const query=`query($q:String!,$after:String){ issues(q:$q,first:${limit},after:$after) { nodes { key } pageInfo { endCursor } } }`;
      const body=await json<{data:{issues:{nodes:{key:string}[];pageInfo:{endCursor:string|null}}}}>(await fetch(new URL('/api/graphql',f.base),{
        method:'POST',headers:browser,body:JSON.stringify({query,variables:{q,after:cursor ?? null}}),
      }));
      return {keys:body.data.issues.nodes.map(node=>node.key),cursor:body.data.issues.pageInfo.endCursor};
    },
  };
  const problems:string[]=[];
  for (const [route,read] of Object.entries(routes)) for (const scope of scopes) {
    const direction=route==='jira3' ? 'ASC' : 'DESC';
    const q=`${scope} ORDER BY updated ${direction}`.trim();
    let cursor:string|undefined;
    const seen=new Set<string>();
    for (const page of [1,2]) {
      const label=`${mode} ${route} ${q} page ${page}`;
      explained=[];
      const start=capture.count();
      const result=await read(q,cursor);
      assert.ok(capture.count()-start<=20,label+' made too many SQL calls');
      const plans=explained;
      explained=undefined;
      assert.equal(result.keys.length,limit,label);
      for (const issue of result.keys) assert.ok(!seen.has(issue),label+' repeats '+issue);
      for (const issue of result.keys) seen.add(issue);
      assert.ok(plans.length,label+' captured no issue reads');
      const observed:PlanNode[]=[];
      for (const entry of plans) {
        const plan=await entry.plan;
        observed.push(plan);
        const reads=sharedBlocks(plan);
        if (plan['WAL Records']) problems.push(label+': search generates WAL');
        const sorts=[...nodes(plan)].filter(node=>node['Node Type']==='Sort')
          .map(node=>(node.Plans??[]).reduce((sum,child)=>sum+actualRows(child),0));
        t.diagnostic(label+' '+(entry.sql.includes('INSERT INTO query_search_snapshots') ? 'snapshot creation' : 'read')+
          ': '+reads+' buffers, '+(plan['WAL Records']??0)+' WAL records'+(sorts.length ? ', sort inputs '+sorts.join(', ') : ''));
      }
      // The unindexed timestamp requires reading matching heap rows even when
      // the total can be counted from the compact index. Both share this pass.
      problems.push(...updatedPageShapeProblems(label,observed,limit));
      const budget=updatedPageReadBudget(heapBlocks,scope===scopes[0] ? eastCount/count : 1);
      const budgetProblem=updatedPageReadProblem(label,observed,budget);
      if (budgetProblem) {
        problems.push(budgetProblem);
        t.diagnostic(label+' relation reads: '+JSON.stringify(observed.flatMap(plan=>[...nodes(plan)]
          .filter(node=>node['Actual Loops'] && (node['Relation Name'] || node['Index Name']))
          .map(node=>[node['Node Type'],node['Relation Name']??node['Index Name'],sharedBlocks(node)]))));
      }
      if (route==='native' && !scope && page===1) {
        const {rows:[duplicate]}=await f.db.pool.query<{'QUERY PLAN':[{Plan:PlanNode}]}>(`
          EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF, FORMAT JSON)
          SELECT count(updated_at) FROM issues`);
        const rejected=updatedPageReadProblem(label+' with a second heap pass',[...observed,duplicate!['QUERY PLAN'][0].Plan],budget);
        assert.ok(rejected,'The page budget accepted an extra pass over the issue heap');
        t.diagnostic(rejected);
      }
      assert.ok(result.cursor,label+' has no next page');
      cursor=result.cursor;
    }
  }
  for (const scope of scopes) {
    const q=`${scope} ORDER BY updated DESC`.trim();
    const label=`${mode} count ${q}`;
    explained=[];
    const start=capture.count();
    const total=await json<{count:number}>(await fetch(f.base+'/query/count?'+new URLSearchParams({q}),{headers:browser}));
    const plans=explained;
    explained=undefined;
    assert.equal(total.count,scope.startsWith('project = ') ? 125_000 : count);
    assert.ok(capture.count()-start<=20,label+' made too many SQL calls');
    const observed=await Promise.all(plans.map(({plan})=>plan));
    // The plugin registry includes a visibility branch even without installed functions.
    // Check execution so an unused branch cannot count as a second issue read.
    const issueReads=observed.filter(plan=>[...nodes(plan)].some(node=>node['Actual Loops'] &&
      issueRows.test(node['Relation Name']??'')));
    assert.equal(issueReads.length,1,label);
    problems.push(...updatedPageShapeProblems(label,observed,limit));
    if (observed.some(plan=>plan['WAL Records'])) problems.push(label+': search generates WAL');
    if (observed.some(plan=>[...nodes(plan)].some(node=>node['Relation Name']==='issues' && node['Actual Loops'])))
      problems.push(label+': exact count reads the issue heap');
    const buffers=observed.reduce((sum,plan)=>sum+sharedBlocks(plan),0);
    if (buffers>countReadBudget) problems.push(`${label}: reads ${buffers} buffers (budget ${countReadBudget})`);
    t.diagnostic(label+': '+buffers+' buffers');
  }
  assert.deepEqual(problems,[]);
});

async function json<T>(result:Response):Promise<T> {
  const text=await result.text();
  assert.equal(result.status,200,text.slice(0,500));
  return JSON.parse(text) as T;
}

test('one parent reference index serves issue lookups with stale and fresh statistics',async t=>{
  const f=await createTestServer(undefined,twoProjects);
  t.after(f.close);
  const pool=f.db.pool;
  const project=await perfProject(pool,key);
  const {rows:[parent]}=await pool.query<{id:string}>(`
    SELECT id FROM issues WHERE project_id=$1 AND number=100`,[project.id]);
  // Use different parents and include archived and deleted children. The
  // all-state probe used by trash retention cannot use a live-only index.
  const writer=seedPool(pool.options.connectionString);
  try {
    await writer.query(`
      UPDATE issues child SET parent_id=parent.id,
        deleted_at=CASE WHEN child.number%7=0 THEN statement_timestamp() END,
        archived_at=CASE WHEN child.number%7=1 THEN statement_timestamp() END
      FROM issues parent WHERE child.project_id=$1 AND parent.project_id=$1
        AND child.number BETWEEN 10000 AND 11599 AND parent.number=100+child.number%80`,[project.id]);
  } finally {await writer.end();}
  const consumers=[
    ['trash retention','UPDATE issues SET parent_id=NULL WHERE parent_id=ANY($1::uuid[]) AND NOT (id=ANY($1::uuid[]))',[[parent!.id]]],
    ['parent detachment','SELECT id FROM issues WHERE parent_id=$1 AND deleted_at IS NULL ORDER BY id LIMIT 500 FOR NO KEY UPDATE',[parent!.id]],
    ['detachment count','SELECT count(*) FROM issues WHERE parent_id=$1 AND deleted_at IS NULL',[parent!.id]],
    ['child lists','SELECT id FROM issues WHERE parent_id=$1 AND project_id=$2 AND deleted_at IS NULL AND archived_at IS NULL',[parent!.id,project.id]],
    ['foreign key','SELECT 1 FROM ONLY issues WHERE parent_id=$1 AND project_id=$2 FOR KEY SHARE',[parent!.id,project.id]],
  ] as const;
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(pool,mode,['issues']);
    for (const [label,sql,values] of consumers) {
      const {rows:[row]}=await pool.query<{'QUERY PLAN':[{Plan:PlanNode}]}>('EXPLAIN (FORMAT JSON) '+sql,[...values]);
      const scans=[...nodes(row!['QUERY PLAN'][0].Plan)];
      assert.ok(!scans.some(node=>node['Node Type']==='Seq Scan' && node['Relation Name']==='issues'),mode+' '+label);
      const lookup=scans.find(node=>node['Index Cond']?.includes('parent_id'));
      assert.ok(lookup?.['Index Name'],mode+' '+label+' should seek by parent');
      if (label==='trash retention') assert.equal(lookup['Index Name'],'issue_ops_parent_references',mode+' '+label);
      t.diagnostic(mode+' '+label+' uses '+lookup['Index Name']);
    }
  }
  const {rows:[indexes]}=await pool.query(`SELECT
    to_regclass('issue_ops_parent_references') IS NOT NULL AS retained,
    to_regclass('issue_ops_parent_all') IS NOT NULL AS duplicate`);
  assert.deepEqual(indexes,{retained:true,duplicate:false});
});
