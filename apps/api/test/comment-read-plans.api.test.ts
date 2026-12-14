// @dataset-cache
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Dashboard,DashboardWidgetData,ViewsActivityEntry} from '@taskcup/shared';
import {seedPerfIssues} from '../src/seed-perf';
import {issueFixture,response} from './issues-fixture';
import {perfProject,perfSources} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';
import {captureStatements,explain,nodes,sharedBlocks} from './query-plan-inspection';

const tables=['issues','issue_comments','issue_history','query_document_issue_rows','projects','project_members'];
const dataset={
  name:'commentaudience200k',
  sources:[__filename,...perfSources],
  async build(pool:Parameters<typeof seedPerfIssues>[0]) {
    await disablePerfAutoAnalyze(pool,tables);
    await pool.query('ANALYZE '+tables.join(','));
    const project=await seedPerfIssues(pool,'FREIGHT',200_000,{analyze:false});
    const {rows:[author]}=await pool.query<{id:string}>(`INSERT INTO users(name,email)
      VALUES ('Диспетчер Приёмки','olga.warehouse@example.test') RETURNING id`);
    const {rows:dispatchers}=await pool.query<{id:string}>(`INSERT INTO users(name,email)
      SELECT 'Диспетчер терминала № '||n,'dispatcher-'||n||'@example.test' FROM generate_series(1,37) n RETURNING id`);
    await pool.query(`
      INSERT INTO issue_comments(issue_id,author_id,body,created_at,visibility_kind,visibility_target,visibility_project_id)
      SELECT i.id,CASE WHEN n=1 THEN $2::uuid ELSE ($3::uuid[])[(i.number+n)%cardinality($3::uuid[])+1] END,
        'Перевозчик подтвердил приёмку накладной и время отправления.',
        i.created_at+(n%45+1)*interval '1 minute',
        CASE WHEN i.number%29=0 THEN 'public' ELSE 'role' END,
        CASE WHEN i.number%29<>0 THEN 'admin' END,CASE WHEN i.number%29<>0 THEN i.project_id END
      FROM issues i CROSS JOIN generate_series(1,11) n WHERE i.project_id=$1 AND i.number%17=0
        AND i.created_at<now()-interval '45 minutes'`,[project.id,author!.id,dispatchers.map(row=>row.id)]);
  },
};

test('Comment widgets and project and personal feeds keep bounded indexed plans on 200,000 issues',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const pool=f.db.pool;
  const project=await perfProject(pool,'FREIGHT');
  await pool.query("INSERT INTO project_members VALUES ($1,$2,'admin'),($1,$3,'viewer')",[project.id,f.admin.id,f.viewer.id]);
  const {rows:[author]}=await pool.query<{id:string}>("SELECT id FROM users WHERE email='olga.warehouse@example.test'");
  const source={kind:'tql',q:'project = FREIGHT AND labels = "доставка"'};
  const widgets=[
    {kind:'bubble',days:30,sizeBy:'participants'},
    {kind:'timeToFirstResponse',days:30,interval:'week'},
  ].map(widget=>({...widget,id:randomUUID(),column:0,source}));
  const board=await response<Dashboard>(await f.request(f.admin,'/dashboards','POST',{
    name:'Аналитика перевозок',share:{kind:'all'},widgets,
  }),201);
  const capture=captureStatements(t,sql=>sql.includes('issue_comments') || /^SET LOCAL enable_/i.test(sql));
  const dashboard='/dashboards/'+board.id+'/widgets/';
  const cases=[
    ['bubble',dashboard+widgets[0]!.id,'issue_comments_page'],
    ['first response',dashboard+widgets[1]!.id,'dashboard_comments_activity'],
    ['project activity','/projects/'+project.id+'/views/activity?kind=commented&limit=30','dashboard_comments_activity'],
    ['personal activity','/views/activity?personId='+author!.id+'&kind=commented&limit=30','views_comments_by_author'],
  ] as const;
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,mode,tables);
    for (const [label,path,index] of cases) await t.test(mode+' '+label,async()=>{
      const {result,statements}=await capture(()=>f.request(f.viewer,path));
      const {rows,items}=await response<DashboardWidgetData & {items?:ViewsActivityEntry[]}>(result,200);
      assert.ok(rows?.length || items?.length,label);
      const plans=await explain(pool,statements,true,sql=>sql.includes('issue_comments') && !sql.includes('FOR SHARE'));
      assert.ok(plans.length>0 && plans.length<=2,'The surface reads comments with a bounded statement count');
      for (const {statement,plan} of plans) {
        const reads=[...nodes(plan)].filter(node=>node['Actual Loops']);
        const comments=reads.filter(node=>node['Relation Name']==='issue_comments');
        const large=reads.filter(node=>['issues','issue_comments','issue_history'].includes(node['Relation Name']??''));
        const scans=large
          .map(node=>[node['Relation Name'],node['Node Type'],node['Index Name'],node['Actual Loops'],sharedBlocks(node)]);
        const indexes=comments.flatMap(node=>[...nodes(node)].flatMap(part=>part['Index Name']??[]));
        t.diagnostic(JSON.stringify({scans,indexes,buffers:sharedBlocks(plan)}));
        assert.ok(statement.sql.includes('comment_audience'),label+' computes audience in the read snapshot');
        assert.ok(indexes.includes(index),label+' uses '+index);
        assert.ok(large.every(node=>node['Node Type']!=='Seq Scan'),label+' has no sequential scan of a large relation');
        assert.ok(!reads.some(node=>node['Node Type']==='Limit' && node.Plans?.some(child=>
          child['Node Type']==='Sort' && child.Plans?.some(input=>(input['Actual Rows']??0)>8_192))),
        label+' avoids sorting a large result to return one page');
        assert.ok(sharedBlocks(plan)<250_000,label+' shared buffer accesses are bounded');
      }
    });
  }
});
