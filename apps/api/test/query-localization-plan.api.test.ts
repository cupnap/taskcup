import assert from 'node:assert/strict';
import {test} from 'node:test';
import {AccessService} from '../src/core';
import {visibleIssues} from '../src/modules/issues';
import {compileTql} from '../src/modules/query/compiler';
import {withTransactionalQueryLocale} from '../src/modules/query/errors';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture} from './issues-fixture';
import {perfSources} from './perf-datasets';
import {disablePerfAutoAnalyze} from './perf-stats';

const tables = ['issues', 'projects', 'users', 'project_members', 'issue_statuses', 'issue_types', 'query_regional_documents'];
const projects = ['FLEET', 'CARGO', 'DEPOT', 'ROUTE'];
const dataset: TestDataset = {
  name: 'regionalqueryplans',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    for (const project of projects)
      await seedPerfIssues(pool, project, 50_000, {analyze: false});
    await pool.query(`
      UPDATE issues SET created_at=now() - (number % 730) * interval '1 day' - (number % 24) * interval '1 hour'
    `);
  },
};

type PlanNode = {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Cond'?: string;
  'Index Name'?: string;
  'Actual Rows'?: number;
  Plans?: PlanNode[];
};
function descend(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(descend)];
}

test('calendar bounds remain index conditions in transactional TQL with stale and fresh statistics', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const actor = {id: f.admin.id, sysadmin: true, sessionId: ''};
  const access = f.app.get(AccessService);
  const membership = await f.db.pool.query(`
    INSERT INTO project_members (project_id,user_id,role)
    SELECT id,$1,'viewer' FROM projects WHERE key=ANY($2::text[])
  `, [actor.id, projects]);
  assert.equal(membership.rowCount, projects.length);
  await f.db.pool.query(`UPDATE users SET sysadmin=true,time_zone='Australia/Lord_Howe',
    regional_formats='{"dateFormat":"locale","hourCycle":"locale","firstDayOfWeek":0}' WHERE id=$1`, [actor.id]);
  for (const statistics of ['stale', 'fresh']) {
    if (statistics === 'fresh') await f.db.pool.query('ANALYZE issues,projects,users,project_members,issue_statuses');
    await f.db.transaction(({client}) => withTransactionalQueryLocale(client, actor, async () => {
      for (const clause of ['created >= startOfWeek()',
        'created >= startOfWeek("-1w") AND created <= endOfWeek("-1w")',
        'created >= startOfDay("-3d") AND created < startOfDay()']) {
        const plan = compileTql(clause, visibleIssues(access, actor), actor.id);
        const {rows: [row]} = await client.query<{'QUERY PLAN': {Plan: PlanNode}[]}>(
          'EXPLAIN (FORMAT JSON) ' + plan.countSql, plan.values);
        const nodes = descend(row!['QUERY PLAN'][0]!.Plan);
        const diagnostics = nodes.filter(node => node['Relation Name'] === 'issues' ||
          node['Index Name']?.startsWith('query_issues_created'))
          .map(({['Node Type']: type, ['Index Name']: index, ['Index Cond']: condition}) => ({type, index, condition}));
        const context = statistics + ' ' + clause + ' ' + JSON.stringify(diagnostics);
        assert.ok(!nodes.some(node => node['Relation Name'] === 'issues' && node['Node Type'] === 'Seq Scan'), context);
        assert.ok(nodes.some(node => node['Index Name']?.startsWith('query_issues_created') &&
          node['Index Cond']?.includes('created_at')), context);
        t.diagnostic(context);
      }
    }));
  }
});

