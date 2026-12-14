// @dataset-cache
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Notification, Page } from '@taskcup/shared';
import { Client } from 'pg';
import { issueFixture, response } from './issues-fixture';
import { perfIssues, perfProject, seedTransaction } from './perf-datasets';
import { disablePerfAutoAnalyze } from './perf-stats';

type Plan = {'Node Type':string;'Relation Name'?:string;'Index Name'?:string;'Actual Rows':number;Plans?:Plan[]};
const nodes = (plan:Plan):Plan[] => [plan,...(plan.Plans ?? []).flatMap(nodes)];
const key = 'NOTIFYPLAN';
const tables = ['issues','notifications','notification_changes','notification_events','issue_comments'];

test('notification pages and unread counts use bounded queries and indexed issue lookups before and after ANALYZE',
  {timeout:300_000},async t=>{
    const f = await issueFixture(t,undefined,perfIssues(key,200_000,20_000));
    const {pool} = f.db;
    const project = await perfProject(pool,key);
    await disablePerfAutoAnalyze(pool,tables);
    await seedTransaction(async ({client})=>{
      await client.query("INSERT INTO project_members VALUES($1,$2,'viewer')",[project.id,f.viewer.id]);
      const {rows:[level]} = await client.query<{id:string}>(`
        INSERT INTO permission_levels(project_id,name,principals)
        VALUES ($1,'Архив закрытых расчётов перевозчиков',ARRAY['role:admin']) RETURNING id`,[project.id]);
      await client.query('UPDATE issues SET security_level_id=$2 WHERE project_id=$1 AND number<=12000 AND number%10<>0',
        [project.id,level!.id]);
      await client.query('INSERT INTO notification_state(user_id,unread_count) VALUES($1,10000)',[f.viewer.id]);
      await client.query(`
        WITH staff AS MATERIALIZED (
          SELECT gen_random_uuid() AS id,n FROM generate_series(0,63) n
        ), accounts AS (
          INSERT INTO users(id,name,email)
          SELECT id,'Диспетчер сортировочной площадки № '||n,'notify-staff-'||n||'@example.test' FROM staff
        ), mailbox AS (
          INSERT INTO notification_state(user_id) SELECT id FROM staff
        ), membership AS (
          INSERT INTO project_members(project_id,user_id,role) SELECT $1,id,'viewer' FROM staff
        ), fixture AS MATERIALIZED (
          SELECT gen_random_uuid() AS id,i.id AS issue_id,s.id AS user_id,i.number,now()-i.number*interval '5 seconds' AS at
          FROM issues i JOIN staff s ON s.n=i.number%64 WHERE i.project_id=$1 AND i.number BETWEEN 12001 AND 112000
        ), groups AS (
          INSERT INTO notifications(id,user_id,issue_id,actor_id,first_event_at,last_event_at,read_at)
          SELECT id,user_id,issue_id,$2,at,at,at FROM fixture
        ), events AS (
          INSERT INTO notification_events(id,delivered_at) SELECT id,at FROM fixture
        )
        INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,delivered_at,changes)
        SELECT id,user_id,id,at,number,at,'[{"kind":"created"}]'::jsonb FROM fixture`,[project.id,project.ownerId]);
      await client.query(`
        WITH fixture AS MATERIALIZED (
          SELECT gen_random_uuid() AS id,i.id AS issue_id,i.number,now()-i.number*interval '1 minute' AS at,
            CASE WHEN i.number%7=0 THEN gen_random_uuid() END AS comment_id
          FROM issues i WHERE i.project_id=$1 AND i.number<=12000
        ), comments AS (
          INSERT INTO issue_comments(id,issue_id,author_id,body,created_at)
          SELECT comment_id,issue_id,$3,'Внесли уточнение в график ночной разгрузки.',at FROM fixture WHERE comment_id IS NOT NULL
        ), groups AS (
          INSERT INTO notifications(id,user_id,issue_id,actor_id,first_event_at,last_event_at,read_at,has_comment_changes)
          SELECT id,$2,issue_id,$3,at,at,CASE WHEN number>10000 THEN at END,comment_id IS NOT NULL FROM fixture
        ), events AS (
          INSERT INTO notification_events(id,delivered_at) SELECT id,at FROM fixture
        )
        INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,delivered_at,changes)
        SELECT id,$2,id,at,number,at,CASE WHEN comment_id IS NULL THEN '[{"kind":"created"}]'::jsonb
          ELSE jsonb_build_array(jsonb_build_object('kind','commented','commentId',comment_id)) END FROM fixture`,
      [project.id,f.viewer.id,project.ownerId]);
    });

    type Statement = {sql:string;values:unknown[]};
    let captured:Statement[] | undefined;
    const query = Client.prototype.query;
    Client.prototype.query = function(this:Client,...args:unknown[]) {
      const [sql,values] = args;
      if (captured && typeof sql==='string' && /^\s*(WITH|SELECT)\b/i.test(sql) && sql.includes('notifications n'))
        captured.push({sql,values:Array.isArray(values) ? values : []});
      return (query as (...rest:unknown[])=>unknown).apply(this,args);
    } as typeof query;
    t.after(()=>{Client.prototype.query = query;});

    async function plans(work:()=>Promise<unknown>) {
      const statements:Statement[] = [];
      captured = statements;
      try { await work(); } finally { captured = undefined; }
      assert.ok(statements.length>0 && statements.length<=2,'Expected at most two notification queries per response');
      const result:Plan[] = [];
      for (const {sql,values} of statements) {
        const {rows:[row]} = await pool.query<{'QUERY PLAN':[{Plan:Plan}]}>(
          'EXPLAIN (ANALYZE, TIMING OFF, SUMMARY OFF, FORMAT JSON) '+sql,values);
        result.push(...nodes(row!['QUERY PLAN'][0].Plan));
      }
      return result;
    }

    for (const mode of ['stale','fresh'] as const) {
      if (mode==='fresh') await pool.query('ANALYZE '+tables.join(','));
      for (const modePath of ['', '&unread=true']) {
        let lastPage:Page<Notification> = {items:[],nextCursor:null};
        const list = async () => {
          const suffix = lastPage.nextCursor ? '&cursor='+encodeURIComponent(lastPage.nextCursor) : '';
          lastPage = await response<Page<Notification>>(await f.request(f.viewer,'/notifications?limit=50'+modePath+suffix),200);
        };
        for (const page of [1,2]) {
          const plan = await plans(list);
          checkIndexScans(plan,mode+' page '+page+modePath);
          assert.ok(plan.some(node=>node['Index Name']===(modePath ? 'notifications_unread' : 'notifications_list')),mode);
          assert.ok(plan.filter(node=>node['Node Type']==='Sort').every(node=>(node.Plans?.[0]?.['Actual Rows'] ?? 0)<500),
            mode+' notification page must not sort the full visible feed');
          assert.equal(lastPage.items.length,50);
          assert.ok(lastPage.items.every(item=>item.issue && Number(item.issue.key.split('-').at(-1))%10===0));
          assert.ok(lastPage.nextCursor);
        }
      }
      const count = await plans(async ()=>{
        const body = await response<{count:number}>(await f.request(f.viewer,'/notifications/unread-count'),200);
        assert.equal(body.count,1000);
      });
      checkIndexScans(count,mode+' count');
      assert.ok(count.some(node=>node['Index Name']==='notifications_unread'),mode);
    }
  });

function checkIndexScans(plan:Plan[],label:string) {
  const taskScans = plan.filter(node=>node['Relation Name']==='issues');
  assert.ok(taskScans.length>0,label+' must check issue visibility');
  assert.deepEqual(taskScans.filter(node=>node['Index Name']!=='issues_pkey').map(node=>node['Index Name'] ?? node['Node Type']),
    [],label+' issue lookup must use the primary key');
  assert.deepEqual(plan.filter(node=>node['Node Type']==='Seq Scan' && tables.includes(node['Relation Name'] ?? ''))
    .map(node=>node['Relation Name']),[],label+' must avoid sequential scans of large tables');
}
