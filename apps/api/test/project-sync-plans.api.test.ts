import {withProjectEvents} from '../src/modules/peer-sync/project-events';
// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client} from 'pg';
import {unverifiedRestrictions} from '../src/modules/peer-sync/project-visibility';
import {ProjectDetails} from '../src/modules/peer-sync/project-details';
import {ProjectRelations} from '../src/modules/peer-sync/project-relations';
import {PassSource} from './fixtures/project-sync-pass';
import type {SourceIssue} from '../src/modules/peer-sync/project-source';
import {ProjectBatch} from '../src/modules/peer-sync/project-batch';
import {issueFixture} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

type Plan={'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows':number;'Actual Loops':number;Plans?:Plan[]};
const flatten=(plan:Plan):Plan[]=>[plan,...(plan.Plans??[]).flatMap(flatten)];
const key='PASSPLAN',size=200_000;
const large=['issues','peer_sync_bindings','peer_project_issue_versions'];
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
    for(let start=0;start<size;start+=10000) {
      await pool.query(`WITH paired AS (
        INSERT INTO peer_sync_bindings(site_id,issue_id,remote_key,remote_id,initial,state)
        SELECT $1,id,$3||'-'||number,number::text,'remote','synced' FROM issues
        WHERE project_id=$2 AND number>$4 AND number<=$5 RETURNING id)
        INSERT INTO peer_project_issue_versions(binding_id,remote_hash,local_hash) SELECT id,'remote','local' FROM paired`,
      [site!.id,project.id,key,start,start+10000]);
    }
  },
};

test('a project page seeks its 200,000 source pairs and occupied numbers before and after ANALYZE',async t=>{
  const {db,app}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,key);
  const {rows:[site]}=await db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE project_id=$1',[project.id]);
  const writer=app.get(ProjectBatch);
  const actor={id:project.ownerId,sessionId:'',sysadmin:false};
  const items=Array.from({length:48},(_,index):SourceIssue=>{
    const id=String((index+1)*3571);
    return {id,key:key+'-'+id,availability:'unavailable'};
  });
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,large);
    const plans:Plan[][]=[];
    await db.transaction(async tx=>{
      const observed=Object.create(tx.client) as typeof tx.client;
      observed.query=(async (sql:string,params:unknown[])=>{
        if(sql.trimStart().startsWith('SELECT') && (sql.includes('FROM peer_sync_bindings')||sql.includes('FROM issues'))) {
          const {rows:[row]}=await tx.client.query<{'QUERY PLAN':[{Plan:Plan}]}>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,params);
          plans.push(flatten(row!['QUERY PLAN'][0].Plan));
        }
        return tx.client.query(sql,params);
      }) as typeof tx.client.query;
      await withProjectEvents(db,tx,{projectId:project.id,siteId:site!.id},transfer=>writer.write({...transfer,client:observed},actor,{projectId:project.id,projectKey:key,siteId:site!.id,
        externalAuthor:actor.id,direction:'inbound',mapping:{statuses:{},types:{},priorities:{},people:{}}},items));
    });
    assert.equal(plans.length,2,'one page lookup for pairs and one for numbers');
    const nodes=plans.flat();
    assert.ok(nodes.some(node=>node['Index Name']?.includes('site_id_remote_id')),mode+' source identity index');
    for (const node of nodes) {
      if(large.includes(node['Relation Name']??''))assert.notEqual(node['Node Type'],'Seq Scan',mode+' '+node['Relation Name']);
      if(node['Node Type']==='Sort')assert.ok(node['Actual Rows']<=items.length,mode+' unbounded sort');
    }
    t.diagnostic(mode+' '+nodes.flatMap(node=>node['Index Name']??[]).join(', '));
  }
});