test('regional full-text queries use GIN before issue lookups with stale and fresh statistics', async t => {
  const f = await issueFixture(t, undefined, dataset);
  const actor = {id: f.admin.id, sysadmin: true, sessionId: ''};
  const access = f.app.get(AccessService);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [actor.id]);
  await f.db.pool.query("UPDATE query_index_language SET active='french',requested='french' WHERE singleton");
  for (const project of projects) {
    for (let after = 0; after < 50_000; after += 2000) {
      await f.db.pool.query(`
        INSERT INTO query_regional_documents(configuration,source,source_id,issue_id,terms)
        SELECT 'french',0,i.id,i.id,query_weighted_document('french',i.title,i.description)
        FROM issues i JOIN projects p ON p.id=i.project_id
        WHERE p.key=$1 AND i.number>$2 AND i.number<=$2+2000
      `, [project, after]);
    }
  }
  const {rows: [issue]} = await f.db.pool.query<{id: string}>(`
    SELECT i.id FROM issues i JOIN projects p ON p.id=i.project_id
    WHERE p.key='CARGO' AND i.number=41902`);
  await f.db.pool.query(`
    UPDATE issues SET title='Vérifier les aiguillages de fret',description='Inspection des essieux frigorifiques'
    WHERE id=$1`, [issue!.id]);
  await f.db.pool.query(`
    INSERT INTO issue_comments(issue_id,author_id,body) VALUES($1,$2,'Cartographier les entrepôts frigorifiques')
  `, [issue!.id, actor.id]);
  for (const statistics of ['stale', 'fresh']) {
    if (statistics === 'fresh') await f.db.pool.query('ANALYZE issues,query_regional_documents,issue_comments');
    await f.db.transaction(({client}) => withTransactionalQueryLocale(client, actor, async () => {
      for (const clause of [
        'summary ~ "aiguillage"', 'description ~ "essieu"', 'comment ~ "entrepôt"', 'text ~ "frigorifique"',
        'project = CARGO AND summary ~ "aiguillage" AND status IN ("In Bearbeitung", "To Do") ORDER BY created DESC',
        'project = CARGO AND text ~ "frigorifique" AND type NOT IN ("Epik", "Unteraufgabe") AND priority = "Mittel" ORDER BY created DESC',
        'project = CARGO AND text ~ "frigorifique" AND priority <= "Medium" ORDER BY created DESC',
      ]) {
        const plan = compileTql(clause, visibleIssues(access, actor), actor.id, undefined,
          action => access.accessibleProjects(actor, action));
        const {rows: [row]} = await client.query<{'QUERY PLAN': {Plan: PlanNode}[]}>(
          'EXPLAIN (FORMAT JSON) ' + plan.countSql, plan.values);
        const inspectSort = clause.includes('ORDER BY');
        const explain = inspectSort ? 'EXPLAIN (ANALYZE, TIMING OFF, SUMMARY OFF, FORMAT JSON)' : 'EXPLAIN (FORMAT JSON)';
        const {rows: [page]} = await client.query<{'QUERY PLAN': {Plan: PlanNode}[]}>(
          explain + ' SELECT id FROM (' + (plan.pageSql ?? plan.sql) + ') page ORDER BY sort0 DESC, id LIMIT 40', plan.values);
        const pageNodes = descend(page!['QUERY PLAN'][0]!.Plan);
        const nodes = [...descend(row!['QUERY PLAN'][0]!.Plan), ...pageNodes];
        const scans = nodes.filter(node => /scan/i.test(node['Node Type']));
        const context = statistics + ' ' + clause + ' ' + JSON.stringify(scans.map(node =>
          [node['Node Type'], node['Relation Name'], node['Index Name']]));
        assert.ok(!scans.some(node => ['issues','query_regional_documents'].includes(node['Relation Name'] ?? '') &&
          node['Node Type'] === 'Seq Scan'), context);
        assert.ok(!scans.some(node => node['Index Name'] === 'query_regional_documents_pkey'), context);
        assert.ok(!scans.some(node => node['Index Name']?.startsWith('query_issues_created')), context);
        assert.ok(scans.some(node => node['Relation Name'] === 'issues' && node['Index Cond']?.includes('id =')), context);
        assert.ok(scans.some(node => node['Index Name'] === 'query_regional_document_terms'), context);
        if (inspectSort) {
          const inputs = pageNodes.filter(node => /Sort$/.test(node['Node Type']))
            .flatMap(node => (node.Plans ?? []).map(input => input['Actual Rows'] ?? Infinity));
          assert.ok(inputs.every(rows => rows <= 500), context + ' sort inputs ' + inputs.join(','));
          t.diagnostic('Sort inputs: ' + inputs.join(','));
        }
        t.diagnostic(context);
      }
    }));
  }
});
