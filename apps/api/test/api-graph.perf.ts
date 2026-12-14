import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze,perfStatsModes} from './perf-stats';

const tables=['issues','issue_statuses','projects','project_members','query_documents','query_document_issue_rows',
  'issue_links','issue_comments','teams'];
const base=perfIssues('FLEET',200_000);
const dataset={...base,sources:[__filename,...base.sources],build:async (pool:Parameters<typeof base.build>[0])=>{
  await disablePerfAutoAnalyze(pool,tables);
  await base.build(pool);
  const project=await perfProject(pool,'FLEET');
  await pool.query(`WITH inserted AS (
    INSERT INTO teams(name,description) SELECT name,'Склад и маршруты'
    FROM unnest(ARRAY['Экспедиторы','Управление запасами','Маркировка','Ночные смены']) name RETURNING id
  ), team AS (
    SELECT id,row_number() OVER (ORDER BY id)-1 AS slot FROM inserted
  ) UPDATE issues i SET team_id=team.id,parent_id=parent.id FROM team,issues parent
    WHERE i.project_id=$1 AND parent.project_id=$1
      AND parent.number=CASE WHEN i.number%6=0 THEN i.number-2 ELSE 200000-i.number%101 END
      AND i.number<199900 AND i.number%3=0 AND team.slot=i.number%4`,[project.id]);
  await pool.query(`INSERT INTO issue_comments(issue_id,author_id,body,created_at)
    SELECT id,author_id,'Склад подтвердил поставку № ' || number || ', этап ' || step,
      created_at + step*interval '1 minute'
    FROM issues CROSS JOIN LATERAL generate_series(1,1+(number/11)%4) step
    WHERE project_id=$1 AND number%7=0`,[project.id]);
  await pool.query(`INSERT INTO issue_links(source_id,target_id,kind)
    SELECT i.id,parent.id,'blocks' FROM issues i JOIN issues parent ON parent.id=i.parent_id
    WHERE i.project_id=$1 AND i.number%2=0`,[project.id]);
}};
const searches=[
  {
    source:'TQL',limit:300,query:`query {
      issues(q:"project = FLEET AND status != 'Готово' ORDER BY rank",first:50) {
        nodes { key title }
        pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Description, status and project',limit:300,query:`{
      issues(q:"project = FLEET ORDER BY rank",first:50) {
        nodes { key description status { name } project { key } } pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Parent and team',limit:300,query:`{
      issues(q:"project = FLEET ORDER BY rank",first:50) {
        nodes { key parent { key } team { id } } pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Links and children',limit:300,query:`{
      issues(q:"project = FLEET ORDER BY rank",first:50) {
        nodes { key links(first:3) { nodes { issue { key } } } children(first:3) { nodes { key } } }
        pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'First comment in default issue order',limit:300,query:`{
      issues(q:"project = FLEET",first:50) {
        nodes { comments(first:1) { nodes { id } pageInfo { hasNextPage } } }
        pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Comments',limit:300,query:`{
      issues(q:"project = FLEET ORDER BY rank",first:50) {
        nodes { key comments(first:5) { nodes { body } } }
        pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Combined fields',limit:300,query:`{
      issues(q:"project = FLEET ORDER BY rank",first:50) {
        nodes {
          key description status { name } project { key } parent { key } team { id }
          links(first:1) { nodes { issue { key } } } comments(first:1) { nodes { body } }
        }
        pageInfo { hasNextPage }
      }
    }`,
  },
  {
    source:'Project relationships',limit:300,query:`query Lookup($id:ID!) {
      workGraph {
        relationships(id:$id,kind:ISSUE,first:50) {
          nodes { target { id title } }
          pageInfo { hasNextPage }
        }
      }
    }`,
  },
  {
    source:'Issue details',limit:100,query:`query WorkItem($key:String!) {
      issue(key:$key) { key title description status { name } }
    }`,
  },
];

for(const mode of perfStatsModes()) test('GraphQL search, relationships and issue card with 200k issues ('+mode+' statistics)',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const project=await perfProject(f.db.pool,'FLEET');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')",[project.id,f.viewer.id]);
  await analyzePerfTables(f.db.pool,mode,tables);
  assert.equal((await f.db.pool.query('SELECT count(*)::int AS n FROM issues WHERE project_id=$1',[project.id])).rows[0].n,200000);
  const failures:string[]=[];
  for(let run=1;run<=3;run++){
    const timings=searches.map(()=>[] as number[]);
    for(let i=0;i<23;i++){
      const key='FLEET-'+(1+run*231+i*1789);
      for(const [j,{source,query}] of searches.entries()){
        const variables=source==='Project relationships' ? {id:'ari:taskcup:project/'+project.id} : source==='Issue details' ? {key} : {};
        const start=performance.now();
        const res=await f.request(f.viewer,'/graphql','POST',{query,variables});
        const body=await res.json() as {data:{
          issues?:{nodes:Record<string,unknown>[];pageInfo:{hasNextPage:boolean}};
          workGraph?:{relationships:{nodes:unknown[];pageInfo:{hasNextPage:boolean}}};
          issue?:{key:string};
        }};
        const duration=performance.now()-start;
        assert.equal(res.status,200,JSON.stringify(body));
        const page=body.data.issues ?? body.data.workGraph?.relationships;
        if(page){
          assert.equal(page.nodes.length,50);
          assert.equal(page.pageInfo.hasNextPage,true);
          if(source==='Combined fields'){
            const nodes=body.data.issues!.nodes;
            assert.ok(nodes.some(node=>node.parent && node.team && node.description));
            for(const field of ['links','comments']){
              assert.ok(nodes.some(node=>(node[field] as {nodes:unknown[]}).nodes.length>0),field);
            }
          }
          if(source==='Links and children'){
            for(const field of ['links','children']){
              assert.ok(body.data.issues!.nodes.some(node=>(node[field] as {nodes:unknown[]}).nodes.length>0),field);
            }
          }
          if(source==='First comment in default issue order'){
            const comments=body.data.issues!.nodes.map(node=>node.comments as {nodes:unknown[];pageInfo:{hasNextPage:boolean}});
            assert.ok(comments.some(page=>page.nodes.length===1 && page.pageInfo.hasNextPage));
            assert.ok(comments.every(page=>page.nodes.length<=1));
          }
        } else assert.equal(body.data.issue?.key,key);
        if(i>=3) timings[j]!.push(duration);
      }
    }
    for(const [j,{source,limit}] of searches.entries()){
      const p95=timings[j]!.sort((a,b)=>a-b)[18]!;
      t.diagnostic(mode+' run '+run+' '+source+' HTTP p95 '+p95.toFixed(2)+' ms');
      if(p95>=limit) failures.push(source+' run '+run+': '+p95.toFixed(2)+' ms exceeded '+limit+' ms');
    }
  }
  assert.deepEqual(failures,[]);
});
