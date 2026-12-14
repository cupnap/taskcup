import assert from 'node:assert/strict';
import test from 'node:test';
import type { BurndownReport, ControlReport, FlowReport, Sprint } from '@taskcup/shared';
import { seedTransaction } from './perf-datasets';
import { perfStatsModes } from './perf-stats';
import { issueFixture, response } from './issues-fixture';

const projectSize = 10_000;
const sprintSize = 300;
const samples = 30;
const limitMs = 200;

const reportStatsModes = perfStatsModes().map((mode) => mode === 'fresh' ? 'fresh ANALYZE' : 'without ANALYZE');

test('300-issue burndown HTTP stays below 200 ms on three runs with stale and fresh statistics', async t => {
  const plan = {
    name: 'Ноябрьская приёмка · региональные склады',
    goal: 'Проверить маршруты доставки перед зимним сезоном',
    startDate: '2025-11-01',
    endDate: '2025-11-15',
  };
  const startedAt = plan.startDate + 'T05:00:00.000Z';
  const completedAt = plan.endDate + 'T15:00:00.000Z';
  for (let run = 1; run <= 3; run++) {
    await t.test('run ' + run, async scoped => {
      const f = await issueFixture(scoped);
      const {rows: [board]} = await f.db.pool.query<{id: string}>(
        'SELECT id FROM boards WHERE project_id=$1', [f.main.id],
      );
      const boardPath = '/boards/' + board!.id;
      const sprint = await response<Sprint>(
        await f.request(f.member, boardPath + '/sprints', 'POST', {name: plan.name}), 201,
      );
      const sprintPath = boardPath + '/sprints/' + sprint.id;
      await seedTransaction(async ({client}) => {
        // Retain pre-insert table statistics until the first measurement group has finished.
        for (const table of ['issues','issue_history','board_sprint_history'])
          await client.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
        await client.query('ANALYZE issues, issue_history, board_sprint_history');
        await client.query(
          `WITH settings AS (
            SELECT t.id AS type_id, s.id AS status_id, p.id AS priority_id
              FROM issue_types t JOIN issue_statuses s USING(project_id)
              CROSS JOIN issue_priorities p
              WHERE t.project_id=$1 AND t.is_default AND s.is_default AND p.is_default
          )
          INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,story_points,board_sprint_id,created_at)
          SELECT $1,n,type_id,status_id,priority_id,'Проверить маршрут доставки для партии '||n,$2,
            CASE WHEN n<=$4 THEN 3 ELSE 6 END,CASE WHEN n<=$4 THEN $5::uuid END,'2025-10-01T07:00Z'
          FROM settings CROSS JOIN generate_series(1,$3::int) n`, [f.main.id,f.admin.id,projectSize,sprintSize,sprint.id],
        );
      });
      await response(await f.request(f.member, sprintPath + '/start', 'POST', plan), 200);
      await f.db.pool.query('UPDATE issues SET story_points=6 WHERE board_sprint_id=$1', [sprint.id]);
      await response(await f.request(f.member, sprintPath + '/complete', 'POST', {nextSprintId: null}), 200);

      // Backdate the API lifecycle and its membership snapshots to cover two weeks of replay.
      await seedTransaction(async ({client}) => {
        await client.query(
          `UPDATE board_sprints SET created_at='2025-10-29T12:00Z',started_at=$2,completed_at=$3 WHERE id=$1`,
          [sprint.id,startedAt,completedAt],
        );
        await client.query(
          `UPDATE board_sprint_history SET entered_at='2025-10-30T12:00Z',left_at=$2 WHERE sprint_id=$1`,
          [sprint.id,completedAt],
        );
        await client.query(
          `WITH settings AS (
            SELECT array_agg(id ORDER BY category DESC) AS ordered
              FROM issue_statuses WHERE project_id=$1
          )
          INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
          SELECT i.id,$2,event.field,event.before,event.after,
            $4::timestamptz+d*interval '1 day'+(i.number%60)*interval '1 minute'+event.delay
          FROM issues i CROSS JOIN settings s CROSS JOIN generate_series(1,12) d
          CROSS JOIN LATERAL (VALUES
            ('statusId',to_jsonb(s.ordered[1+(d-1)%3]),to_jsonb(s.ordered[1+d%3]),interval '0'),
            ('storyPoints',to_jsonb(CASE WHEN d=1 THEN 3 ELSE 5+d%2 END),to_jsonb(6-d%2),interval '5 minutes')
          ) event(field,before,after,delay)
          WHERE i.project_id=$1 AND i.number<=$3`, [f.main.id,f.admin.id,sprintSize,startedAt],
        );
      });
      // Completing the sprint also records the move of each unfinished issue back to the backlog.
      const historyVolume = await f.db.pool.query<{field: string; count: number}>(
        'SELECT field,count(*)::int AS count FROM issue_history GROUP BY field ORDER BY field');
      assert.deepEqual(historyVolume.rows, [
        {field: 'sprint', count: sprintSize}, {field: 'statusId', count: sprintSize*12}, {field: 'storyPoints', count: sprintSize*12},
      ]);
      const url = boardPath + '/reports?kind=burndown&sprintId=' + sprint.id;
      for (const mode of reportStatsModes) {
        if (mode === 'fresh ANALYZE') await f.db.pool.query('ANALYZE');
        const timings: number[] = [];
        for (let index = 0; index < samples; index++) {
          const start = performance.now();
          const result = await response<BurndownReport>(await f.request(f.viewer,url),200);
          timings.push(performance.now() - start);
          assert.deepEqual(result.points[0], {at: plan.startDate + 'T00:00:00.000Z', remaining: null, ideal: 900});
          const actual = result.points.filter(point => point.remaining !== null);
          assert.equal(actual[0]?.at, startedAt);
          assert.equal(actual[0]?.remaining, 900);
          assert.equal(actual.at(-1)?.at, completedAt);
          assert.equal(actual.at(-1)?.remaining, 1800);
          assert.deepEqual(result.points.at(-1), {at: plan.endDate + 'T23:59:59.999Z', remaining: null, ideal: 0});
          assert.ok(result.points.length>100);
        }
        const first = timings[0]!;
        timings.sort((a,b)=>a-b);
        const p95 = timings[Math.ceil(samples*0.95)-1]!;
        const max = timings.at(-1)!;
        scoped.diagnostic(`run ${run}, ${mode}, ${samples} HTTP samples including cold request: first ${first.toFixed(2)} ms, p95 ${p95.toFixed(2)} ms, max ${max.toFixed(2)} ms`);
        assert.ok(max < limitMs, `Burndown exceeded ${limitMs} ms in ${mode}`);
      }
    });
  }
});

