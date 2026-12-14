import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {BulkTask, CustomFieldDefinition, Issue} from '@taskcup/shared';
import {Client} from 'pg';
import {maintenanceTransaction} from '../src/core/transaction-settings';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture, response} from './issues-fixture';
import {until} from './fixtures/webhooks';
import {seedPool} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';

// Without statistics after a bulk insert, the partial indexes of live issues look empty, and a point read
// that joins the visible issues can scan a whole project through one of them instead of the primary key.
// Every read below must touch at most a few issue rows per statement. Add each new point read here.
const issueCount = 200_000;
const rowLimit = 200;
const pointReads = (key: string) => [
  {name: 'issue card', path: '/issues/' + key},
  {name: 'issue transitions', path: '/issues/' + key + '/transitions'},
  {name: 'issue links', path: '/issues/' + key + '/links'},
];

type PlanNode = {'Relation Name'?: string; 'Index Name'?: string; Alias?: string; 'Actual Rows'?: number; 'Actual Loops'?: number;
  'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; 'Node Type': string; Plans?: PlanNode[]};

function scansOf(node: PlanNode, relations: readonly string[]): {rows: number; scan: string; alias?: string}[] {
  const children = (node.Plans ?? []).flatMap(child => scansOf(child,relations));
  if (!node['Relation Name'] || !relations.includes(node['Relation Name'])) return children;
  const rows = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) +
    (node['Rows Removed by Index Recheck'] ?? 0)) * (node['Actual Loops'] ?? 1);
  return [{rows,scan:node['Index Name'] ?? node['Node Type'],alias:node.Alias}, ...children];
}

