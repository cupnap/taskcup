import assert from 'node:assert/strict';
import {test} from 'node:test';
import {resolve} from 'node:path';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {businessQueryCounts, businessQueryTables, businessQueryValues, seedBusinessQueryFields} from './business-query-perf-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const key = 'MIXD';
const size = 200_000;
const tables = ['issues', 'users', 'project_members', 'query_document_issue_rows', ...businessQueryTables];
const dataset: TestDataset = {
  name: 'business200k',
  sources: [__filename, resolve(__dirname, 'business-query-perf-fixture.ts'), ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    await seedBusinessQueryFields(pool, await seedPerfIssues(pool, key, size, {analyze: false}));
  },
};
function p95(samples: number[]) {
  return [...samples].sort((a, b) => a-b)[Math.ceil(samples.length*.95)-1]!;
}

for (const mode of perfStatsModes()) {
  test('Heterogeneous business TQL and approval cards on 200,000 work items (' + mode + ')', {timeout: 600_000}, async t => {
    const f = await issueFixture(t, undefined, dataset);
    const project = await perfProject(f.db.pool, key);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [project.id, f.member.id]);
    const counts = await businessQueryCounts(f.db.pool, project.id);
    const {rows: [person]} = await f.db.pool.query<{id: string}>("SELECT id FROM users WHERE name='Согласующий 17'");
    const approver = JSON.stringify(person!.id);
    const c = counts.category;
    const g = counts.goals;
    const s = counts.approvalStatus;
    const a = counts.approver;
    const cases = [
      {clause: 'issueCategory = "Финансы" ORDER BY issueCategory', count: c.selected},
      {clause: 'issueCategory != "Закупки" ORDER BY issueCategory DESC', count: c.alternate},
      {clause: 'issueCategory IN ("Склад","Найм") ORDER BY key', count: c.named},
      {clause: 'issueCategory IS EMPTY', count: c.empty},
      {clause: 'goals = "Цель 7" ORDER BY goals', count: g.selected},
      {clause: 'goals != "Цель 3" ORDER BY goals DESC', count: g.alternate},
      {clause: 'goals IS EMPTY ORDER BY goals', count: g.empty},
      {clause: 'approvalStatus = pending ORDER BY approvalStatus', count: s.selected},
      {clause: 'approvalStatus != approved ORDER BY approver', count: s.alternate},
      {clause: 'approver = ' + approver + ' ORDER BY approver DESC', count: a.selected},
      {clause: 'approver != ' + approver, count: a.alternate},
      {clause: 'approver IS EMPTY ORDER BY approvalStatus', count: a.empty},
      {clause: 'approvalStatus != declined AND approver IN (' + businessQueryValues.approver.map(name => JSON.stringify(name)).join(',') +
        ') ORDER BY approvalStatus ASC, approver ASC', count: a.named},
    ];
    assert.equal(s.empty, size / 4);
    assert.ok(c.alternate >= 50_000 && g.alternate >= 50_000 && s.alternate >= 50_000 && a.alternate >= 50_000);
    for (const {count} of cases) assert.ok(count > 0 && count < size);
    await analyzePerfTables(f.db.pool, mode, tables);
    const routes = [
      ...cases.map(({clause, count}) => ({
        path: '/query/search?' + new URLSearchParams({q: 'project = ' + key + ' AND ' + clause}),
        label: clause, budget: 300, count,
      })),
      ...['/issues/' + key + '-199999', '/issues/' + key + '-199999/approvals'].map(path => ({
        path, label: path, budget: 100, count: undefined,
      })),
    ];
    for (const {path, label, budget, count} of routes) {
      await t.test(label, async inner => {
        for (let run=1; run<=3; run++) {
          const samples: number[] = [];
          for (let sample=0; sample<23; sample++) {
            const start = performance.now();
            const page = await response<{count?: number}>(await f.request(f.member, path), 200);
            if (count !== undefined) assert.equal(page.count, count);
            if (sample>=3) samples.push(performance.now()-start);
          }
          const elapsed = p95(samples);
          inner.diagnostic(mode + ' run ' + run + ' p95 ' + elapsed.toFixed(2) + ' ms');
          assert.ok(elapsed<budget, label + ' p95 ' + elapsed.toFixed(2) + ' ms exceeds ' + budget);
        }
      });
    }
  });
}
