import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue} from '@taskcup/shared';
import {ProjectTrashCleanup} from '../src/modules/issue-ops';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const issueCount = 200_000;
for (const mode of perfStatsModes()) test(`expired project cleanup leaves other project writes responsive (${mode} statistics)`, async t => {
  const f = await issueFixture(t,undefined,perfIssues('PERF',issueCount));
  await analyzePerfTables(f.db.pool,mode,['issues']);
  const project = await perfProject(f.db.pool,'PERF');
  assert.equal(project.lastNumber,issueCount);
  const first = await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Принять график дежурств склада'}),201);
  const service = f.app.get(ProjectTrashCleanup);
  await f.db.pool.query("UPDATE projects SET trashed_at=now()-interval '61 days' WHERE id=$1",[project.id]);
  const start = performance.now();

  async function purge() {
    for (;;) {
      if (await service.purge()) continue;
      if (!(await f.db.pool.query('SELECT FROM projects WHERE id=$1',[project.id])).rowCount) return;
      await delay(25);
    }
  }
  async function writes() {
    const times:number[] = [];
    for (let index=0;index<110;index++) {
      const start = performance.now();
      if (index%2===0) await response<Issue>(await f.request(f.admin,f.list,'POST',{
        title:`Сверка выездов в действующем проекте · ${index}`,
      }),201);
      else await response<Issue>(await f.request(f.admin,'/issues/'+first.key,'PATCH',{
        title:`График дежурств склада утверждён · ${index}`,
      }),200);
      if (index>=10) times.push(performance.now()-start);
    }
    times.sort((a,b)=>a-b);
    return times[94]!;
  }
  const [removed, measured] = await Promise.allSettled([purge(),writes()]);
  if (removed.status==='rejected') throw removed.reason;
  if (measured.status==='rejected') throw measured.reason;
  assert.equal((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1 LIMIT 1',[project.id])).rowCount,0);
  t.diagnostic(`${issueCount} issues purged in ${((performance.now()-start)/1000).toFixed(2)} s, other project writes p95 ${measured.value.toFixed(2)} ms`);
  assert.ok(measured.value<300,'Issue creation and edit p95 must stay under 300 ms during project cleanup');
});
