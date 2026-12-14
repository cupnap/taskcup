import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, ProjectManagementMigration} from '@taskcup/shared';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';

const issueCount = 200_000;
const deadlineMs = 30 * 60_000;
for (const mode of perfStatsModes()) test(`TM to CM transfers 200,000 issues with concurrent writes (${mode} statistics)`,
  {timeout:deadlineMs+360_000}, async t => {
    const f = await issueFixture(t,undefined,perfIssues('PERF',issueCount));
    await analyzePerfTables(f.db.pool,mode,['issues']);
    const source = await perfProject(f.db.pool,'PERF');
    assert.equal(source.lastNumber,issueCount);
    await f.db.pool.query("UPDATE projects SET management='team' WHERE id=$1",[source.id]);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[source.id,f.admin.id]);
    const target = await f.project('TARGET');
    const targetPath = `/projects/${target.id}/issues`;
    const sourcePath = `/projects/${source.id}/issues`;
    const anchor = await response<Issue>(await f.request(f.admin,targetPath,'POST',{title:'Контрольная задача проекта назначения'}),201);
    const migrationPath = `/projects/${source.id}/management-migrations`;
    const started = performance.now();
    const job = await response<ProjectManagementMigration>(
      await f.request(f.admin,migrationPath,'POST',{targetProjectId:target.id}),202);
    assert.equal(job.total,issueCount);

    let running = true;
    async function writer(kind: string, expected: number, send: (index: number) => Promise<Response>) {
      const times: number[] = [];
      const statuses = new Map<number,number>();
      for (let index=0; running; index++) {
        const start = performance.now();
        const result = await send(index);
        await result.arrayBuffer();
        statuses.set(result.status,(statuses.get(result.status) ?? 0)+1);
        if (index>=3) times.push(performance.now()-start);
      }
      times.sort((a,b)=>a-b);
      return {kind,expected,statuses,count:times.length,p95:times[Math.ceil(times.length*.95)-1] ?? Infinity};
    }
    const writers = Promise.allSettled([
      writer('source create',201,index=>f.request(f.admin,sourcePath,'POST',{title:'Поступление на склад · '+index})),
      writer('target create',201,index=>f.request(f.admin,targetPath,'POST',{title:'Согласовать ведомость · '+index})),
      writer('other project create',201,index=>f.request(f.admin,f.list,'POST',{title:'Уточнить график выдачи · '+index})),
      writer('target edit',200,index=>f.request(f.admin,'/issues/'+anchor.key,'PATCH',{title:'Проверить график · '+index})),
    ]);
    let progress = job;
    let lastReport = started;
    try {
      while (performance.now()-started<deadlineMs && !['completed','failed'].includes(progress.state)) {
        await delay(1000);
        progress = await response<ProjectManagementMigration>(await f.request(f.admin,migrationPath+'/'+job.id),200);
        if (performance.now()-lastReport>=30_000) {
          t.diagnostic(`${mode} ${Math.round((performance.now()-started)/1000)} s · ${progress.processed}/${issueCount}`);
          lastReport = performance.now();
        }
      }
    } finally {
      running = false;
      await writers;
    }
    const elapsed = performance.now()-started;
    t.diagnostic(`${mode} ${progress.state} ${progress.processed}/${issueCount} in ${(elapsed/1000).toFixed(2)} s`);
    assert.deepEqual([progress.state,progress.processed,progress.errorCode],['completed',issueCount,null]);
    assert.ok(elapsed<=deadlineMs,'migration must complete in 30 minutes');
    const measures = (await writers).map(measure=>{
      if (measure.status==='rejected') throw measure.reason;
      return measure.value;
    });
    for (const {kind,p95,statuses,count} of measures)
      t.diagnostic(`${mode} ${kind} p95 ${p95.toFixed(1)} ms, n=${count}, statuses ${JSON.stringify(Object.fromEntries(statuses))}`);
    for (const {kind,p95,statuses,count,expected} of measures) {
      assert.ok(count>=20,'measure sustained concurrent requests');
      assert.deepEqual([...statuses.keys()],[expected],kind+' requests must all succeed');
      assert.ok(p95<300,kind+' p95 must stay under 300 ms');
    }
    const {rows:[stored]} = await f.db.pool.query<{moved:number;aliases:number;duplicates:number}>(`
      SELECT count(*) FILTER (WHERE i.project_id=$2)::int AS moved,
        count(*)::int AS aliases,(count(*)-count(DISTINCT i.number))::int AS duplicates
      FROM issue_ops_key_aliases a JOIN issues i ON i.id=a.issue_id
      WHERE a.project_id=$1 AND a.number<=$3`,[source.id,target.id,issueCount]);
    assert.deepEqual(stored,{moved:issueCount,aliases:issueCount,duplicates:0});
    const {rows:[remaining]} = await f.db.pool.query<{count:number}>(
      'SELECT count(*)::int FROM issues WHERE project_id=$1 AND number<=$2',[source.id,issueCount]);
    assert.equal(remaining!.count,0);
    t.diagnostic(`${mode} 0 responses 5xx, 0 duplicate keys and ${issueCount} source aliases`);
  });
