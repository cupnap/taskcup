import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

for (const mode of perfStatsModes()) test('Bearer HTTP authentication overhead < 3ms at p95, '+mode, async t => {
  const f = await issueFixture(t);
  const tokens: string[] = [];
  for (let run = 1; run <= 3; run++) {
    const issued = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
      name:'Измерение '+run,scopes:['read'],
    }),201);
    tokens.push(issued.secret);
  }
  const tables = ['api_tokens','sessions'];
  await disablePerfAutoAnalyze(f.db.pool,tables);
  await f.db.pool.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
    SELECT $1,encode(sha256(i::text::bytea),'hex'),'Интеграция '||i,ARRAY['read'],now()+interval '90 days'
    FROM generate_series(1,10000) i`,[f.member.id]);
  await f.db.pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
    SELECT $1,encode(sha256(i::text::bytea),'hex'),now()+interval '14 days' FROM generate_series(1,10000) i`,[f.member.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  for (const [index, secret] of tokens.entries()) {
    const run = index + 1;
    const headers = [{cookie:f.member.cookie},{authorization:'Bearer '+secret}] as const;
    const samples: [number[],number[]] = [[],[]];
    for (let pair = 0; pair < 110; pair++) {
      for (const index of pair%2 ? [0,1] as const : [1,0] as const) {
        const start = performance.now();
        const result = await fetch(f.base+'/profile',{headers:headers[index]});
        const profile = await response<{id:string}>(result,200);
        assert.equal(profile.id,f.member.id);
        if (pair >= 10) samples[index].push(performance.now()-start);
      }
    }
    const p95 = samples.map(values=>values.sort((a,b)=>a-b)[94]!);
    const overhead = p95[1]! - p95[0]!;
    console.log(`${mode} #${run} n=100 cookie p95=${p95[0]!.toFixed(3)}ms bearer p95=${p95[1]!.toFixed(3)}ms delta=${overhead.toFixed(3)}ms`);
    assert.ok(overhead < 3);
  }
});
