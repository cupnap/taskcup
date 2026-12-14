import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import {sessionCookie,tokenHash} from '../src/core';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

for (const mode of perfStatsModes()) test('Federated account sees its directory, issues and TQL results on 200,000 issues ('+mode+')',async t=>{
  const f = await createTestServer(undefined,perfIssues('SSO',200_000));
  t.after(f.close);
  const p = await perfProject(f.db.pool,'SSO');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[p.ownerId]);
  await f.db.pool.query(`INSERT INTO users(name,email) SELECT 'Сотрудник '||i,'user-'||i||'@taskcup.example'
    FROM generate_series(1,5000) i`);
  await f.db.pool.query("INSERT INTO sso_domains(name,challenge,verified_at,claimed) VALUES('taskcup.example','seed',now(),true)");
  const {rows:[provider]} = await f.db.pool.query("INSERT INTO sso_providers(name,protocol,config,enabled) VALUES('Корпоративный','oidc','{}',true) RETURNING id");
  const secret = randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at,sso_provider_id) VALUES($1,$2,now()+interval '1 day',$3)",
    [p.ownerId,tokenHash(secret),provider.id]);
  const headers = {cookie:sessionCookie+'='+secret};
  await analyzePerfTables(f.db.pool,mode,['issues','users','projects','project_members','sso_domains','sso_providers','sessions']);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM issues')).rows[0].n,200000);
  for (let run=1;run<=3;run++) {
    for (const kind of ['directory','list','search','card'] as const) {
      const timings:number[] = [];
      for (let i=0;i<60;i++) {
        const key = 'SSO-'+(1+((run*20003+i*3191)%200000));
        const paths = {directory:'/admin/sso/accounts?limit=50',list:'/projects/'+p.id+'/issues?limit=50',
          search:'/query/search?'+new URLSearchParams({q:'key = '+key}),card:'/issues/'+key};
        const start = performance.now();
        const res = await fetch(f.base+paths[kind],{headers});
        const result = await res.json();
        assert.equal(res.status,200,JSON.stringify(result.error));
        if (kind==='card') assert.equal(result.key,key);
        else if (kind==='search') assert.equal(result.items[0].key,key);
        else assert.equal(result.items.length,50);
        if (i>=10) timings.push(performance.now()-start);
      }
      const p95 = timings.sort((a,b)=>a-b)[47]!;
      t.diagnostic(mode+' run '+run+' '+kind+' p95 '+p95.toFixed(2)+' ms');
      assert.ok(p95 < (kind==='card'?100:300));
    }
  }
});
