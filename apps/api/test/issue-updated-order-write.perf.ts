import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {flushIssueStats,issueWriteCounters as counters,issueWriteDelta as delta} from './issue-write-metrics';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const issueCount=200_000;
const key='WRITEORDER';
const tables=['issues','query_document_issue_rows','query_documents','projects','project_members'];
const issues=perfIssues(key,issueCount);
const dataset={
  ...issues,
  sources:[...issues.sources,__filename],
  async build(pool:Parameters<typeof issues.build>[0]) {
    await disablePerfAutoAnalyze(pool,tables);
    await issues.build(pool);
  },
};
const baseline={sqlHot:65,sqlWal:2200,patchHot:82,patchWal:9700};

function percentile(values:number[],fraction:number) {
  return [...values].sort((a,b)=>a-b)[Math.ceil(values.length*fraction)-1]!;
}

async function nativeReadP95(base:string, headers:Record<string,string>) {
  const search=new URL(base+'/query/search');
  search.search=new URLSearchParams({q:`project = ${key} ORDER BY updated DESC`,limit:'50'}).toString();
  const times:number[]=[];
  for (let index=0;index<35;index++) {
    const started=performance.now();
    const result=await fetch(search,{headers});
    const body=await result.json() as {items?:unknown[];count?:number};
    assert.equal(result.status,200,JSON.stringify(body));
    assert.equal(body.items?.length,50);
    assert.equal(body.count,issueCount);
    if (index>=5) times.push(performance.now()-started);
  }
  return percentile(times,0.95);
}

for (const mode of perfStatsModes()) {
  test(`issue writes on 200,000 issues preserve HOT and WAL with ${mode} statistics`,async t=>{
    const failures:string[]=[];
    for (let run=1;run<=3;run++) {
      const {db,base,close}=await createTestServer(undefined,dataset);
      try {
        await analyzePerfTables(db.pool,mode,tables);
        const project=await perfProject(db.pool,key);
        assert.equal(project.lastNumber,issueCount);
        const {rows:sample}=await db.pool.query<{id:string;number:number}>(`
          SELECT id,number FROM issues WHERE project_id=$1 ORDER BY md5(number::text) LIMIT 1000`,[project.id]);
        const secret=randomBytes(32).toString('hex');
        await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
          [project.ownerId,tokenHash(secret)]);
        const headers={cookie:sessionCookie+'='+secret,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
        const sqlTimes:number[]=[];
        const writer=await db.pool.connect();
        let sql:Awaited<ReturnType<typeof delta>>;
        try {
          const before=await counters(writer);
          for (let pass=0;pass<5;pass++) for (const {id} of sample) {
            const start=performance.now();
            await writer.query('UPDATE issues SET due_date=current_date+$2::int,updated_at=clock_timestamp() WHERE id=$1',[id,pass]);
            sqlTimes.push(performance.now()-start);
          }
          sql=await delta(writer,before,sqlTimes.length);
        } finally {writer.release();}
        const patchTimes:number[]=[];
        const before=await counters(db.pool);
        for (let i=0;i<300;i++) {
          const start=performance.now();
          const issue=key+'-'+sample[i%100]!.number;
          const date=new Date(Date.UTC(2027,0,1+i*3)).toISOString().slice(0,10);
          const result=await fetch(base+'/issues/'+issue,{method:'PATCH',headers,body:JSON.stringify({dueDate:date})});
          assert.equal(result.status,200,await result.text());
          patchTimes.push(performance.now()-start);
        }
        await flushIssueStats(db.pool);
        const patch=await delta(db.pool,before,patchTimes.length);
        for (const [label,metrics,times,hot,wal] of [
          ['SQL',sql,sqlTimes,baseline.sqlHot,baseline.sqlWal],
          ['PATCH',patch,patchTimes,baseline.patchHot,baseline.patchWal],
        ] as const) {
          t.diagnostic(`${mode} #${run} ${label} n=${times.length} updates=${metrics.updates} HOT=${metrics.hot.toFixed(2)}% WAL/update=${metrics.walPerUpdate.toFixed(0)}B WAL/request=${metrics.walPerRequest.toFixed(0)}B p50=${percentile(times,0.5).toFixed(2)}ms p95=${percentile(times,0.95).toFixed(2)}ms`);
          if (metrics.hot<hot || metrics.walPerRequest>wal)
            failures.push(`${mode} #${run} ${label} HOT=${metrics.hot.toFixed(2)}% and WAL/request=${metrics.walPerRequest.toFixed(0)}B (minimum ${hot}% and maximum ${wal}B)`);
        }
        const reads=await nativeReadP95(base,headers);
        t.diagnostic(`${mode} #${run} native updated order p95=${reads.toFixed(2)}ms`);
        if (reads>=300) failures.push(`${mode} #${run} native updated order p95=${reads.toFixed(2)}ms (maximum 300ms)`);
      } finally {await close();}
    }
    assert.deepEqual(failures,[]);
  });
}
