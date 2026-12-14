// @dataset-cache
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {BurnupReport,Issue,SavedReportData,TimeTrackingReport,UserWorkloadReport} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables} from './perf-stats';
import {crossProjectQueryDataset, planTables} from './query-plan-dataset';
import {captureStatements, explain, isPageStatement, isSearchStatement, nodes, unboundedPageSorts} from './query-plan-inspection';
import {perfProject} from './perf-datasets';

test('A quick-filtered sprint report checks grants only for the board project', async t => {
  const f = await issueFixture(t, undefined, crossProjectQueryDataset);
  const {pool} = f.db;
  const {rows:[board]} = await pool.query<{id:string}>(`SELECT id FROM boards WHERE project_id=$1`,[f.main.id]);
  const quick = [
    {id:randomUUID(), name:'Проверка комплектации',q:'labels = "склад"'},
    {id:randomUUID(), name:'Готовые накладные',q:'labels = "маршрут"'},
  ];
  await pool.query('UPDATE boards SET quick_filters=$2 WHERE id=$1',[board!.id,JSON.stringify(quick)]);
  await pool.query(`INSERT INTO projects(key,name,lead_id)
    SELECT 'LOT' || n,'Площадка № ' || n,$1 FROM generate_series(1,320) n`,[f.outsider.id]);
  const {rows:[sprint]} = await pool.query<{id:string}>(`INSERT INTO board_sprints(
    board_id,project_id,name,status,started_at,completed_at,start_date,end_date,created_at
  ) VALUES($1,$2,'Перевозка оборудования','completed','2026-03-03T08:00:00Z','2026-03-03T18:00:00Z',
    '2026-03-03','2026-03-03','2026-03-02T08:00:00Z')
    RETURNING id`,[board!.id,f.main.id]);
  for (const [title,labels,points] of [
    ['Проверить накладную',['склад','маршрут'],5],['Собрать пустые контейнеры',['склад'],8],
  ] as const) {
    const item = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title,labels}),201);
    await pool.query(`UPDATE issues SET created_at='2026-03-02T09:00:00Z' WHERE id=$1`,[item.id]);
    await pool.query(`INSERT INTO board_sprint_history(sprint_id,issue_id,entered_at,left_at,start_points,end_points,exit_outcome,done_at_exit,subtask)
      VALUES($1,$2,'2026-03-03T08:00:00Z','2026-03-03T18:00:00Z',$3,$3,'done_at_completion',true,false)`,[sprint!.id,item.id,points]);
  }
  const url = '/boards/' + board!.id + '/reports?kind=burnup&sprintId=' + sprint!.id + quick.map(({id}) => '&quickFilterId=' + id).join('');
  const record = captureStatements(t);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,[...planTables,'projects','board_sprint_history']);
    const {result,statements} = await record(() => f.request(f.viewer,url));
    const report = await response<BurnupReport>(result,200);
    assert.ok(report.points.some(point => point.scope === 5));
    const plans = await explain(pool,statements,true,sql => sql.includes('FROM board_sprint_history h JOIN visible'));
    assert.equal(plans.length,1);
    const entries = [...nodes(plans[0]!.plan)];
    const projectRows = entries.filter(node => node['Relation Name'] === 'projects')
      .reduce((sum,node) => sum + ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0)) * (node['Actual Loops'] ?? 0),0);
    assert.ok(projectRows <= 16, mode + ' report reads ' + projectRows + ' project rows');
    assert.ok(!entries.some(node => node['Node Type'] === 'Seq Scan' && node['Relation Name'] === 'issues' && node['Actual Loops']),
      mode + ' report scans the issues table');
  }
});

