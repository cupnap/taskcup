// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {capturePlans,planBuffers,planNodes,rowsRead} from './fixtures/plan-capture';
import {issueFixture,response} from './issues-fixture';
import {perfIssues,perfProject,seedPool,seedPortion} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

test('the CRM import journal pages and opens a record by index without reading the whole project, before and after ANALYZE',async t=>{
  const f=await issueFixture(t);
  const {pool}=f.db;
  const tables=['crm_records','issues','crm_connections','crm_journal_scope'];
  await disablePerfAutoAnalyze(pool,tables);
  // Seeding exceeds the application transaction limit; the seed pool has none.
  const seed=seedPool();
  t.after(()=>seed.end());
  const options=await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  const issue=await response<{id:string}>(await f.request(f.member,f.list,'POST',{title:'Обращение клиента о повреждённой упаковке'}),201);
  await seed.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,author_id,title)
    SELECT project_id,1000+n,type_id,status_id,priority_id,author_id,'Обращение '||n FROM issues CROSS JOIN generate_series(1,40000) n WHERE id=$1`,
  [issue.id]);
  const {rows:connections}=await pool.query<{id:string}>(`
    INSERT INTO crm_connections(project_id,name,provider,base_url,status_map,type_id)
    SELECT $1,'Поддержка '||n,'zendesk','https://support-'||n||'.example.test','{}',$2 FROM generate_series(1,3) n RETURNING id`,
  [f.main.id,options.types[0]!.id]);
  await seed.query(`
    INSERT INTO crm_records(connection_id,project_id,record_id,issue_id,delivery_revision,state,created_at)
    SELECT ($2::uuid[])[1+n%3],$1,(100000+n)::text,i.id,1,'linked',statement_timestamp()-n*interval '1 second'
    FROM generate_series(1,120000) n
    JOIN LATERAL (SELECT id FROM issues WHERE project_id=$1 AND number=1000+1+n%40000) i ON true`,[f.main.id,connections.map(row=>row.id)]);
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,statistics,tables);
    const base='/projects/'+f.main.id+'/crm/imports';
    const first=await response<{items:{id:string}[];nextCursor:string}>(await f.request(f.admin,base+'?limit=50'),200);
    const next=await capturePlans(/crm_records|crm_journal_scope/,()=>f.request(f.admin,base+'?limit=50&cursor='+encodeURIComponent(first.nextCursor)));
    assert.equal(next.result.status,200);
    for (const {plan} of next.plans) {
      const read=rowsRead(plan,'crm_records')+rowsRead(plan,'crm_journal_scope');
      t.diagnostic(statistics+': '+read+' rows, '+planBuffers(plan)+' buffers; '+planNodes(plan)
        .flatMap(node=>node['Index Name']??[]).join(', '));
      assert.ok(read<=2000,statistics+': the journal page read '+read+' records');
      assert.ok(planBuffers(plan)<=5000,statistics+': the journal page touched '+planBuffers(plan)+' buffers');
    }
    const detail=await capturePlans(/crm_records/,()=>f.request(f.member,base+'/'+first.items[7]!.id));
    assert.equal(detail.result.status,200);
    assert.ok(detail.plans.length>0,statistics+': the record lookup was not captured');
    for (const {plan} of detail.plans) {
      assert.ok(rowsRead(plan,'issues')<=200,statistics+': opening one import read '+rowsRead(plan,'issues')+' issues');
      assert.ok(planBuffers(plan)<=2000,statistics+': opening one import touched '+planBuffers(plan)+' buffers');
    }
    console.log(statistics+': page '+next.plans.map(item=>planBuffers(item.plan)).join(',')+' buffers, detail '+
      detail.plans.map(item=>planBuffers(item.plan)).join(',')+' buffers');
  }
});

const sparseKey='CRMSPARSE';
const sparseSeed=perfIssues(sparseKey,200_000);
const sparseTables=['crm_records','issues','crm_connections','crm_journal_scope'];
const sparseDataset={
  ...sparseSeed,sources:[...sparseSeed.sources,__filename],
  async build(pool:Parameters<typeof sparseSeed.build>[0]) {
    await disablePerfAutoAnalyze(pool,sparseTables);
    await sparseSeed.build(pool);
    const project=await perfProject(pool,sparseKey);
    const {rows:levels}=await pool.query<{id:string;name:string}>(`
      INSERT INTO permission_levels(project_id,name,principals)
      SELECT $1,'Доступ к обращениям '||n,ARRAY['role:member'] FROM unnest(ARRAY[250,300,2000,200000]) n
      RETURNING id,name`,
    [project.id]);
    await pool.query(`
      INSERT INTO crm_connections(project_id,name,provider,base_url,status_map,type_id)
      SELECT $1,'Отдел перевозок '||n,'zendesk','https://support-'||n||'.example.test','{}',t.id
      FROM issue_types t CROSS JOIN generate_series(1,3) n WHERE t.project_id=$1 AND t.is_default`,[project.id]);
    for (let start=0;start<project.lastNumber;start+=seedPortion) {
      // The newest records belong to classified issues, with several small permission groups among the older records.
      await pool.query(`UPDATE issues SET security_level_id=CASE
        WHEN number<=198000 THEN $2::uuid WHEN number<=199700 THEN $3::uuid WHEN number<=199750 THEN $4::uuid ELSE $5::uuid END
        WHERE project_id=$1 AND number>$6 AND number<=$7`,
      [project.id,...[200000,2000,300,250].map(n=>levels.find(level=>level.name.endsWith(' '+n))!.id),
        start,Math.min(start+seedPortion,199970)]);
      await pool.query(`
        INSERT INTO crm_records(connection_id,project_id,record_id,issue_id,delivery_revision,state,created_at)
        SELECT c.id,i.project_id,(120000+i.number)::text,i.id,1,'linked',
          statement_timestamp()-(i.number*53+i.number%13)*interval '1 second'
        FROM issues i JOIN crm_connections c ON c.project_id=i.project_id
        WHERE i.project_id=$1 AND i.number>$2 AND i.number<=$3`,[project.id,start,start+seedPortion]);
    }
  },
};

test('a sparse CRM issue audience opens and advances the import journal with bounded queries before and after ANALYZE',async t=>{
  const f=await issueFixture(t,undefined,sparseDataset);
  const {pool}=f.db;
  const project=await perfProject(pool,sparseKey);
  await pool.query("INSERT INTO project_members VALUES($1,$2,'admin')",[project.id,f.admin.id]);
  await pool.query(`
    UPDATE issues SET author_id=$2,assignee_id=CASE WHEN number>199750 THEN $2::uuid ELSE assignee_id END
    WHERE project_id=$1 AND number>199700`,[project.id,f.admin.id]);
  const base='/projects/'+project.id+'/crm/imports?limit=50';
  type Journal={items:{id:string;issueKey:string}[];nextCursor:string|null};
  const checkPage=async (url:string,context:string,index:string)=>{
    const {result,plans}=await capturePlans(/crm_records|crm_journal_scope|visible_issues/,()=>f.request(f.admin,url));
    const page=await response<Journal>(result,200);
    assert.ok(plans.length>=2&&plans.length<=5,context+': CRM used '+plans.length+' journal queries');
    assert.ok(plans.some(({plan})=>planNodes(plan).some(node=>node['Index Name']===index)),
      context+': the journal did not seek through '+index);
    for (const {plan} of plans) {
      t.diagnostic(context+': '+planBuffers(plan)+' buffers; '+planNodes(plan)
        .flatMap(node=>node['Index Name']??[]).join(', '));
      assert.ok(planNodes(plan).every(node=>node['Node Type']!=='Seq Scan'
        || !['issues','crm_records','crm_journal_scope'].includes(node['Relation Name']??'')),context+': unexpected sequential scan');
      assert.ok(rowsRead(plan,'crm_records')+rowsRead(plan,'crm_journal_scope')<=2000,context+': the page traversed the hidden journal');
      assert.ok(rowsRead(plan,'issues')<=2000,context+': the page traversed the hidden issues');
      assert.ok(planBuffers(plan)<=5000,context+': the sparse page touched '+planBuffers(plan)+' buffers');
    }
    return page;
  };
  const permission=async (principals:string[])=>pool.query(`
    UPDATE permission_rules SET principals=$2 WHERE action='issue.view'
      AND scheme_id=(SELECT permission_scheme_id FROM projects WHERE id=$1)`,[project.id,principals]);
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,statistics,sparseTables);
    await permission(['role:admin']);
    for (const visible of [30,250,300,2000]) {
      await pool.query(`UPDATE permission_levels SET principals=CASE
        WHEN split_part(name,' ',4)::int<=$2 THEN ARRAY['role:admin'] ELSE ARRAY['role:member'] END WHERE project_id=$1`,
      [project.id,visible]);
      const context=statistics+', '+visible+' visible issues';
      const byLevel='crm_journal_scope_level';
      const first=await checkPage(base,context,byLevel);
      assert.equal(first.items.length,50);
      assert.ok(first.nextCursor);
      const second=await checkPage(base+'&cursor='+encodeURIComponent(first.nextCursor),context,byLevel);
      assert.equal(second.items.length,visible===30?40:50);
      assert.equal(second.nextCursor===null,visible===30);
      const items=[...first.items,...second.items];
      assert.equal(new Set(items.map(item=>item.id)).size,items.length);
      assert.ok(items.every(item=>Number(item.issueKey.split('-').at(-1))>200000-visible));
    }
    await pool.query("UPDATE permission_levels SET principals=ARRAY['role:admin'] WHERE project_id=$1",[project.id]);
    for (const [subject,lowestNumber] of [['author',199700],['assignee',199750]] as const) {
      await permission([subject]);
      const page=await checkPage(base,statistics+', visible by '+subject,'crm_journal_scope_'+subject);
      assert.equal(page.items.length,50);
      assert.ok(page.items.every(item=>Number(item.issueKey.split('-').at(-1))>lowestNumber));
    }
  }
});