test('50,000-issue flow and control reports stay below 300 ms over 90 days with stale and fresh statistics', async t => {
  const f = await issueFixture(t);
  const {rows:[board]} = await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  for (const table of ['issues','issue_history']) await f.db.pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
  await f.db.pool.query('ANALYZE issues, issue_history');
  await seedTransaction(async ({client}) => {
    await client.query(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,created_at,resolved_at)
      SELECT $1,n,t.id,s.id,p.id,'Проверить акт передачи в распределительном центре · партия '||n,$2,
        '2025-01-02T07:00Z'::timestamptz + (n%84)*interval '1 day' + n*interval '1 second',
        CASE WHEN n%3=0 THEN '2025-01-06T18:00Z'::timestamptz + (n%84)*interval '1 day' + n*interval '1 second' END
      FROM issue_types t CROSS JOIN issue_statuses s CROSS JOIN issue_priorities p CROSS JOIN generate_series(1,50000) n
      WHERE t.project_id=$1 AND t.is_default AND s.project_id=$1
        AND s.category=(ARRAY['done','in_progress','todo'])[1+n%3] AND p.is_default`,[f.main.id,f.admin.id]);
    await client.query(`
      WITH options AS (
        SELECT max(id::text) FILTER (WHERE category='todo') AS todo,
          max(id::text) FILTER (WHERE category='in_progress') AS working
        FROM issue_statuses WHERE project_id=$1
      )
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,i.author_id,'statusId',to_jsonb(v.before),to_jsonb(v.after),v.at
      FROM issues i CROSS JOIN options o
      CROSS JOIN LATERAL (VALUES
        (o.todo,o.working,i.created_at+interval '1 day'),
        (o.working,i.status_id::text,i.resolved_at)
      ) v(before,after,at)
      WHERE i.project_id=$1 AND (i.number%3=0 OR i.number%3=1 AND v.at IS NOT NULL)`,[f.main.id]);
  });
  const path = '/boards/'+board!.id+'/reports?from=2025-01-01&to=2025-03-31&kind=';
  for (const mode of reportStatsModes) {
    if (mode === 'fresh ANALYZE') await f.db.pool.query('ANALYZE');
    for (let run=1;run<=3;run++) {
      for (const kind of ['flow','control'] as const) {
        const durations: number[] = [];
        for (let sample=0;sample<10;sample++) {
          const start = performance.now();
          const report = await response<FlowReport | ControlReport>(await f.request(f.viewer,path+kind),200);
          durations.push(performance.now()-start);
          if (report.kind==='flow') {
            assert.equal(report.points.length,90);
            assert.deepEqual(report.points.at(-1)?.counts,[16667,16667,16666]);
          } else {
            assert.ok(report.points.length>0 && report.points.length<=1000);
            assert.equal(report.total,16666);
            assert.equal(report.truncated,true);
            assert.ok(report.points.every(point=>point.days>0));
          }
        }
        const max = Math.max(...durations);
        t.diagnostic(`${kind} run ${run}, ${mode}, 10 HTTP samples: first ${durations[0]!.toFixed(1)} ms, max ${max.toFixed(1)} ms`);
        assert.ok(max<300,`${kind} exceeded 300 ms in ${mode}`);
      }
    }
  }
});

test('control chart over 50000 completed cycles in 90 days stays below 300 ms', async t => {
  const f = await issueFixture(t);
  const {rows:[board]} = await f.db.pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1',[f.main.id]);
  await seedTransaction(async ({client}) => {
    for (const table of ['issues','issue_history']) await client.query(`ALTER TABLE ${table} SET (autovacuum_enabled=false)`);
    await client.query('ANALYZE issues, issue_history');
    await client.query(`
      WITH settings AS (
        SELECT max(id::text) FILTER (WHERE category='todo')::uuid AS todo,
          max(id::text) FILTER (WHERE category='in_progress')::uuid AS working,
          max(id::text) FILTER (WHERE category='done')::uuid AS done
        FROM issue_statuses WHERE project_id=$1
      ), inserted AS (
        INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,created_at,resolved_at)
        SELECT $1,n,t.id,s.done,p.id,'Подтвердить приёмку партии в распределительном центре · '||n,$2,
          completion-interval '7 days',completion
        FROM issue_types t CROSS JOIN issue_priorities p CROSS JOIN settings s
        CROSS JOIN generate_series(1,50000) n
        CROSS JOIN LATERAL (SELECT '2025-01-01T00:00Z'::timestamptz+(n-1)*interval '155.52 seconds' AS completion) dates
        WHERE t.project_id=$1 AND t.is_default AND p.is_default
        RETURNING id,number,author_id,resolved_at
      )
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT i.id,i.author_id,'statusId',to_jsonb(v.before),to_jsonb(v.after),v.at
      FROM inserted i CROSS JOIN settings s
      CROSS JOIN LATERAL (VALUES
        (s.todo,s.working,i.resolved_at-(5+i.number%91)*interval '1 hour'),
        (s.working,s.done,i.resolved_at)
      ) v(before,after,at)`,[f.main.id,f.admin.id]);
  });
  const path = '/boards/'+board!.id+'/reports?kind=control&from=2025-01-01&to=2025-03-31';
  const failures: string[] = [];
  for (const mode of reportStatsModes) {
    if (mode === 'fresh ANALYZE') await f.db.pool.query('ANALYZE');
    for (let run=1;run<=3;run++) {
      const start = performance.now();
      const report = await response<ControlReport>(await f.request(f.viewer,path),200);
      const elapsed = performance.now()-start;
      t.diagnostic(`control 50000, ${mode}, run ${run}: ${elapsed.toFixed(1)} ms`);
      assert.equal(report.total,50000);
      assert.equal(report.points.length,1000);
      assert.equal(report.points[0]?.at,'2025-01-01T00:00:00.000Z');
      assert.equal(report.points.at(-1)?.at.slice(0,10),'2025-03-31');
      if (elapsed>=300) failures.push(`${mode}, run ${run}: ${elapsed.toFixed(1)} ms`);
    }
  }
  assert.deepEqual(failures,[],'Every HTTP request must stay below 300 ms');
});