test('detail and relationship queues seek a bounded page among 200,000 pending entries before and after ANALYZE',async t=>{
  const {db,app}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,key);
  const {rows:[site]}=await db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE project_id=$1',[project.id]);
  const siteId=site!.id;
  const target={projectId:project.id,projectKey:key,siteId,externalAuthor:project.ownerId,
    mapping:{types:{},statuses:{},priorities:{},people:{}},direction:'inbound',project:{id:'417',key,name:'Stock'}};
  const actor={id:project.ownerId,sessionId:'',sysadmin:false};
  const queues=['peer_project_links','peer_project_waiting_children','peer_project_detail_pages'];
  await disablePerfAutoAnalyze(db.pool,queues);
  // Most parents and linked targets have not arrived. Only keys starting in 99 have a ready target.
  for(let start=0;start<size;start+=10000) {
    await db.pool.query(`WITH portion AS MATERIALIZED (
      SELECT b.id AS binding,b.remote_id AS source,CASE WHEN b.remote_id LIKE '99%' THEN '1' ELSE 'later-'||b.remote_id END AS target
      FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id AND b.site_id=$1 WHERE i.project_id=$2 AND i.number>$3 AND i.number<=$4
    ), edges AS (
      INSERT INTO peer_project_links(site_id,remote_from,remote_to,link_type,ready) SELECT $1,source,target,'Blocks',target='1' FROM portion
    ), children AS (
      INSERT INTO peer_project_waiting_children(site_id,remote_id,parent_id,issue,ready)
      SELECT $1,source,target,jsonb_build_object('id',source),target='1' FROM portion
    ) INSERT INTO peer_project_detail_pages(site_id,binding_id,kind) SELECT $1,binding,'comment' FROM portion`,
    [siteId,project.id,start,start+10000]);
  }
  const relations=app.get(ProjectRelations),details=app.get(ProjectDetails);
  const query=Client.prototype.query;
  let capture=false;
  const statements=new Map<string,{sql:string;params:unknown[]}>();
  Client.prototype.query=function(this:Client,...args:unknown[]) {
    const [sql,params]=args as [string,unknown[]];
    if (capture && typeof sql==='string') {
      const table=queues.find(name=>sql.includes('FROM '+name+' '));
      if (table) {
        statements.set(table,{sql,params});
        // pg.Pool calls client.query with a callback. Keep both query signatures intact.
        const empty=[...args];
        empty[0]='SELECT 1 WHERE false';
        if(Array.isArray(empty[1]))empty[1]=[];
        return Reflect.apply(query,this,empty);
      }
    }
    return Reflect.apply(query,this,args);
  } as typeof query;
  try {
    capture=true;
    await db.transaction(async tx=>{
      await relations.readyChildren(tx,target);
      await relations.materialize(tx,actor,target);
    });
    await details.advance(target,new PassSource(),{projectKey:key},async()=>{});
  } finally {capture=false;Client.prototype.query=query;}
  assert.deepEqual([...statements.keys()].sort(),[...queues].sort());
  const problems:string[]=[];
  for(const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,[...large,...queues]);
    for (const [table,{sql,params}] of statements) {
      const {rows:[row]}=await db.pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`,params);
      const root=row!['QUERY PLAN'][0].Plan;
      assert.equal(root['Actual Rows'],table==='peer_project_detail_pages'?1:50,'the fixture must exercise a populated ready page');
      const nodes=flatten(root);
      const big=nodes.filter(node=>[...large,...queues].includes(node['Relation Name']??''));
      const peak=Math.max(...big.map(node=>Math.max(1,node['Actual Rows'])*node['Actual Loops']));
      const indexes=nodes.flatMap(node=>node['Index Name']??[]);
      t.diagnostic(mode+' '+table+' peak rows='+peak+' indexes='+indexes.join(','));
      if(peak>1000||big.some(node=>node['Node Type']==='Seq Scan')||nodes.some(n=>n['Node Type']==='Sort'&&n['Actual Rows']>50))
        problems.push(mode+' '+table+' visited '+peak+' rows');
    }
  }
  assert.deepEqual(problems,[],'finding 50 ready entries must not scan the pending backlog');
});


test('visibility verification seeks the restricted subset of 200,000 historical pairs before and after ANALYZE',async t=>{
  const {db}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,key);
  const {rows:[site]}=await db.pool.query<{id:string}>('SELECT id FROM peer_sites WHERE project_id=$1',[project.id]);
  const siteId=site!.id;
  await disablePerfAutoAnalyze(db.pool,['peer_project_history_origins','issue_history']);
  for (let begin=0;begin<size;begin+=10000) {
    await db.pool.query(`WITH portion AS MATERIALIZED (SELECT b.id AS binding,i.id FROM issues i JOIN peer_sync_bindings b ON b.issue_id=i.id
      WHERE i.project_id=$1 AND b.site_id=$2 AND i.number>$3 AND i.number<=$4), written AS (
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) SELECT id,$5,'title','null','"Arrived"' FROM portion RETURNING issue_id,id)
      INSERT INTO peer_project_history_origins(binding_id,history_id) SELECT p.binding,w.id FROM portion p JOIN written w ON w.issue_id=p.id`,
    [project.id,siteId,begin,begin+10000,project.ownerId]);
  }
  await db.pool.query("UPDATE peer_sync_bindings SET state='remote-unavailable' WHERE site_id=$1 AND remote_id=ANY($2)",
    [siteId,Array.from({length:50},(_,i)=>String((i+1)*3571))]);
  const problems:string[]=[];
  const target={projectId:project.id,projectKey:key,siteId,externalAuthor:project.ownerId,
    mapping:{types:{},statuses:{},priorities:{},people:{}},direction:'inbound'};
  for (const mode of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,mode,['peer_sync_bindings','peer_project_history_origins']);
    await db.transaction(async tx=>{
      const observed=Object.create(tx.client) as typeof tx.client;
      observed.query=(async (sql:string,params:unknown[])=>{
        const {rows:[row]}=await tx.client.query<{'QUERY PLAN':[{Plan:Plan}]}>(`EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) ${sql}`,params);
        const plan=row!['QUERY PLAN'][0].Plan,nodes=flatten(plan);
        assert.equal(plan['Actual Rows'],50);
        const indexes=nodes.flatMap(node=>node['Index Name']??[]);
        t.diagnostic(mode+' withdrawal of '+plan['Actual Rows']+' histories: '+indexes.join(','));
        for (const node of nodes) {
          if (['peer_sync_bindings','peer_project_history_origins'].includes(node['Relation Name']??'') && node['Node Type']==='Seq Scan')
            problems.push(mode+' sequential scan of '+node['Relation Name']);
        }
        if (!indexes.includes('peer_project_unavailable_history')) problems.push(mode+' missing unavailable-pair index');
        return {rows:[]};
      }) as typeof tx.client.query;
      await unverifiedRestrictions({...tx,client:observed},target,'');
    });
  }
  assert.deepEqual(problems,[]);
});
