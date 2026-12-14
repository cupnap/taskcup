import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueHierarchySettings, IssueOptions} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {perfProject} from './perf-datasets';
import {analyzePerfTables, perfStatsModes} from './perf-stats';
import {hierarchyLinks as dataset, hierarchyLinkCount as count, hierarchyPerfTables as tables} from './teams-hierarchy-perf-fixture';

function p95(timings: number[]) {
  return timings.slice().sort((a,b) => a-b)[Math.ceil(timings.length*0.95)-1]!;
}

for (const mode of perfStatsModes()) {
  for (let run = 1; run <= 3; run++) {
    test(mode + ' run ' + run + ' · 200k parent links detached while the same project accepts writes', {timeout:900_000}, async t => {
      const f = await issueFixture(t,undefined,dataset);
      const project = await perfProject(f.db.pool,'MOVE');
      await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
      await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project.id,f.member.id]);
      const path = '/projects/' + project.id;
      const list = path + '/issues';
      const edited = await response<Issue>(await f.request(f.member,list,'POST',{title:'Согласовать новые пропуска'}),201);
      const issuePath = '/issues/' + edited.key;
      const options = await response<IssueOptions>(await f.request(f.member,path + '/issue-options'),200);
      const story = options.types.find(type => type.name === 'История')!;
      const hierarchy = '/admin/issue-hierarchy';
      const before = await response<IssueHierarchySettings>(await f.request(f.admin,hierarchy),200);
      const levels = [
        ...before.levels.map(level => ({...level,typeIds:level.typeIds.filter(id => id !== story.catalogueId)})),
        {level:2,name:'Инициатива',typeIds:[story.catalogueId!]},
      ];
      await analyzePerfTables(f.db.pool,mode,tables);
      let finished = false;
      const started = performance.now();
      const timings = {create:[] as number[],patch:[] as number[],page:[] as number[],card:[] as number[]};
      const writers = Promise.allSettled(([
        [timings.create,(n: number) => f.request(f.member,list,'POST',{title:'Уточнить маршрут курьеров ' + n}),201],
        [timings.patch,(n: number) => f.request(f.member,issuePath,'PATCH',{title:'Распечатать пропуска ' + n}),200],
        [timings.page,() => f.request(f.member,list + '?limit=50'),200],
        [timings.card,() => f.request(f.member,issuePath),200],
      ] as const).map(async ([samples,request,status]) => {
        for (let n=0; !finished; n++) {
          const sample = performance.now();
          await response(await request(n),status);
          samples.push(performance.now()-sample);
          await delay(25);
        }
      }));
      try {
        const queued = await response<IssueHierarchySettings>(await f.request(f.admin,hierarchy,'PATCH',{
          version:before.version,levels,confirm:true,
        }),200);
        assert.equal(queued.transfer?.total,count);
        for (;;) {
          const settings = await response<IssueHierarchySettings>(await f.request(f.admin,hierarchy),200);
          assert.notEqual(settings.transfer?.state,'failed');
          if (settings.transfer?.state === 'completed') {
            assert.equal(settings.transfer.processed,count);
            break;
          }
          assert.ok(performance.now()-started<300_000,'transfer did not finish');
          await delay(250);
        }
      } finally {
        finished = true;
        for (const writer of await writers) if (writer.status === 'rejected') throw writer.reason;
      }
      const {rows: [verified]} = await f.db.pool.query(
        `SELECT
          (SELECT count(*)::int FROM issues WHERE project_id=$1 AND parent_id IS NOT NULL) AS linked,
          (SELECT count(*)::int FROM issue_history h JOIN issues i ON i.id=h.issue_id
           WHERE i.project_id=$1 AND h.field='parentId' AND h.new_value='null'::jsonb) AS histories,
          (SELECT count(*)::int FROM outbox_events WHERE type='teams.hierarchy.changed') AS events`,[project.id]);
      assert.deepEqual(verified,{linked:0,histories:count,events:1});
      t.diagnostic('completed in ' + (performance.now()-started).toFixed(1) + ' ms');
      for (const [operation,samples] of Object.entries(timings)) {
        assert.ok(samples.length>=30,operation + ' needs at least 30 samples');
        const actual = p95(samples);
        t.diagnostic(operation + ' p95 ' + actual.toFixed(1) + ' ms (' + samples.length + ')');
        assert.ok(actual<(operation === 'card' ? 100 : 300),operation + ' exceeded its latency budget');
      }
    });
  }
}
