import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Page} from '@taskcup/shared';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfStatsModes} from './perf-stats';

const dataset: TestDataset = {
  name: 'boardcolumnage200k', sources: [__filename],
  async build(pool) {
    const {rows: [user]} = await pool.query<{id: string}>(
      "INSERT INTO users(email,name) VALUES('column-age-perf@example.test','Экспедитор') RETURNING id",
    );
    const {rows: [project]} = await pool.query<{id: string}>(
      "INSERT INTO projects(key,name,lead_id) VALUES('AGE','Поставка на склад',$1) RETURNING id", [user!.id],
    );
    await pool.query('ALTER TABLE issues SET (autovacuum_enabled=false)');
    await pool.query('ALTER TABLE issue_history SET (autovacuum_enabled=false)');
    for (let first = 1; first <= 200_000; first += 10_000) {
      await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,resolved_at,created_at,query_status_entered_at)
        SELECT $1,n,'Сверить накладную и опломбировать груз № ' || n,t.id,
          CASE WHEN n%3=0 THEN d.id ELSE s.id END,p.id,$2,
          CASE WHEN n%3=0 THEN now() - CASE WHEN n%2=0 THEN interval '40 days' ELSE interval '2 days' END END,
          now()-interval '100 days',
          CASE WHEN n%3=0 AND n%2=0 THEN now()-interval '40 days' ELSE now()-interval '2 days' END
        FROM issue_types t JOIN issue_statuses s ON s.project_id=t.project_id AND s.is_default
        JOIN issue_statuses d ON d.project_id=t.project_id AND d.category='done'
        CROSS JOIN issue_priorities p CROSS JOIN generate_series($3::int,$4::int) n
        WHERE t.project_id=$1 AND t.is_default AND p.is_default`,
      [project!.id,user!.id,first,first+9_999]);
    }
    await pool.query(`INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,$2,'statusId',to_jsonb(CASE WHEN i.status_id=done.id THEN todo.id ELSE done.id END),
        to_jsonb(i.status_id),coalesce(i.resolved_at,now()-interval '2 days')
      FROM issues i JOIN issue_statuses done ON done.project_id=i.project_id AND done.category='done'
      JOIN issue_statuses todo ON todo.project_id=i.project_id AND todo.is_default
      WHERE i.project_id=$1`, [project!.id,user!.id]);
  },
};

for (const mode of perfStatsModes()) test('column age on 200,000 cards, ' + mode, async t => {
  for (let iteration=1; iteration<=3; iteration++) await t.test('run ' + iteration, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const {rows: [project]} = await f.db.pool.query<{id: string}>("SELECT id FROM projects WHERE key='AGE'");
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [project!.id, f.admin.id]);
    const board = await response<Board>(await f.request(f.admin, '/projects/' + project!.id + '/boards', 'POST', {
      name: 'Приёмка на складе',kind: 'kanban',
    }), 201);
    const [todo, work, done] = board.columns;
    let configured = await response<Board>(await f.request(f.admin, '/boards/' + board.id, 'PATCH', {
      name: board.name,version: board.version,swimlanes: board.swimlanes,
      columns: [{...todo!,statusIds: [...todo!.statusIds,...work!.statusIds]}, {...work!,statusIds: []},done],
    }), 200);
    if (mode === 'fresh') for (const table of ['issues','issue_history','board_column_statuses'])
      await f.db.pool.query('ANALYZE ' + table);
    const path = '/boards/' + board.id + '/cards?limit=50&columnId=' + configured.columns[0]!.id;
    const donePath = '/boards/' + board.id + '/cards?limit=50&columnId=' + configured.columns[2]!.id;
    const failures: string[] = [];
    for (const hideDone of [false,true]) {
      if (hideDone) configured = await response<Board>(await f.request(f.admin, '/boards/' + board.id, 'PATCH', {
        name: configured.name,version: configured.version,swimlanes: configured.swimlanes,
        columns: configured.columns,hideDoneAfterDays: 14,
      }), 200);
      const listTimes: number[] = [], cardTimes: number[] = [], doneTimes: number[] = [];
      for (let index=0; index<30; index++) {
        let start = performance.now();
        const page = await response<Page<{id: string; columnEnteredAt: string}>>(await f.request(f.admin, path), 200);
        if (index>=5) listTimes.push(performance.now()-start);
        assert.equal(page.items.length,50);
        assert.ok(page.items[0]?.columnEnteredAt);
        start = performance.now();
        await response(await f.request(f.admin, '/boards/' + board.id + '/cards/' + page.items[0]!.id), 200);
        if (index>=5) cardTimes.push(performance.now()-start);
        start = performance.now();
        const donePage = await response<Page<{id: string}>>(await f.request(f.admin, donePath), 200);
        if (index>=5) doneTimes.push(performance.now()-start);
        assert.equal(donePage.items.length,50);
      }
      const p95 = (times: number[]) => times.sort((a,b) => a-b)[Math.ceil(times.length*0.95)-1]!;
      t.diagnostic(`hideDone=${hideDone}; list p95=${p95(listTimes).toFixed(1)}ms; card p95=${p95(cardTimes).toFixed(1)}ms; done p95=${p95(doneTimes).toFixed(1)}ms`);
      if (p95(listTimes)>=300) failures.push('list hideDone=' + hideDone);
      if (p95(cardTimes)>=100) failures.push('card hideDone=' + hideDone);
      if (p95(doneTimes)>=300) failures.push('done hideDone=' + hideDone);
    }
    assert.deepEqual(failures, []);
  });
});
