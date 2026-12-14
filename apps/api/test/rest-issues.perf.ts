import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const key = 'AGLP';
const warmup = 10;
const samples = 100;

for (const mode of perfStatsModes('fresh')) test('Jira v3 bulk fetch returns 100 issues under 300 ms p95 on 200,000 issues ('+mode+')',async t=>{
  for (let run=1;run<=3;run++) await t.test('run '+run,async t=>{
    const {db,base,close} = await createTestServer(undefined,perfIssues(key,issueCount,25_000));
    t.after(close);
    await disablePerfAutoAnalyze(db.pool,['issues']);
    await analyzePerfTables(db.pool,mode,['issues']);
    const project = await perfProject(db.pool,key);
    assert.equal(project.lastNumber,issueCount);
    const token = randomBytes(32).toString('hex');
    await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [project.ownerId,tokenHash(token)]);
    const headers = {cookie:sessionCookie+'='+token,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'};
    const path = new URL('/rest/api/3/issue/bulkfetch',base);
    const measurements:number[] = [];
    for (let index=0;index<warmup+samples;index++) {
      const keys = Array.from({length:100},(_,number)=>key+'-'+(1+(index*173+number*1979)%issueCount));
      const start = performance.now();
      const res = await fetch(path,{method:'POST',headers,body:JSON.stringify({issueIdsOrKeys:keys})});
      assert.equal(res.status,200);
      const body = await res.json() as {issues:{id:string;key:string}[];issueErrors:unknown[]};
      const ids = body.issues.map(issue=>issue.id);
      assert.deepEqual(ids,[...ids].sort((left,right)=>Number(left)-Number(right)));
      assert.deepEqual(body.issues.map(issue=>issue.key).sort(),keys.sort());
      assert.deepEqual(body.issueErrors,[]);
      if (index>=warmup) measurements.push(performance.now()-start);
    }
    measurements.sort((left,right)=>left-right);
    const latency = measurements[Math.ceil(samples*.95)-1]!;
    t.diagnostic('200,000 issues, 100 issues per fetch, 100 samples, p95 '+latency.toFixed(2)+' ms');
    assert.ok(latency<300,'Bulk fetch p95 must stay below 300 ms');
  });
});
