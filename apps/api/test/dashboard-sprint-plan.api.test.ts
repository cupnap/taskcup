// @dataset-cache
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {seedPerfIssues} from '../src/seed-perf';
import type {TestDataset} from './harness';
import {issueFixture, response} from './issues-fixture';
import {perfProject, perfSources} from './perf-datasets';
import {analyzePerfTables, disablePerfAutoAnalyze} from './perf-stats';
import {captureStatements, explain, isPageStatement, nodes, unboundedPageSorts} from './query-plan-inspection';

const tables = ['issues','query_document_issue_rows','customfield_values','board_sprint_history'] as const;
const field = 'Акт приёмки';
const projectKey = 'FLEET';
const issueCount = 200_000;
const pageSize = 20;
const dataset: TestDataset = {
  name: 'dashboardsprintorder',
  sources: [__filename, ...perfSources],
  async build(pool) {
    await disablePerfAutoAnalyze(pool, tables);
    const {id} = await seedPerfIssues(pool, projectKey, issueCount, {analyze:false});
    const {rows:[sprint]} = await pool.query<{id:string}>(`
      INSERT INTO board_sprints(project_id,board_id,name,status,started_at)
      SELECT $1,id,'Приёмка: вторая смена','active',statement_timestamp() FROM boards
      WHERE project_id=$1 AND kind='scrum' RETURNING id`, [id]);
    const {rows:[definition]} = await pool.query<{id:string}>(`
      INSERT INTO customfield_definitions(owner_project_id, name, kind) VALUES ($1,$2,'text') RETURNING id`, [id,field]);
    await pool.query(`
      INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at)
      SELECT $2,id,statement_timestamp() FROM issues WHERE project_id=$1 AND number%7<3`, [id,sprint!.id]);
    await pool.query(`
      INSERT INTO customfield_values(issue_id,field_id,value,text_value)
      SELECT i.id,$2,to_jsonb(a.note),a.note FROM issues i CROSS JOIN LATERAL
        (SELECT CASE WHEN i.number%3=0 THEN 'Накладная № ' ELSE 'Акт № ' END || i.number AS note) a
      WHERE i.project_id=$1 AND i.number%11<>0`, [id,definition!.id]);
  },
};

test('a shared dashboard finds the ordered page and exact total for a sprint text filter', async t => {
  const f = await issueFixture(t,undefined,dataset);
  const {pool} = f.db;
  const project = await perfProject(pool,projectKey);
  await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'viewer')", [project.id,f.admin.id,f.viewer.id]);
  await pool.query(`INSERT INTO projects(key,name,lead_id)
    SELECT 'LOT'||n,'Площадка № '||n,$1 FROM generate_series(1,320) n`, [f.outsider.id]);
  const q = 'project = '+projectKey+' AND "'+field+'" ~ "накладная" AND sprint IN openSprints() ORDER BY issueNumber DESC';
  const filter = await response<{id:string}>(await f.request(f.admin, '/query/filters', 'POST',
    {name:'Акты открытой смены',q,share:{kind:'all'}}), 201);
  const widget = {id:randomUUID(),kind:'results',column:0,fields:['key','title','status'],pageSize,
    source:{kind:'filter',id:filter.id}};
  const dashboard = await response<{id:string}>(await f.request(f.admin,'/dashboards','POST',
    {name:'Приёмка вагонов',share:{kind:'all'},widgets:[widget]}), 201);
  const endpoint = '/dashboards/'+dashboard.id+'/widgets/'+widget.id;
  const {rows:[expected]} = await pool.query<{total:number; keys:string[]}>(`
    SELECT count(*)::int AS total,(array_agg($2 || '-' || number ORDER BY number DESC))[:20] AS keys
    FROM issues WHERE project_id=$1 AND number%7<3 AND number%3=0 AND number%11<>0`, [project.id,projectKey]);
  const capture = captureStatements(t);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,tables);
    await t.test(mode, async () => {
      const {result,statements} = await capture(() => f.request(f.viewer,endpoint));
      const body = await response<{rows:{key:string;status:string}[];total:number}>(result,200);
      assert.equal(body.total,expected!.total);
      assert.deepEqual(body.rows.map(({key}) => key),expected!.keys);
      assert.ok(body.rows.every(({status}) => status));
      assert.ok(statements.length <= 30, 'bounded database statement count');
      const plans = await explain(pool,statements,true);
      const page = plans.find(({statement}) => isPageStatement(statement.sql));
      assert.ok(page, 'the dashboard uses the indexed TQL page path');
      const scanned = plans.flatMap(({plan}) => [...nodes(plan)]).filter(node => node['Actual Loops'] &&
        node['Node Type'] === 'Seq Scan' && tables.some(name => name === node['Relation Name']));
      assert.deepEqual(scanned.map(node => node['Relation Name']),[]);
      assert.ok([...nodes(page.plan)].some(node => node['Index Name'] && node['Actual Loops']));
      const projectRows = [...nodes(page.plan)].filter(node => node['Relation Name']==='projects').reduce((total,node) =>
        total+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??0),0);
      t.diagnostic(mode+' dashboard page project rows='+projectRows);
      assert.ok(projectRows<=32,'sprint permissions must use the requested project');
      assert.deepEqual(unboundedPageSorts(page.plan,issueCount,pageSize).map(node => node['Sort Key']),[]);
    });
  }
});
