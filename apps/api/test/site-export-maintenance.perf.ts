import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { sessionCookie, tokenHash } from '../src/core';
import { createTestServer } from './harness';
import { perfIssues, perfProject } from './perf-datasets';
import { analyzePerfTables, perfStatsModes } from './perf-stats';

const key = 'RECOVERY';
const count = 200_000;
const queries = [
  {q:'project = RECOVERY AND status != "Готово" ORDER BY rank',count:count-Math.floor((count+1)/3)},
  {q:'project = RECOVERY AND labels = "склад" ORDER BY created DESC',count:Math.floor(count/3)},
];

for (const mode of perfStatsModes()) test('maintenance admission preserves the TQL HTTP budget on 200k issues ('+mode+')',async t => {
  const fixture = await createTestServer(undefined,perfIssues(key,count));
  try {
    const {db,base} = fixture;
    const project = await perfProject(db.pool,key);
    assert.equal(project.lastNumber,count);
    await db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[project.ownerId]);
    await db.pool.query('UPDATE site_export_maintenance SET enabled=true WHERE singleton');
    await db.pool.query('ALTER TABLE issue_history SET (autovacuum_enabled=false)');
    await db.pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,worklog_restriction,created_at)
      SELECT i.id,$2,'title',to_jsonb('Сверка поставки № '||n),to_jsonb('Приёмка № '||n),
        CASE WHEN n%10<>0 THEN 'role:viewer' END,now()-n*interval '1 minute'
      FROM issues i CROSS JOIN generate_series(1,10000) n WHERE i.project_id=$1 AND i.number=1`,[project.id,project.ownerId]);
    await analyzePerfTables(db.pool,mode,['issues','issue_history']);
    const session = randomBytes(32).toString('hex');
    await db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
      [project.ownerId,tokenHash(session)]);
    const headers = {cookie:sessionCookie+'='+session};
    const maintenance = await fetch(base+'/site-maintenance');
    assert.deepEqual(await maintenance.json(),{enabled:true,message:''});
    for (let run=1;run<=3;run++) {
      for (const query of queries) {
        const path = base+'/query/search?'+new URLSearchParams({q:query.q,limit:'50'});
        const samples:number[] = [];
        for (let attempt=0;attempt<23;attempt++) {
          const start = performance.now();
          const response = await fetch(path,{headers});
          const page = await response.json() as {items:unknown[];count:number;nextCursor:string|null};
          assert.equal(response.status,200,JSON.stringify(page));
          assert.equal(page.count,query.count);
          assert.equal(page.items.length,50);
          assert.ok(page.nextCursor);
          if (attempt>=3) samples.push(performance.now()-start);
        }
        const p95 = samples.sort((a,b)=>a-b)[18]!;
        t.diagnostic(`${mode} run ${run} · ${query.q} · TQL HTTP p95 ${p95.toFixed(2)} ms`);
        assert.ok(p95<300);
      }
      const samples:number[] = [];
      for (let attempt=0;attempt<25;attempt++) {
        const start = performance.now();
        const response = await fetch(base+'/issues/'+key+'-1/history?limit=50',{headers});
        const page = await response.json() as {items:unknown[];nextCursor:string|null};
        assert.equal(response.status,200,JSON.stringify(page));
        assert.equal(page.items.length,50);
        assert.ok(page.nextCursor);
        if (attempt>=5) samples.push(performance.now()-start);
      }
      const p95 = samples.sort((a,b)=>a-b)[18]!;
      t.diagnostic(`${mode} run ${run} · 10,000 history rows, 9,000 restricted · history HTTP p95 ${p95.toFixed(2)} ms`);
      assert.ok(p95<100);
    }
  } finally {
    await fixture.close();
  }
});
