import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,Page} from '@taskcup/shared';
import {consentGrant,issueAccess} from '../src/modules/oauth/store';
import {createTestServer} from './harness';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';
import {response} from './issues-fixture';

for(const mode of perfStatsModes()) test('Delegated access on 200,000 issues, '+mode,async t=>{
  const limit=process.env.TOKEN_RATE_LIMIT;
  process.env.TOKEN_RATE_LIMIT='1000';
  t.after(()=>{if(limit===undefined) delete process.env.TOKEN_RATE_LIMIT; else process.env.TOKEN_RATE_LIMIT=limit;});
  const f=await createTestServer(undefined,perfIssues('OAUTH',200000));
  t.after(f.close);
  const project=await perfProject(f.db.pool,'OAUTH');
  assert.equal(project.lastNumber,200000);
  const scope=['read'];
  const token=await f.db.transaction(async ({client})=>{
    const {rows:[app]}=await client.query(`INSERT INTO oauth_clients(owner_id,name,redirect_uris,domains,scopes,auth_method)
      VALUES($1,'Склад',ARRAY['https://local.test/login'],ARRAY['local.test'],$2,'none') RETURNING id`,[project.ownerId,scope]);
    const grant=await consentGrant(client,app.id,project.ownerId,scope);
    const {rows:[family]}=await client.query('INSERT INTO oauth_families(grant_id,scopes) VALUES($1,$2) RETURNING id',[grant,scope]);
    return issueAccess(client,family.id,scope);
  });
  await analyzePerfTables(f.db.pool,mode,['issues','query_documents','oauth_access_tokens']);
  const headers={authorization:'Bearer '+token.access_token};
  for(let run=1;run<=3;run++) await t.test('run '+run,async sub=>{
    const samples=[[],[],[]] as number[][];
    for (let i=0;i<24;i++) {
      const key='OAUTH-'+(1+i*1789);
      const paths=['/projects/'+project.id+'/issues?limit=50','/query/search?limit=50','/issues/'+key];
      for(const [n,path] of paths.entries()) {
        const start=performance.now();
        const result=await response<Page<Issue>|Issue>(await fetch(f.base+path,{headers}),200);
        if(i>=4) samples[n]!.push(performance.now()-start);
        if ('items' in result) assert.equal(result.items.length,50);
        else assert.equal(result.key,key);
      }
    }
    const [list,search,card]=samples.map(s=>s.sort((a,b)=>a-b)[18]!) as [number,number,number];
    sub.diagnostic(`${mode} #${run} list=${list.toFixed(1)}ms search=${search.toFixed(1)}ms card=${card.toFixed(1)}ms`);
    assert.ok(list<150 && search<300 && card<100);
  });
});
