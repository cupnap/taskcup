import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Issue } from '@taskcup/shared';
import type { TestDataset } from './harness';
import { issueFixture, response } from './issues-fixture';
import { analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes } from './perf-stats';

const volume = 200_000;
const projectKey = 'SDEPO';
const dataset: TestDataset = {
  name: 'sprintdeletion200k',
  sources: [__filename],
  async build(pool) {
    const {rows: [owner]} = await pool.query<{id: string}>(
      "INSERT INTO users(name,email) VALUES ('Андрей Климов','sprint-fixture@example.test') RETURNING id",
    );
    const {rows: [project]} = await pool.query<{id: string}>(
      "INSERT INTO projects(key,name,lead_id) VALUES ($1,'Распределительный склад',$2) RETURNING id", [projectKey,owner!.id],
    );
    const {rows: [sprint]} = await pool.query<{id: string}>(
      `INSERT INTO board_sprints(project_id,board_id,name)
       SELECT project_id,id,'Сверка отгрузочных документов' FROM boards WHERE project_id=$1 RETURNING id`, [project!.id],
    );
    await disablePerfAutoAnalyze(pool, ['issues','board_sprint_history']);
    const chunk = 10_000;
    for (let first = 1; first <= volume; first += chunk) {
      await pool.query(
        `WITH fields AS (
        SELECT t.id AS type_id,s.id AS status_id,p.id AS priority_id
        FROM issue_types t JOIN issue_statuses s USING(project_id) CROSS JOIN issue_priorities p
        WHERE t.project_id=$1 AND t.is_default AND s.is_default AND p.is_default
      )
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,board_sprint_id)
      SELECT $1,n,type_id,status_id,priority_id,'Приёмка контейнера и сверка накладной № '||n,$2,$3
        FROM fields CROSS JOIN generate_series($4::int,$5::int) n`,
        [project!.id,owner!.id,sprint!.id,first,Math.min(first+chunk-1,volume)],
      );
    }
    await pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1', [project!.id,volume]);
  },
};

for (const mode of perfStatsModes()) test('delete a 200,000-issue sprint while ordinary writes continue, ' + mode, async t => {
  for (let run=1; run<=3; run++) await t.test('run ' + run, async t => {
    const {db, member, request} = await issueFixture(t,undefined,dataset);
    const {rows: [scope]} = await db.pool.query<{projectId: string; boardId: string; sprintId: string}>(
      `SELECT p.id AS "projectId",b.id AS "boardId",s.id AS "sprintId" FROM projects p
       JOIN boards b ON b.project_id=p.id JOIN board_sprints s ON s.board_id=b.id WHERE p.key=$1`, [projectKey],
    );
    const {projectId,boardId,sprintId} = scope!;
    await db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [projectId,member.id]);
    await analyzePerfTables(db.pool, mode, ['issues','board_sprint_history']);
    const path = '/boards/' + boardId;
    const issues = '/projects/' + projectId + '/issues';
    const create = (title: string) => request(member,issues,'POST',{title}).then(result => response<Issue>(result,201));
    const edit = (issue: Issue, title: string) =>
      request(member,'/issues/'+issue.key,'PATCH',{title}).then(result => response<Issue>(result,200));
    const fixed = await create('Рассчитать общую вместимость площадки');
    for (let warmup=0; warmup<5; warmup++) {
      await create('Уточнить доступность въезда для клиента '+warmup);
      await edit(fixed,'Рассчитать ожидаемую вместимость, проход '+warmup);
    }
    const started = performance.now();
    await response(await request(member,path+'/sprints/'+sprintId,'DELETE'),204);
    const accepted = performance.now()-started;
    const createMs: number[] = [];
    const editMs: number[] = [];
    const deadline = performance.now()+180_000;
    for (let sample=0; performance.now()<deadline; sample++) {
      let before = performance.now();
      await create('Сверить фактическое время прибытия фуры '+sample);
      createMs.push(performance.now()-before);
      before = performance.now();
      await edit(fixed,'Уточнить вместимость с учётом вечернего рейса '+sample);
      editMs.push(performance.now()-before);
      if (sample % 5 !== 0) continue;
      const state = await response<{state:string; processed:number; errorCode:string|null}>(
        await request(member,path+'/sprint-deletions/'+sprintId),200,
      );
      assert.notEqual(state.state,'failed',state.errorCode ?? '');
      if (state.state === 'completed') {
        assert.equal(state.processed,volume);
        break;
      }
      await delay(20);
    }
    assert.ok(performance.now()<deadline,'The deletion finished within the benchmark window');
    assert.ok(createMs.length>=20 && editMs.length>=20,'At least 20 samples overlap the transfer');
    const p95 = (samples: number[]) => samples.sort((a,b) => a-b)[Math.ceil(samples.length*0.95)-1]!;
    const create95 = p95(createMs);
    const edit95 = p95(editMs);
    t.diagnostic(`${mode} ${run}: DELETE ${accepted.toFixed(2)} ms, issue create ${create95.toFixed(2)} ms p95, edit ${edit95.toFixed(2)} ms p95, ${createMs.length} samples, deletion ${(performance.now()-started).toFixed(0)} ms`);
    assert.ok(create95<300 && edit95<300,'Create and edit p95 remain under 300 ms during deletion');
  });
});
