// @dataset-cache
import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Actor} from '@taskcup/shared';
import type {Transaction} from '../src/core';
import {taskcupChanges} from '../src/modules/peer-sync/changes-feed';
import {legacySuccessors,legacyWritesByCaller} from '../src/modules/peer-sync/legacy-exports';
import {taskcupFieldRevisions} from '../src/modules/peer-sync/field-versions';
import {PeerSyncStore} from '../src/modules/peer-sync/sync-store';
import {issueFixture} from './issues-fixture';
import {perfIssues,perfProject} from './perf-datasets';
import {analyzePerfTables,disablePerfAutoAnalyze} from './perf-stats';

type Plan={'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows'?:number;'Actual Loops'?:number;
  'Rows Removed by Filter'?:number;'Shared Hit Blocks'?:number;'Shared Read Blocks'?:number;Plans?:Plan[]};
const nodes=(plan:Plan):Plan[]=>[plan,...(plan.Plans??[]).flatMap(nodes)];

function spyStore(store:PeerSyncStore,plans:Plan[]) {
  const db=Object.create(store.db) as PeerSyncStore['db'];
  db.transaction=(work=>store.db.transaction(tx=>{
    const query=tx.client.query.bind(tx.client) as (sql:string,values?:unknown[])=>Promise<{rows:unknown[]}>;
    const client=Object.create(tx.client) as Transaction['client'];
    client.query=(async (sql:string,values?:unknown[])=>{
      if (typeof sql==='string' && /FROM outbox_events/.test(sql)) {
        const {rows:[row]}=await query('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values) as {rows:{'QUERY PLAN':[{Plan:Plan}]}[]};
        plans.push(row!['QUERY PLAN'][0].Plan);
      }
      return query(sql,values);
    }) as Transaction['client']['query'];
    return work({...tx,client} as Transaction);
  })) as PeerSyncStore['db']['transaction'];
  return Object.assign(Object.create(store) as PeerSyncStore,{db});
}

const projectKey='PEERPLAN';
const issueCount=200_000;
const tables=['outbox_events','issues','issue_history','audit_entries'];
const historicalSubscribers=[
  'automation.triggers','directory-sync.enqueue','incidents.import','oauth.peer-links',
  'plugins.operations','sso.domain-notices','vcs.delivery','webhooks.enqueue',
];
const seed=perfIssues(projectKey,issueCount);
const dataset={
  ...seed,sources:[...seed.sources,__filename],
  async build(pool:Parameters<typeof seed.build>[0]) {
    await disablePerfAutoAnalyze(pool,tables);
    await seed.build(pool);
    const project=await perfProject(pool,projectKey);
    await pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT id,author_id,(ARRAY['title','labels','statusId','priorityId','assigneeId'])[1+((number+edit)%5)],
        to_jsonb('Данные отгрузки '||number),to_jsonb('Данные отгрузки '||number||', правка '||edit),
        clock_timestamp()-(number+edit)*interval '1 second'
      FROM issues CROSS JOIN generate_series(1,2) edit WHERE project_id=$1`,[project.id]);
    await pool.query(`
      INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT id,author_id,'title',to_jsonb('Ежедневный статус поставки, правка '||(edit+1)),to_jsonb('Ежедневный статус поставки, правка '||edit),
        clock_timestamp()-edit*interval '1 hour'
      FROM issues CROSS JOIN generate_series(1,5000) edit WHERE project_id=$1 AND number=997`,[project.id]);
    await pool.query(`
      INSERT INTO audit_entries(at,actor_id,via,credential_id,action,object_id,project_id,user_agent,method,route)
      SELECT statement_timestamp()-(i.number*3+n)*interval '1 minute',i.author_id,'token',$2,
        'issue.view',i.id,i.project_id,'node','PATCH','/issues/:issueKey'
      FROM issues i CROSS JOIN generate_series(1,3) n WHERE i.project_id=$1`,[project.id,project.ownerId]);
    const {rows:[level]}=await pool.query<{id:string}>(`
      INSERT INTO permission_levels(project_id,name,principals)
      VALUES($1,'Закрытые отгрузки',ARRAY['user:'||$2]) RETURNING id`,[project.id,project.ownerId]);
    for (let start=1;start<issueCount;start+=10_000) {
      await pool.query(`
        UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number>$3 AND number<=$4 AND number%997<>0`,
      [project.id,level!.id,start,start+10_000]);
    }
    const emit=`INSERT INTO outbox_events(type,payload,created_at)
      SELECT CASE history WHEN 2 THEN 'issue.commented' ELSE 'issue.updated' END,
        jsonb_build_object('issueId',i.id,'projectId',i.project_id,'actorId',i.author_id) ||
        CASE history WHEN 2 THEN jsonb_build_object('commentId',gen_random_uuid())
          ELSE jsonb_build_object('fields',ARRAY['title']) END,
        statement_timestamp()-interval '6 hours'+(i.number*7+history)*interval '1 millisecond'
      FROM issues i CROSS JOIN LATERAL generate_series(1,2+(i.number%2=0)::int+(i.number>401 AND i.number%31=0)::int) AS history
      WHERE i.project_id=$1 AND i.number>$2 AND i.number<=$3 AND i.security_level_id IS NOT NULL`;
    for (let start=0;start<issueCount;start+=10_000) {
      await pool.query(`
        INSERT INTO outbox_events(type,payload,created_at)
        SELECT CASE activity WHEN 2 THEN 'issue.commented' ELSE 'issue.updated' END,
          jsonb_build_object('issueId',id,'projectId',project_id,'actorId',author_id,
            'fields',ARRAY['title'],'commentId',gen_random_uuid()),
          statement_timestamp()-interval '7 days'+((number*7+activity)%431999)*interval '1 second'
        FROM issues CROSS JOIN generate_series(1,3) activity
        WHERE project_id=$1 AND number>$2 AND number<=$3`,[project.id,start,start+10_000]);
    }
    await pool.query(emit,[project.id,1,401]); // Exactly one scan slice of hidden activity.
    await pool.query(`
      INSERT INTO outbox_events(type,payload,created_at)
      SELECT 'issue.updated',jsonb_build_object('issueId',id,'projectId',project_id,'actorId',author_id,'fields',ARRAY['title']),
        statement_timestamp()-interval '6 hours'+interval '2.813 seconds'
      FROM issues WHERE project_id=$1 AND number=997`,[project.id]);
    for (let start=401;start<40_401;start+=10_000) {
      await pool.query(emit,[project.id,start,start+10_000]);
    }
    await pool.query(`
      INSERT INTO outbox_consumers(consumer,writer_xid,position)
      SELECT consumer,head.writer_xid,head.position FROM unnest($1::text[]) consumer
      CROSS JOIN (SELECT writer_xid,position FROM outbox_events ORDER BY writer_xid DESC,position DESC LIMIT 1) head
      ON CONFLICT(consumer) DO UPDATE SET writer_xid=excluded.writer_xid,position=excluded.position`,[historicalSubscribers]);
  },
};

test('peer field revisions seek each requested field in one indexed statement before and after ANALYZE',async t=>{
  const {db}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,projectKey);
  const {rows:[issue]}=await db.pool.query<{id:string}>('SELECT id FROM issues WHERE project_id=$1 AND number=997',[project.id]);
  const fields=['title','labels','priority','status','description','dueDate'];
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,statistics,tables);
    const plans:Plan[]=[];
    await db.transaction(async ({client})=>{
      const observed=Object.create(client) as typeof client;
      observed.query=(async (sql:string,values:unknown[])=>{
        const {rows:[row]}=await client.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values);
        plans.push(row!['QUERY PLAN'][0].Plan);
        return client.query(sql,values);
      }) as typeof client.query;
      const revisions=await taskcupFieldRevisions(observed,issue!.id,fields);
      assert.ok(revisions.title && !revisions.description);
    });
    assert.equal(plans.length,1);
    const history=nodes(plans[0]!).filter(node=>node['Relation Name']==='issue_history');
    assert.ok(history.length>0);
    for (const scan of history) {
      assert.equal(scan['Index Name'],'peer_sync_field_history',statistics);
      assert.ok((scan['Rows Removed by Filter']??0)===0);
    }
    assert.ok(!nodes(plans[0]!).some(node=>node['Node Type']==='Sort'));
  }
});

test('upgrade reconciliation bounds the field history and credential audit lookup before and after ANALYZE',async t=>{
  const {db}=await issueFixture(t,undefined,dataset);
  const project=await perfProject(db.pool,projectKey);
  const {rows:[issue]}=await db.pool.query<{id:string}>('SELECT id FROM issues WHERE project_id=$1 AND number=997',[project.id]);
  await db.pool.query('UPDATE taskcup_migrations SET applied_at=clock_timestamp() WHERE name=$1',['4096_peer_sync_revision_origins.sql']);
  const revisions=await taskcupFieldRevisions(db.pool,issue!.id,['title']);
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(db.pool,statistics,tables);
    const plans:Plan[]=[];
    const observed=Object.create(db.pool) as typeof db.pool;
    observed.query=(async (sql:string,values:unknown[])=>{
      const {rows:[row]}=await db.pool.query<{'QUERY PLAN':[{Plan:Plan}]}>('EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) '+sql,values);
      plans.push(row!['QUERY PLAN'][0].Plan);
      return db.pool.query(sql,values);
    }) as typeof db.pool.query;
    assert.deepEqual(await legacySuccessors(observed,issue!.id,null,['title'],{title:'Ежедневный статус поставки, правка 2'}),new Set(['title']));
    assert.deepEqual(await legacyWritesByCaller(observed,issue!.id,project.ownerId,revisions,new Date(revisions.title!.updatedAt).toISOString()),{legacyWrites:[],unverified:['title']});
    assert.equal(plans.length,2);
    const history=nodes(plans[0]!).filter(node=>node['Relation Name']==='issue_history');
    assert.equal(history.length,1);
    assert.equal(history[0]!['Index Name'],'peer_sync_field_history',statistics);
    assert.ok((history[0]!['Actual Rows']??0)<=65);
    assert.ok(!nodes(plans[0]!).some(node=>node['Node Type']==='Sort'));
    const audit=nodes(plans[1]!);
    assert.ok(audit.some(node=>node['Index Name']==='audit_actor'||node['Index Name']==='audit_time'),statistics);
    assert.ok(!audit.some(node=>node['Node Type']==='Seq Scan' && ['issue_history','audit_entries'].includes(node['Relation Name']??'')));
    assert.ok((plans[1]!['Shared Hit Blocks']??0)+(plans[1]!['Shared Read Blocks']??0)<128);
  }
});

test('the peer change feed reads a bounded slice of a busy journal and moves its cursor past hidden activity, before and after ANALYZE',async t=>{
  const f=await issueFixture(t,undefined,dataset);
  const {pool}=f.db;
  const project=await perfProject(pool,projectKey);
  await pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[project.id,f.member.id]);
  const store=f.app.get(PeerSyncStore);
  const actor:Actor={id:f.member.id,sessionId:'',sysadmin:false};
  for (const statistics of ['stale','fresh'] as const) {
    await analyzePerfTables(pool,statistics,tables);
    const plans:Plan[]=[];
    const first=await taskcupChanges(spyStore(store,plans),actor,undefined);
    assert.deepEqual({items:first.items,more:first.more},{items:[],more:true});
    assert.ok(first.cursor);
    const second=await taskcupChanges(spyStore(store,plans),actor,first.cursor!);
    assert.deepEqual(second.items.map(item=>item.key),[projectKey+'-997'],statistics+': the visible change after the hidden slice was lost');
    assert.equal(second.more,true,statistics+': the cursor did not move past examined hidden activity');
    const [start,...slices]=plans;
    const startBuffers=(start?.['Shared Hit Blocks']??0)+(start?.['Shared Read Blocks']??0);
    t.diagnostic(statistics+': start buffers '+startBuffers);
    assert.ok(startBuffers<=4,statistics+': the start lookup should cost at most the original timestamp seek');
    assert.ok(start && nodes(start).some(node=>node['Index Name']==='outbox_retention_order'));
    for (const plan of slices) {
      const all=nodes(plan);
      assert.ok(!all.some(node=>node['Node Type']==='Seq Scan' && ['issues','outbox_events'].includes(node['Relation Name']??'')));
      const journal=all.filter(node=>node['Relation Name']==='outbox_events');
      const read=journal.reduce((sum,node)=>sum+((node['Actual Rows']??0)+(node['Rows Removed by Filter']??0))*(node['Actual Loops']??1),0);
      const buffers=(plan['Shared Hit Blocks']??0)+(plan['Shared Read Blocks']??0);
      t.diagnostic(statistics+': journal rows read '+read+', buffers '+buffers);
      assert.ok(read<=2000,statistics+': the feed read '+read+' journal rows for one page');
      assert.ok(buffers<=30_000,statistics+': the feed touched '+buffers+' buffers for one page');
      assert.ok(journal.every(node=>node['Index Name']==='peer_sync_outbox_project_recent'));
    }
    assert.equal(plans.length,3,statistics+': expected one start lookup and one bounded journal slice per page');
  }
});