test('point reads of one issue stay on its own rows with stale and fresh statistics', async t => {
  const f = await issueFixture(t);
  const {pool} = f.db;
  const tables = ['issues', 'issue_links','customfield_values','projects'];
  await disablePerfAutoAnalyze(pool, tables);
  const seed = seedPool();
  const project = await seedPerfIssues(seed, 'POINT', issueCount, {analyze: false}).finally(() => seed.end());
  await pool.query("INSERT INTO project_members VALUES($1,$2,'viewer'),($1,$3,'admin')", [project.id, f.viewer.id,f.admin.id]);
  const hidden = await f.project('DEPOT',f.outsider);
  await pool.query(`INSERT INTO projects(key,name,lead_id)
    SELECT 'DEP' || n,'Складской терминал № ' || n,$1 FROM generate_series(1,320) n`, [f.outsider.id]);
  const {id: field} = await response<CustomFieldDefinition>(await f.request(f.admin,`/projects/${project.id}/custom-fields`,
    'POST',{name:'Связанный склад',kind:'project'}), 201);
  await maintenanceTransaction(pool,client=>client.query(`INSERT INTO customfield_values(issue_id,field_id,value,text_value)
    SELECT i.id,$2,to_jsonb(ref.id),ref.id
    FROM issues i CROSS JOIN LATERAL (SELECT (CASE WHEN i.number%5=0 THEN $1::uuid ELSE $3::uuid END)::text AS id) ref
    WHERE i.project_id=$1 AND i.number%4=0`,[project.id,field,hidden.id]));
  await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    SELECT a.id,b.id,'blocks' FROM issues a JOIN issues b ON b.project_id=a.project_id AND b.number=a.number+1
    WHERE a.project_id=$1 AND a.number IN (9000,15000)`, [project.id]);

  const statements: {text: string; values: unknown[]}[] = [];
  const query = Client.prototype.query;
  let recording = false;
  Client.prototype.query = function (this: Client, ...args: unknown[]) {
    const [config, values] = args as [string | {text?: string; values?: unknown[]}, unknown[] | undefined];
    const text = typeof config === 'string' ? config : config?.text;
    if (recording && text && /^\s*(SELECT|WITH)\b/i.test(text) && /\b(issues|issue_links|customfield_values)\b/.test(text))
      statements.push({text, values: (typeof config === 'string' ? values : config.values) ?? values ?? []});
    return (query as (...rest: unknown[]) => unknown).apply(this, args);
  } as typeof query;
  t.after(() => { Client.prototype.query = query; });

  const failures: string[] = [];
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,tables);
    for (const {name, path} of pointReads('POINT-15000')) {
      statements.length = 0;
      recording = true;
      const body = await response<Issue>(await f.request(f.viewer, path), 200);
      recording = false;
      if (name === 'issue card') assert.deepEqual(body.extensions?.customFields,{[field]:project.id});
      assert.ok(statements.length > 0 && statements.length <= 20, `${mode} ${name} used ${statements.length} issue queries`);
      const indexes = new Set<string>();
      for (const {text, values} of statements) {
        const {rows: [plan]} = await pool.query<{'QUERY PLAN': [{Plan: PlanNode}]}>('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + text, values);
        const nodes = scansOf(plan!['QUERY PLAN'][0]!.Plan,['issues','customfield_values']);
        const rows = nodes.reduce((sum,node) => sum + node.rows,0);
        const scans = nodes.map(node => node.scan);
        scans.forEach(scan => indexes.add(scan));
        if (rows > rowLimit || scans.includes('Seq Scan'))
          failures.push(`${mode} ${name}: ${rows} issue rows through ${[...new Set(scans)].join(', ')} in ${text.replace(/\s+/g, ' ').slice(0, 160)}`);
        if (text.includes('WITH selected_issues AS MATERIALIZED')) {
          const projects = scansOf(plan!['QUERY PLAN'][0]!.Plan,['projects']);
          const projectRows = projects.reduce((sum,node) => sum + node.rows,0);
          if (projectRows > 32 || projects.some(({rows,scan}) => rows && scan === 'Seq Scan'))
            failures.push(`${mode} ${name}: point visibility read ${projectRows} project rows via ${JSON.stringify(projects)}`);
        }
      }
      assert.ok(indexes.has('issues_pkey'), `${mode} ${name} did not use the issue ID index`);
      t.diagnostic(`${mode} ${name}: ${statements.length} queries; scans ${[...indexes].join(', ')}`);
    }

    const target = await response<Issue>(await f.request(f.admin, '/issues/POINT-15001'), 200);
    statements.length = 0;
    recording = true;
    const title = 'Сверить накладную рейса № ' + (mode === 'stale' ? '73452' : '73587');
    const {id} = await response<BulkTask>(await f.request(f.admin, '/bulk/tasks', 'POST', {
      selection: {issues: [target.id]}, operation: {kind: 'edit', fields: {title}}, notify: true,
    }), 202);
    await until(async () => {
      const {rows:[task]} = await pool.query<{state: string}>('SELECT state FROM bulk_tasks WHERE id=$1', [id]);
      return task?.state === 'completed' || undefined;
    }, 'Notifying bulk edit was not completed');
    recording = false;
    const writes = statements.filter(({values}) => values.includes(target.id));
    const projections = writes.filter(({text}) => text.includes('AS "descriptionDoc"')).length;
    if (projections !== 1) failures.push(`${mode} bulk edit: ${projections} full work-item reads for one write`);
    assert.ok(writes.length <= 8, `${mode} bulk edit used ${writes.length} point reads`);
    for (const {text, values} of writes) {
      const {rows: [plan]} = await pool.query<{'QUERY PLAN': [{Plan: PlanNode}]}>('EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ' + text, values);
      const issues = scansOf(plan!['QUERY PLAN'][0]!.Plan, ['issues']);
      const pointIndex = (scan: string) => scan === 'issues_pkey' || scan === 'issues_project_id_id_key';
      if (!issues.length || issues.some(({scan, rows}) => !pointIndex(scan) || rows > 1))
        failures.push(`${mode} bulk edit: ${JSON.stringify(issues)} for ${text.replace(/\s+/g,' ').slice(0,160)}`);
    }
    const done = await response<BulkTask>(await f.request(f.admin, '/bulk/tasks/' + id), 200);
    assert.equal(done.succeeded, 1);
    assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + target.key), 200)).title, title);
    t.diagnostic(`${mode} bulk edit: ${writes.length} point reads, ${projections} full work-item reads`);
  }
  assert.deepEqual(failures, []);
});
