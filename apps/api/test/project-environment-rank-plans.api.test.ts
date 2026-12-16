// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {writeSprintRanks} from '../src/modules/peer-sync/project-environment-sprint-ranks';
import {sourceIssue} from './fixtures/project-sync-pass';
import {issueFixture} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

type Plan={'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows':number;'Actual Loops':number;Plans?:Plan[]};
const flatten=(plan:Plan):Plan[]=>[plan,...(plan.Plans??[]).flatMap(flatten)];
const key='RANKPLAN',size=200_000;
const large=['issues','peer_project_rank_positions'];
const seed=perfIssues(key,size,10000);
const dataset={
  ...seed,sources:[...seed.sources,__filename],
  async build(pool:Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,large);
    await seed.build(pool);
    const project=await perfProject(pool,key);
    const {rows:[site]}=await pool.query<{id:string}>(`INSERT INTO peer_sites(project_id,name,provider,base_url)
      VALUES($1,'Inventory','jira-cloud','https://inventory.example') RETURNING id`,[project.id]);
    await pool.query(`INSERT INTO peer_sync_configurations(site_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state)
      VALUES($1,false,false,false,'[]','token','configured')`,[site!.id]);
    await pool.query(`INSERT INTO peer_project_passes(site_id,source_site_id,remote_project,actor_id,state)
      VALUES($1,$1,'Inventory',$2,'paused')`,[site!.id,project.ownerId]);
    for (let start=0;start<size;start+=10000) await pool.query(`INSERT INTO peer_project_rank_positions(site_id,issue_id,source_rank,local_rank)
      SELECT $1,id,lpad(number::text,12,'0'),board_rank FROM issues WHERE project_id=$2 AND number>$3 AND number<=$4`,
      [site!.id,project.id,start,start+10000]);
  },
};

test('a rank change seeks the next source rank and local gap among 200,000 keys before and after ANALYZE',async t=>{
  const {db}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,key);
  const {rows:[site]}=await db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE project_id=$1',[project.id]);
  const {rows}=await db.pool.query<{id:string;number:number}>(`SELECT id,number FROM issues WHERE project_id=$1 AND number=ANY($2::int[])
    ORDER BY number`,[project.id,Array.from({length:50},(_,i)=>(i+1)*3571)]);
  const target={projectId:project.id,projectKey:key,siteId:site!.id,externalAuthor:project.ownerId,
    mapping:{types:{},statuses:{},priorities:{},people:{}},direction:'inbound'};
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,large);
    await db.transaction(async tx=>{
      const observed=Object.create(tx.client) as typeof tx.client;
      const plans:Plan[]=[];
      observed.query=(async (sql:string,params:unknown[])=>{
        if (sql.includes('anchor.rank AS upper')) {
          const {rows:[row]}=await tx.client.query<{'QUERY PLAN':[{Plan:Plan}]}>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,params);
          plans.push(...flatten(row!['QUERY PLAN'][0].Plan));
        }
        return tx.client.query(sql,params);
      }) as typeof tx.client.query;
      await writeSprintRanks({...tx,client:observed},target,rows.map(row=>({issueId:row.id,issue:{...sourceIssue(row.number),
        environment:{rank:String(row.number+2).padStart(12,'0')+mode}}})));
      const indexes=plans.flatMap(node=>node['Index Name']??[]);
      const peak=Math.max(...plans.filter(n=>large.includes(n['Relation Name']??'')).map(n=>n['Actual Rows']*n['Actual Loops']));
      t.diagnostic(mode+' peak rows='+peak+' indexes='+indexes.join(','));
      assert.ok(indexes.includes('peer_project_rank_order'),mode+' source rank index');
      assert.ok(peak<=150,mode+' touched '+peak+' rows');
      assert.ok(!plans.some(n=>large.includes(n['Relation Name']??'') && n['Node Type']==='Seq Scan'));
      assert.ok(!plans.some(n=>n['Node Type']==='Sort' && n['Actual Rows']>50));
    });
  }
});
