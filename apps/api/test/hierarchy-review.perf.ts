import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueHierarchySettings, IssueOptions} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {issueFixture,response} from './issues-fixture';
import {perfProject} from './perf-datasets';
import {analyzePerfTables,perfStatsModes} from './perf-stats';
import {hierarchyLinks,hierarchyLinkCount,hierarchyPerfTables} from './teams-hierarchy-perf-fixture';

const hierarchy = '/admin/issue-hierarchy';

function checkLatency(t: {diagnostic: (text: string) => void}, operation: string, timings: number[]) {
  assert.ok(timings.length>=30,operation + ' needs at least 30 samples');
  const p95 = timings.sort((a,b) => a-b)[Math.ceil(timings.length*.95)-1]!;
  t.diagnostic(operation + ' p95 ' + p95.toFixed(2) + ' ms (' + timings.length + ' samples)');
  assert.ok(p95<300,operation + ' exceeded the latency budget');
}

for (const mode of perfStatsModes()) {
  for (let trial=1;trial<=3;trial++) {
    test(mode + ' run ' + trial + ' · issue creation during a blocked hierarchy projection on 200k issues',
      {timeout:900_000}, async t => {
        const f = await issueFixture(t,undefined,hierarchyLinks);
        const bulk = await perfProject(f.db.pool,'MOVE');
        await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
        await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[bulk.id,f.admin.id]);
        const {types} = await response<IssueOptions>(await f.request(f.admin,'/projects/'+bulk.id+'/issue-options'),200);
        const bug = types.find(type => type.name === 'Баг')!;
        const initial = await response<IssueHierarchySettings>(await f.request(f.admin,hierarchy),200);
        const levels = [
          ...initial.levels.map(level => ({...level,typeIds:level.typeIds.filter(id => id !== bug.catalogueId)})),
          {level:2,name:'Программа',typeIds:[bug.catalogueId!]},
        ];
        await analyzePerfTables(f.db.pool,mode,hierarchyPerfTables);
        const held = await f.db.pool.connect();
        let change: Promise<Response> | undefined;
        const samples: number[] = [];
        try {
          await held.query('BEGIN');
          const {rows:[owner]} = await held.query<{pid: number}>(
            'SELECT pg_backend_pid() AS pid FROM issue_types WHERE id=$1 FOR UPDATE',[bug.id],
          );
          change = f.request(f.admin,hierarchy,'PATCH',{version:initial.version,levels});
          await until(async () => (await f.db.pool.query(
            'SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))',
            [owner!.pid],
          )).rows[0],'hierarchy projection must wait on the affected type');
          const writes = async () => {
            for (let index=0;index<30;index++) {
              const start = performance.now();
              await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Зарегистрировать заявку '+index}),201);
              samples.push(performance.now()-start);
            }
            return true;
          };
          const completed = await Promise.race([writes(),delay(5000).then(() => false)]);
          assert.ok(completed,'create requests must finish while the affected type remains locked');
        } finally {
          await held.query('ROLLBACK');
          held.release();
          if (change) await response(await change,200);
        }
        checkLatency(t,'other-project create',samples);
      });
  }

  for (let trial=1;trial<=3;trial++) test(mode + ' run ' + trial + ' · delete a parent and detach 200k children while the same project accepts writes',
    {timeout:900_000}, async t => {
      const f = await issueFixture(t,undefined,hierarchyLinks);
      const bulk = await perfProject(f.db.pool,'MOVE');
      await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[bulk.id,f.admin.id]);
      const list = '/projects/'+bulk.id+'/issues';
      const issue = await response<Issue>(await f.request(f.admin,list,'POST',{title:'Разобрать запросы клиентов'}),201);
      const parent = await response<Issue>(await f.request(f.admin,'/issues/MOVE-1'),200);
      await analyzePerfTables(f.db.pool,mode,hierarchyPerfTables);
      let complete = false;
      const samples = {create:[] as number[],edit:[] as number[]};
      const writers = Promise.allSettled(([
        [samples.create,(n: number) => f.request(f.admin,list,'POST',{title:'Обновить рейс '+n}),201],
        [samples.edit,(n: number) => f.request(f.admin,'/issues/'+issue.key,'PATCH',{title:'Проверить заявки '+n}),200],
      ] as const).map(async ([timings,request,status]) => {
        for (let n=0;!complete;n++) {
          const start = performance.now();
          await response(await request(n),status);
          timings.push(performance.now()-start);
          await delay(25);
        }
      }));
      const started = performance.now();
      try {
        await response(await f.request(f.admin,'/issues/'+parent.key,'DELETE'),204);
        t.diagnostic('delete response '+(performance.now()-started).toFixed(2)+' ms');
        for (;;) {
          const {rows:[job]} = await f.db.pool.query<{state: string; total: number; processed: number}>(
            "SELECT state,total,processed FROM issue_parent_removals WHERE event#>>'{payload,issueId}'=$1",[parent.id]);
          assert.ok(job);
          assert.notEqual(job.state,'failed');
          if (job.state === 'completed') {
            assert.equal(job.total,hierarchyLinkCount);
            assert.equal(job.processed,hierarchyLinkCount);
            break;
          }
          assert.ok(performance.now()-started<300_000,'parent removal exceeded five minutes');
          await delay(250);
        }
      } finally {
        complete = true;
        for (const writer of await writers) if (writer.status === 'rejected') throw writer.reason;
      }
      const {rows:[result]} = await f.db.pool.query(
        `SELECT (SELECT count(*)::int FROM issues WHERE parent_id=$1 AND deleted_at IS NULL) AS linked,
            (SELECT count(*)::int FROM issue_history WHERE field='parentId'
               AND old_value=to_jsonb($1::uuid) AND new_value='null') AS histories,
            (SELECT count(*)::int FROM outbox_events WHERE type='issue.deleted'
               AND payload->>'issueId'=$1::text) AS events`,[parent.id]);
      assert.deepEqual(result,{linked:0,histories:hierarchyLinkCount,events:1});
      t.diagnostic('transfer completed in '+(performance.now()-started).toFixed(2)+' ms');
      checkLatency(t,'same-project create',samples.create);
      checkLatency(t,'same-project edit',samples.edit);
    });
}