test('Time tracking checks permissions only for projects represented on the report page', async t => {
  const f = await issueFixture(t,undefined,crossProjectQueryDataset);
  const {pool} = f.db;
  // A few hundred projects fit in a handful of pages, where a full read is as
  // cheap as a lookup. The unrelated set must be large enough to tell them apart.
  await pool.query(`
    INSERT INTO projects(key,name,lead_id)
    SELECT 'LOT'||n,'Площадка № '||n,$1 FROM generate_series(1,3000) n`, [f.outsider.id]);
  const {rows:[board]} = await pool.query<{id:string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'Проверить пломбы вагона', assigneeId:f.member.id, extensions:{originalEstimate:'5h'},
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/worklogs','POST',{
    seconds:5400, startedAt:'2026-03-03T08:00:00Z', comment:'Сверены номера пломб',
  }),201);
  const record = captureStatements(t);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,[...planTables,'projects','worklog_subtask_totals']);
    await t.test(mode, async () => {
      const {result,statements} = await record(() => f.request(f.viewer,'/boards/'+board!.id+'/reports?kind=timeTracking'));
      const report = await response<TimeTrackingReport>(result,200);
      assert.equal(report.items.find(item => item.id===issue.id)?.timeSpent,5400);
      assert.ok(statements.length<=30,'bounded report statement count');
      const plans = await explain(pool,statements,true,sql => sql.includes(' AS "aggregateTimeSpent"'));
      assert.equal(plans.length,1);
      const entries = [...nodes(plans[0]!.plan)].filter(node => node['Actual Loops']);
      const projectRows = entries.filter(node => node['Relation Name']==='projects').reduce((total,node) =>
        total+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??0),0);
      t.diagnostic(mode+' report page project rows='+projectRows);
      assert.ok(projectRows<=16,'the time calculation must not check unrelated projects');
      assert.ok(entries.some(node => node['Relation Name']==='issues' && node['Index Name'] &&
        /\bid = (?:page\.id|\(unnest\()/.test(node['Index Cond']??'') && node['Actual Rows']===1));
      assert.ok(!entries.some(node => node['Node Type']==='Seq Scan' && node['Relation Name']==='issues'));
    });
    await t.test(mode+' report totals and workload', async () => {
      const path = '/boards/'+board!.id+'/reports?kind=';
      const time = await record(() => f.request(f.viewer,path+'timeTracking'));
      const timeReport = await response<TimeTrackingReport>(time.result,200);
      assert.equal(timeReport.totals.timeSpent,5400);
      const workload = await record(() => f.request(f.viewer,path+'userWorkload&userId='+f.member.id));
      const assignments = await response<UserWorkloadReport>(workload.result,200);
      assert.deepEqual(assignments.items.map(({id,count,remainingEstimate}) => [id,count,remainingEstimate]),
        [[f.main.id,1,12600]]);
      assert.ok(time.statements.length<=30 && workload.statements.length<=20,'bounded report statement count');
      const plans = await explain(pool,[...time.statements,...workload.statements],true,
        sql => sql.includes(' AS "timeSpent" FROM (SELECT i.id,i.project_id,i.status_id,i.number') ||
          sql.includes(' AS "totalRemaining" FROM (') || sql.startsWith('SELECT DISTINCT project_id FROM ('));
      assert.equal(plans.length,3);
      const assignee = plans.find(({statement}) => statement.sql.startsWith('SELECT DISTINCT project_id FROM ('));
      const candidateScans = [...nodes(assignee!.plan)].filter(node => node['Actual Loops'] &&
        (node['Relation Name']==='issues' || node['Index Name']));
      t.diagnostic(mode+' assignee scans='+JSON.stringify(candidateScans.map(node =>
        [node['Node Type'],node['Index Name'],node['Index Cond'],node['Actual Rows'],node['Rows Removed by Filter']],
      )));
      for (const {plan} of plans) {
        const reads = [...nodes(plan)].filter(node => node['Actual Loops']);
        const projects = reads.filter(node => node['Relation Name']==='projects');
        const projectRows = projects.reduce((total,node) =>
          total+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??0),0);
        t.diagnostic(mode+' aggregate project rows='+projectRows+' '+JSON.stringify(
          projects.map(node => [node['Node Type'], node['Alias'], node['Index Name'], node['Actual Rows']]),
        ));
        assert.ok(projectRows<=16,'the aggregate must check only candidate projects');
        assert.ok(!reads.some(node => node['Node Type']==='Seq Scan' && node['Relation Name']==='issues'));
      }
      assert.ok(candidateScans.some(node => node['Index Name']==='query_current_assignee' && node['Index Cond']?.includes('assignee_id')));
    });
  }
});

test('a saved report pages within its project while resolving the shared filter across projects', async t => {
  const f = await issueFixture(t,undefined,crossProjectQueryDataset);
  const {pool} = f.db;
  const north = await perfProject(pool,'NORTH');
  const south = await perfProject(pool,'SOUTH');
  await pool.query("INSERT INTO project_members VALUES ($1,$3,'admin'),($1,$4,'viewer'),($2,$3,'admin'),($2,$4,'viewer')",
    [north.id,south.id,f.admin.id,f.viewer.id]);
  await pool.query(`
    INSERT INTO projects(key,name,lead_id)
    SELECT 'LOT'||n,'Площадка № '||n,$1 FROM generate_series(1,320) n`, [f.outsider.id]);
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Накладные двух терминалов',q:'project IN (NORTH, SOUTH) ORDER BY issueNumber DESC',share:{kind:'all'},
  }),201);
  const path = '/projects/'+north.id+'/reports/saved';
  const report = await response<{id:string}>(await f.request(f.admin,path,'POST',{
    name:'Текущая приёмка северного терминала',layout:{widgets:[{
      id:randomUUID(),name:'Последние накладные',kind:'results',width:'full',pageSize:10,source:{kind:'filter',id:filter.id},
    }]},
  }),201);
  const record = captureStatements(t);
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,[...planTables,'projects']);
    await t.test(mode, async () => {
      const {result,statements} = await record(() => f.request(f.viewer,path+'/'+report.id+'/data'));
      const data = await response<SavedReportData>(result,200);
      assert.equal(data.widgets[0]?.data.total,north.lastNumber);
      assert.deepEqual(data.widgets[0]?.data.rows.map(row => row.key),
        Array.from({length:10},(_,i) => 'NORTH-'+(north.lastNumber-i)));
      assert.ok(statements.length<=40,'bounded report statement count');
      const plans = await explain(pool,statements,true,isSearchStatement);
      const page = plans.find(({statement}) => isPageStatement(statement.sql));
      assert.ok(page,'the saved report uses the indexed TQL page path');
      assert.ok([...nodes(page.plan)].some(node => node['Index Name'] && node['Actual Loops']));
      assert.deepEqual(unboundedPageSorts(page.plan,north.lastNumber,10).map(node => node['Sort Key']),[]);
      const reads = plans.flatMap(({plan}) => [...nodes(plan)]).filter(node => node['Actual Loops']);
      assert.ok(!reads.some(node => node['Node Type']==='Seq Scan' &&
        ['issues','query_document_issue_rows'].includes(node['Relation Name']??'')));
      const projectRows = reads.filter(node => node['Relation Name']==='projects').reduce((total,node) =>
        total+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??0),0);
      assert.ok(projectRows<=24, mode+' report page and count read '+projectRows+' project rows');
    });
  }
});
