import assert from 'node:assert/strict';
import { test } from 'node:test';
import type {Board, BoardIssue, Issue, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {crossProjectQueryDataset} from './query-plan-dataset';
import {captureStatements, explain, isPageStatement, nodes, sharedBlocks} from './query-plan-inspection';

test('Quoted projects in composed board pages check permissions only for matching projects', async t => {
  const f = await issueFixture(t, undefined, crossProjectQueryDataset);
  const {pool} = f.db;
  const tables = ['projects','project_keys','issues'];
  await disablePerfAutoAnalyze(pool,tables);
  const second = await f.project('DEPOT');
  await pool.query(`
    INSERT INTO projects(key,name,lead_id)
    SELECT 'LOT' || n,'Площадка № ' || n,$1 FROM generate_series(1,320) n`,[f.outsider.id]);
  await pool.query(`INSERT INTO project_members SELECT id,$1,'viewer' FROM projects WHERE id=ANY($2::uuid[])`,
    [f.viewer.id,[second.id]]);
  const title = 'Маркировка груза';
  const first = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}),201);
  const other = await response<Issue>(await f.request(f.admin, '/projects/' + second.id + '/issues', 'POST', {title}),201);
  const restricted = await f.project('SECRET');
  await response<Issue>(await f.request(f.admin, '/projects/' + restricted.id + '/issues', 'POST', {title}),201);
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Маркировка на складах',q:'project IN ("SHIP","DEPOT") AND summary ~ "маркировку"',share:{kind:'all'},
  }),201);
  const scrum = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Отгрузки с маркировкой',kind:'scrum',filterId,
  }),201);
  const kanban = await response<Board>(await f.request(f.admin,'/projects/' + f.main.id + '/boards','POST',{
    name:'Проверка маркировки на складах',kind:'kanban',filterId,
  }),201);
  const column = kanban.columns.find(({statusIds}) => statusIds.includes(first.status.id));
  assert.ok(column);
  const pages = [
    ['Scrum backlog',scrum.id + '/cards?view=backlog&limit=10'],
    ['Kanban column',kanban.id + '/cards?columnId=' + column.id + '&limit=10'],
  ] as const;
  const capture = captureStatements(t);
  const wanted = [first.key,other.key].sort();
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,tables);
    for (const [name,path] of pages) await t.test(mode + ' ' + name, async () => {
      const {result,statements} = await capture(() => f.request(f.viewer,'/boards/' + path));
      const page = await response<Page<BoardIssue>>(result,200);
      assert.deepEqual(page.items.map(({key}) => key).sort(),wanted);
      const plans = await explain(pool,statements,true,sql => isPageStatement(sql) || sql.startsWith('SELECT hit.id\n'));
      const prefilter = plans.find(({statement}) => statement.sql.startsWith('SELECT hit.id\n'));
      const textPlan = prefilter ? [...nodes(prefilter.plan)] : [];
      assert.ok(textPlan.some(node => node['Index Name'] === 'query_documents_terms'), mode + ' text candidate plan: ' +
        JSON.stringify(textPlan.map(node => [node['Node Type'],node['Relation Name'],node['Index Name'],node['Actual Rows']])));
      assert.equal(prefilter?.plan['Actual Rows'],2,mode + ' text candidates include unreadable issues');
      const pagePlans = plans.filter(({statement}) => isPageStatement(statement.sql));
      assert.equal(pagePlans.length,1,mode + ' board scans the rank stream after finding all text hits');
      const {plan} = pagePlans[0]!;
      const entries = [...nodes(plan)];
      const issueRows = entries.filter(node => node['Relation Name'] === 'issues')
        .reduce((sum,node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0),0);
      assert.ok(issueRows <= 20, mode + ' board reads ' + issueRows + ' issue rows');
      const readProjects = (planNodes: typeof entries) => planNodes.filter(node => node['Relation Name'] === 'projects')
        .reduce((sum,node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0),0);
      const catalogue = entries.filter(node => /^CTE (query_projects_|exact_key)/.test(node['Subplan Name'] ?? ''));
      const namedProjects = readProjects(catalogue.flatMap(node => [...nodes(node)]));
      assert.ok(namedProjects <= 12, mode + ' quoted keys visit ' + namedProjects + ' projects');
      const projectRows = readProjects(entries);
      assert.ok(projectRows <= 32, mode + ' board checks unrelated project grants: ' + projectRows + ' ' +
        JSON.stringify(entries.filter(node => node['Relation Name'] === 'projects' && node['Actual Loops'])
          .map(node => [node['Node Type'],node.Alias,node['Index Cond'],node.Filter,node['Actual Rows'],node['Rows Removed by Filter'],node['Actual Loops']])));
      const keyLookups = entries.filter(node => node['Relation Name'] === 'project_keys' && node['Actual Loops']);
      const keyBlocks = keyLookups.reduce((sum,node) => sum + sharedBlocks(node),0);
      assert.ok(keyLookups.length && keyBlocks <= 12, mode + ' key lookups use ' + keyBlocks + ' buffers');
    });
  }
});
