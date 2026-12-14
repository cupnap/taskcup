import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {GoalHomeFeedItem, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {homeFeedTables, seedHomeFeed} from './home-feed-fixture';
import {perfIssues, perfProject} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const p95 = (samples: number[]) => [...samples].sort((a, b) => a - b)[Math.ceil(samples.length * 0.95) - 1]!;

for (const mode of perfStatsModes()) {
  test('Goals TQL and project status feed stay within budget at work-year volume (' + mode + ')', async t => {
    const f = await issueFixture(t, undefined, perfIssues('FLEET', 200_000));
    const pool = f.db.pool;
    await disablePerfAutoAnalyze(pool, ['issues', 'goal_issue_links', ...homeFeedTables]);
    const project = await perfProject(pool, 'FLEET');
    await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [project.id, f.viewer.id]);
    await pool.query(`
      WITH goals AS (
        INSERT INTO project_goals(project_id,name,owner_id)
        SELECT $1,name,$2 FROM unnest(ARRAY['Доставка без потерь','Бережливые закупки','Прогноз запасов']) AS g(name)
        RETURNING id,name
      )
      INSERT INTO goal_issue_links(issue_id,goal_id)
      SELECT i.id,g.id FROM issues i JOIN goals g ON g.name=(ARRAY['Доставка без потерь','Бережливые закупки','Прогноз запасов'])[1+i.number%3]
      WHERE i.project_id=$1`, [project.id, f.admin.id]);
    for (let first = 1; first <= 500_000; first += 100_000) {
      await pool.query(`INSERT INTO goal_status_updates(project_id,author_id,status,body,created_at)
        SELECT $1,$2,'on_track','Результат контрольной поставки '||n,clock_timestamp()-n*interval '45 seconds'
        FROM generate_series($3::int,$4::int) n`, [project.id, f.admin.id, first, first + 99_999]);
    }
    const {rows:[home]} = await pool.query<{id:string}>(`INSERT INTO goal_home_projects(name,owner_id)
      VALUES ('Обновления центрального склада',$1) RETURNING id`, [f.admin.id]);
    for (let first = 1; first <= 500_000; first += 100_000) {
      await pool.query(`INSERT INTO goal_home_project_updates(home_project_id,author_id,status,body,created_at)
        SELECT $1,$2,(ARRAY['on_track','at_risk','off_track'])[1+n%3],'Контроль отгрузки на складе '||n,
          clock_timestamp()-n*interval '45 seconds'
        FROM generate_series($3::int,$4::int) n`, [home!.id,f.admin.id,first,first+99_999]);
    }
    await analyzePerfTables(pool, mode, ['issues', 'goal_issue_links', ...homeFeedTables]);

    const q = 'project = FLEET AND goals != "Прогноз запасов" ORDER BY goals ASC';
    const endpoints = [
      {name: 'TQL', path: '/query/search?' + new URLSearchParams({q}), budget: 300, count: 133_333},
      {name: 'issue list', path: '/projects/' + project.id + '/issues', budget: 300},
      {name: 'issue detail', path: '/issues/FLEET-200000', budget: 100},
      {name: 'project updates', path: '/projects/' + project.id + '/status-updates', budget: 100},
      {name: 'status project updates', path: '/goals/home-projects/' + home!.id + '/updates', budget: 100},
    ];
    let passed = true;
    for (let iteration = 1; iteration <= 3; iteration++) {
      for (const endpoint of endpoints) {
        const samples: number[] = [];
        for (let n = 0; n < 23; n++) {
          const started = performance.now();
          const result = await response<{items?: GoalHomeFeedItem[]; count?: number; key?: string}>(await f.request(f.viewer, endpoint.path), 200);
          if (n >= 3) samples.push(performance.now() - started);
          if (endpoint.count) assert.equal(result.count, endpoint.count);
          assert.ok(result.items?.length || result.key);
        }
        const latency = p95(samples);
        console.log(mode, 'run', iteration, endpoint.name, 'HTTP p95', latency.toFixed(2), 'ms');
        passed &&= latency < endpoint.budget;
      }
    }
    assert.ok(passed, 'One or more endpoints exceeded their budgets');
  });

  test('Home feed seeks across heterogeneous subscriptions over one million updates (' + mode + ')', {timeout: 1_800_000}, async t => {
    const f = await issueFixture(t);
    const pool = f.db.pool;
    const {expected, grantedHomeId} = await seedHomeFeed(f);
    await analyzePerfTables(pool, mode, homeFeedTables);

    const first = await response<Page<GoalHomeFeedItem>>(await f.request(f.viewer, '/goals/home'), 200);
    assert.equal(first.items.length, 50);
    assert.equal(first.items[0]?.projectId, grantedHomeId);
    assert.ok(first.nextCursor);
    const paths = ['/goals/home', '/goals/home?' + new URLSearchParams({cursor: first.nextCursor})];
    const failures: string[] = [];
    for (let run = 1; run <= 3; run++) {
      for (const [index, path] of paths.entries()) {
        const page = index + 1;
        const samples: number[] = [];
        for (let n = 0; n < 23; n++) {
          const started = performance.now();
          const result = await response<Page<GoalHomeFeedItem>>(await f.request(f.viewer, path), 200);
          if (n >= 3) samples.push(performance.now() - started);
          assert.deepEqual(result.items.map(item => ({id: item.id, homeProject: item.homeProject === true})),
            expected.slice(index * 50, page * 50));
        }
        const latency = p95(samples);
        console.log('Home feed', mode, 'run', run, 'page', page, 'HTTP p95', latency.toFixed(2), 'ms');
        if (latency > 100) failures.push('run ' + run + ' page ' + page + ' ' + latency.toFixed(2) + ' ms');
      }
    }
    assert.deepEqual(failures, []);
  });
}
