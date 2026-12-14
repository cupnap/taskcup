import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {AuditEntry,Page} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

test('30-day audit search and keyset pages at one million changes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const tables = ['audit_entries'];
  const now = new Date();
  const start = new Date(now.getTime()-30*86400000);
  const route = '/admin/audit?limit=50&from='+start.toISOString()+'&to='+now.toISOString();
  await response(await f.request(f.admin,route),200);
  await disablePerfAutoAnalyze(f.db.pool,tables);
  // The default pg statement budget also applies to seeding. Populate in bounded batches.
  for (let batch=0;batch<20;batch++) {
    await f.db.pool.query(
      `INSERT INTO audit_entries(at,actor_id,via,credential_id,action,project_id,object_id,ip,user_agent,method,route,outcome)
       SELECT $2::timestamptz-n*interval '8 seconds', CASE WHEN n%101=0 THEN $3 ELSE md5((n%3401)::text)::uuid END,
         CASE WHEN n%3=0 THEN 'session' ELSE 'token' END, CASE WHEN n%3<>0 THEN md5((n%8553)::text)::uuid END,
         CASE WHEN n%29=0 THEN 'permissions.manage' ELSE 'issue.create' END,
         CASE WHEN n%13=0 THEN $4 ELSE md5((n%251)::text)::uuid END,gen_random_uuid(),
         ('192.0.2.'||(n%251+1))::inet,'curl/8.7.1','POST','/projects/:projectId/issues',
         CASE WHEN n%73=0 THEN 'failure' ELSE 'success' END
       FROM generate_series($1::integer*50000+1,($1::integer+1)*50000) n`,
      [batch,now,f.admin.id,f.main.id],
    );
  }
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM audit_entries')).rows[0].n,1000000);
  for (const mode of perfStatsModes()) {
    await analyzePerfTables(f.db.pool,mode,tables);
    for (let run=1;run<=3;run++) {
      const samples:number[] = [];
      const facets = ['', '&projectId='+f.main.id, '&actorId='+f.admin.id, '&action=permissions.manage',
        '&area=permissions','&ip=192.0.2.14','&outcome=failure'];
      for (let round=0;round<7;round++) {
        for (const facet of facets) {
          let cursor:string|null = null;
          for (let page=0;page<3;page++) {
            const before = performance.now();
            const items:Page<AuditEntry> = await response(await f.request(f.admin,route+facet+(cursor?'&cursor='+cursor:'')),200);
            const ms = performance.now()-before;
            assert.equal(items.items.length,50);
            assert.ok(items.items.every(item=>new Date(item.at)>=start && new Date(item.at)<=now));
            cursor=items.nextCursor;
            if (round) samples.push(ms);
          }
        }
      }
      const p95 = samples.sort((a,b)=>a-b)[Math.ceil(samples.length*0.95)-1]!;
      console.log(`audit 1M/30d ${mode} run=${run} p95=${p95.toFixed(2)}ms n=${samples.length}`);
      assert.ok(p95<200);
    }
  }
});
