import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueMention, Page} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {seedPool} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

type Plan = {'Node Type':string; 'Relation Name'?:string; 'Index Name'?:string;
  'Index Cond'?:string; Filter?:string; Plans?:Plan[]};

function scans(plan: Plan): Plan[] {
  return [plan, ...(plan.Plans ?? []).flatMap(scans)];
}

test('mention candidates read the issue by primary key and check grants only in its project before and after ANALYZE', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const tables = ['issues', 'projects', 'permission_levels', 'permission_rules', 'users'];
  await disablePerfAutoAnalyze(pool, tables);
  const seed = seedPool();
  try {
    for (const key of ['CARGO', 'HARBOR', 'ROUTES', 'TRAINS'])
      await seedPerfIssues(seed, key, 50_000, {analyze:false});
  } finally { await seed.end(); }
  await pool.query(`INSERT INTO projects(key,name,lead_id)
    SELECT 'DEPOT'||n, 'Региональный терминал '||n, $1 FROM generate_series(1,80) n`, [f.outsider.id]);
  await pool.query(`INSERT INTO users(email,name)
    SELECT 'dispatcher-'||n||'@example.test', 'Диспетчер смены '||n FROM generate_series(1,160) n`);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Уточнить маршрут к северному терминалу'}), 201);
  const path = '/issues/' + issue.key + '/mentions?q=' + encodeURIComponent('Карандашей') + '&includeTeams=true';
  const candidates = await f.app.get(AccessService).issuePeople({projectId:f.main.id, issueId:issue.id});
  for (const statistics of ['stale','fresh']) {
    if (statistics === 'fresh') await pool.query('ANALYZE ' + tables.join(', '));
    const {rows:[result]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(
      `EXPLAIN (FORMAT JSON) SELECT * FROM (${candidates.sql}) people`, candidates.values);
    const nodes = scans(result!['QUERY PLAN'][0].Plan);
    const issueScans = nodes.filter(node => node['Relation Name'] === 'issues');
    assert.ok(issueScans.length > 0 && issueScans.every(node =>
      node['Index Name'] === 'issues_pkey' && node['Index Cond']?.includes(issue.id)),
    `${statistics}: expected an issue primary-key lookup, got ${JSON.stringify(issueScans)}`);
    const projectScans = nodes.filter(node => node['Relation Name'] === 'projects');
    assert.ok(projectScans.length > 0 && projectScans.every(node =>
      (node['Index Cond'] ?? node.Filter)?.includes(f.main.id)),
    `${statistics}: mention grants read unrelated projects: ${JSON.stringify(projectScans)}`);
    console.log(`${statistics}: issue primary key and project-scoped grants`);
    const page = await response<Page<IssueMention>>(await f.request(f.admin, path), 200);
    assert.deepEqual(page.items, [{id:f.member.id, name:'Ведущий Карандашей'}]);
  }
});
