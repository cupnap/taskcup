import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const warmups = 5;
const samples = 30;
const key = 'JIRAPERF';
const tables = ['issues','query_document_issue_rows','query_documents','projects','issue_statuses','project_members'];
const searches: {
  name:string;route:string;count?:number;q?:string;startAt?:number;maxResults?:number;fields?:string;
}[] = [
  {name:'legacy default search',route:'/2/search',count:issueCount},
  {name:'enhanced default search',route:'/3/search/jql'},
  {name:'legacy creation order',route:'/2/search',q:'project = '+key+' ORDER BY created DESC',count:issueCount},
  {name:'legacy update order',route:'/2/search',q:'project = '+key+' ORDER BY updated DESC',count:issueCount},
  {name:'legacy status and rank',route:'/2/search',q:"project = "+key+" AND status != 'Готово' ORDER BY rank",count:133_333},
  {name:'legacy full text',route:'/2/search',q:'text ~ "накладную"',count:150_000},
  {name:'legacy deep offset',route:'/2/search',q:'project = '+key+' ORDER BY created DESC',count:issueCount,startAt:1001},
  {name:'legacy wide offset',route:'/2/search',q:'project = '+key+' ORDER BY created DESC',count:issueCount,startAt:5000},
  {name:'legacy near-window offset by creation',route:'/2/search',q:'project = '+key+' ORDER BY created DESC',
    count:issueCount,startAt:9900,maxResults:100},
  {name:'legacy near-window offset by rank',route:'/2/search',q:'project = '+key+' ORDER BY rank',
    count:issueCount,startAt:9900,maxResults:100},
  {name:'legacy creation order without filters',route:'/2/search',q:'ORDER BY created DESC',count:issueCount},
  {name:'legacy update order without filters',route:'/2/search',q:'ORDER BY updated DESC',count:issueCount},
  {name:'legacy summary order without filters',route:'/2/search',q:'ORDER BY summary ASC',count:issueCount},
  {name:'enhanced wide projection',route:'/3/search/jql',q:'project = '+key+' ORDER BY updated DESC',maxResults:100,fields:'*all'},
];
const issues = perfIssues(key,issueCount);
const dataset = {
  ...issues,
  sources:[...issues.sources,__filename],
  async build(pool: Parameters<typeof issues.build>[0]) {
    await disablePerfAutoAnalyze(pool,tables);
    await issues.build(pool);
  },
};
async function p95(run:(index:number)=>Promise<void>) {
  const times = [];
  for (let index=0; index<warmups+samples; index++) {
    const start = performance.now();
    await run(index);
    if (index>=warmups) times.push(performance.now()-start);
  }
  return times.sort((a,b)=>a-b)[Math.ceil(times.length*0.95)-1]!;
}
for (const mode of perfStatsModes()) {
  test('Jira JQL search and issue cards on 200,000 issues, '+mode,async t=>{
    for (let repeat=1;repeat<=3;repeat++) {
      await t.test('run '+repeat,async run=>{
        const {db,base,close} = await createTestServer(undefined,dataset);
        try {
          await analyzePerfTables(db.pool,mode,tables);
          const project = await perfProject(db.pool,key);
          assert.equal(project.lastNumber,issueCount);
          const email = (await db.pool.query<{email:string}>('SELECT email FROM users WHERE id=$1',[project.ownerId])).rows[0]!.email;
          async function credential(name:string) {
            const token = 'trk_'+randomBytes(32).toString('base64url');
            await db.pool.query(`INSERT INTO api_tokens(owner_id,name,token_hash,scopes,expires_at)
              VALUES($1,$2,$3,ARRAY['read'],now()+interval '1 day')`,[project.ownerId,name,tokenHash(token)]);
            return {authorization:'Basic '+Buffer.from(email+':'+token).toString('base64')};
          }
          const rest = new URL(base).origin+'/rest/api';
          const failures:string[] = [];
          const verify = (name:string,value:number,budget:number)=>{
            run.diagnostic(`${mode} #${repeat} n=${samples} ${name} p95 ${value.toFixed(2)} ms`);
            if (value>=budget) failures.push(name+' must be under '+budget+' ms, got '+value.toFixed(2));
          };
          for (const {name,route,q,count,startAt,maxResults=50,fields} of searches) {
            const headers = await credential(name);
            const params = new URLSearchParams({jql:q ?? '',maxResults:String(maxResults)});
            if (startAt) params.set('startAt',String(startAt));
            if (fields) params.set('fields',fields);
            const search = await p95(async()=>{
              const result = await fetch(rest+route+'?'+params,{headers});
              const data = await result.json() as {issues:{fields:Record<string,unknown>}[];total?:number;nextPageToken:string;startAt?:number;isLast?:boolean};
              assert.equal(result.status,200,JSON.stringify(data));
              assert.equal(data.total,count);
              assert.equal(data.issues.length,maxResults);
              assert.ok(data.nextPageToken);
              if (startAt) assert.equal(data.startAt,startAt);
              if (fields==='*all') assert.ok(data.issues.every(issue=>'description' in issue.fields && 'status' in issue.fields));
              if (count===undefined) assert.equal(data.isLast,false);
            });
            verify('Jira '+name,search,300);
          }
          const session = randomBytes(32).toString('hex');
          await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
            [project.ownerId,tokenHash(session)]);
          for (const q of ['', 'ORDER BY updated DESC','ORDER BY created DESC','ORDER BY summary ASC']) {
            const search = await p95(async()=>{
              const params = new URLSearchParams({q,limit:'50'});
              const result = await fetch(base+'/query/search?'+params,{headers:{cookie:sessionCookie+'='+session}});
              const data = await result.json() as {items:unknown[];count:number;nextCursor:string};
              assert.equal(result.status,200,JSON.stringify(data));
              assert.equal(data.count,issueCount);
              assert.equal(data.items.length,50);
              assert.ok(data.nextCursor);
            });
            verify('native TQL '+(q || 'empty query'),search,300);
          }
          const headers = await credential('Карточки задач');
          const detail = await p95(async index=>{
            const issue = key+'-'+String(1+index*1777);
            const result = await fetch(rest+'/3/issue/'+issue,{headers});
            const data = await result.json() as {key:string};
            assert.equal(result.status,200,JSON.stringify(data));
            assert.equal(data.key,issue);
          });
          verify('Jira issue detail',detail,100);
          assert.deepEqual(failures,[]);
        } finally { await close(); }
      });
    }
  });
}
