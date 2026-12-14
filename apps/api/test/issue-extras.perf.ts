import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BoardSummary, Issue, Page} from '@taskcup/shared';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const tables = ['issues', 'issue_properties', 'issue_remote_links', 'issue_votes', 'issue_watchers', 'query_documents'];
const projectKey = 'FREIGHT';
const total = 200_000;
const dataset: TestDataset = {
  name: 'issueextras200k',
  sources: [__filename, ...perfSources],
  async build(db) {
    await disablePerfAutoAnalyze(db, tables);
    const {id} = await seedPerfIssues(db, projectKey, total, {analyze: false});
    await db.query(`UPDATE issues SET environment='Сбой терминала по ночам на Fedora',
      start_date=date '2027-03-01' + number%21, flagged=number%214=0
      WHERE project_id=$1 AND number%107=0`, [id]);
    await db.query(`INSERT INTO issue_properties(issue_id,key,value)
      SELECT id,'receiving',jsonb_build_object('dock',jsonb_build_object('gates',(number%313)))
      FROM issues WHERE project_id=$1 AND number%22=0`, [id]);
    await db.query(`INSERT INTO issue_remote_links(issue_id,global_id,data)
      SELECT id,'carrier-manifest',jsonb_build_object('object',jsonb_build_object(
        'url','https://carrier.example.test/manifests/'||number,'title','Накладная '||number))
      FROM issues WHERE project_id=$1 AND number%211=0`, [id]);
    await db.query(`UPDATE issues i SET type_id=t.id,epic_color='#6554c0',epic_name='Ночная смена'
      FROM issue_types t WHERE i.project_id=$1 AND i.number=200000 AND t.project_id=$1 AND t.epic`, [id]);
    await db.query(`UPDATE issues SET parent_id=(SELECT id FROM issues WHERE project_id=$1 AND number=200000)
      WHERE project_id=$1 AND number<=5000`, [id]);
  },
};

for (const mode of perfStatsModes()) {
  test('pages and search meet HTTP p95 budgets at 200,000 issues (' + mode + ')', async (t) => {
    const {db, request, admin, viewer} = await issueFixture(t, undefined, dataset);
    const project = await perfProject(db.pool, projectKey);
    await db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'viewer')",
      [project.id, admin.id, viewer.id]);
    assert.equal(project.lastNumber, total);
    // Each membership row updates its issue counter: the seed exceeds the request and statement limits on a loaded machine.
    await maintenanceTransaction(db.pool, async client => {
      await client.query('SET LOCAL statement_timeout=0');
      await client.query(`INSERT INTO issue_votes(issue_id,user_id)
        SELECT id,$2 FROM issues WHERE project_id=$1 AND number%97=0`, [project.id, admin.id]);
      await client.query(`INSERT INTO issue_watchers(issue_id,user_id)
        SELECT id,$2 FROM issues WHERE project_id=$1 AND number%23=0`, [project.id, admin.id]);
    });
    await analyzePerfTables(db.pool, mode, tables);
    const prefix = '/projects/' + project.id;
    const board = await response<BoardSummary>(await request(admin, prefix + '/boards', 'POST', {
      name: 'Поток складских накладных', kind: 'kanban',
    }), 201);
    const query = (q: string) => '/query/search?' + new URLSearchParams({q, limit: '50'});
    const checks = [
      {name: 'issue list', path: prefix + '/issues?limit=50', budget: 300},
      {name: 'issue card with 5,000 children', path: '/issues/FREIGHT-200000', budget: 100},
      {name: 'Kanban cards', path: '/boards/' + board.id + '/cards?limit=50', budget: 300},
      {name: 'start date', path: query('startDate >= "2027-03-17" ORDER BY startDate'), budget: 300},
      {name: 'environment', path: query('text ~ "терминала по ночам"'), budget: 300},
      {name: 'entity property', path: query('issue.property[receiving].dock.gates >= 290 ORDER BY key'), budget: 300},
      {name: 'remote links', path: query('issue IN issuesWithRemoteLinksByGlobalId("carrier-manifest")'), budget: 300},
      {name: 'sort only by property', path: query('ORDER BY issue.property[receiving].dock.gates'), budget: 300, unindexed: true},
      {name: 'property != (negated)', path: query('issue.property[receiving].dock.gates != 5 ORDER BY key'), budget: 300},
      {name: 'property text ~', path: query('issue.property[receiving].dock.gates ~ "abc" OR priority IS NOT EMPTY'), budget: 300, unindexed: true},
      {name: 'ORDER BY votes', path: query('ORDER BY votes DESC'), budget: 300},
      {name: 'votes >= 0 ORDER BY watchers', path: query('votes >= 0 ORDER BY watchers DESC'), budget: 300},
      {name: 'flagged', path: query('flagged = Impediment'), budget: 300},
      {name: 'voter != unknown name', path: query('voter != "Никто" ORDER BY key'), budget: 300},
      {name: 'voter != known name', path: query('voter != "Архивариус Декораций" ORDER BY key'), budget: 300},
      {name: 'watcher = known name', path: query('watcher = "Архивариус Декораций" ORDER BY watchers DESC'), budget: 300},
      {name: 'ORDER BY Epic Name', path: query('ORDER BY "Epic Name" DESC, startDate DESC'), budget: 300},
    ];
    for (let run = 1; run <= 3; run++) {
      await t.test('run ' + run, async (runTest) => {
        const timings = checks.map(() => [] as number[]);
        for (let sample = 0; sample < 24; sample++) {
          for (const [index, check] of checks.entries()) {
            const start = performance.now();
            const received = await request(viewer, check.path);
            if (check.unindexed) {
              const {error} = await response<{error: {code: string; message: string}}>(received, 400);
              assert.equal(error.code, 'TQL_INVALID');
              assert.match(error.message, /индекс|index/i);
            } else {
              const result = await response<Issue | Page<Issue>>(received, 200);
              if ('items' in result) assert.equal(result.items.length, 50, check.name);
              else assert.equal((result.extensions?.childProgress as {total: number} | undefined)?.total, 5000);
            }
            if (sample >= 4) timings[index]!.push(performance.now() - start);
          }
        }
        const measurements = checks.map(({name, budget}, index) => {
          const samples = timings[index]!.sort((a, b) => a - b);
          return {name, budget, p95: samples[Math.ceil(samples.length * 0.95) - 1]!};
        });
        runTest.diagnostic(measurements.map(({name, p95}) => name + ' ' + p95.toFixed(2) + ' ms').join(', '));
        for (const {name, p95, budget} of measurements) assert.ok(p95 < budget, name + ' p95 exceeded the budget: ' + p95);
      });
    }
  });
}
