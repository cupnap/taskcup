import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import '../src/generated/features';
import {settleBackfills} from '../src/core/backfills';
import {completeMigrationBackfills} from './backfill-fixture';

const snapshot = async (pool:Pool) => (await pool.query(`SELECT p.id AS project_id,p.key,p.name,
  i.id,i.number,i.title,i.assignee_id,i.status_id FROM projects p LEFT JOIN issues i ON i.project_id=p.id
  WHERE p.key IN ('MOB','OPS') ORDER BY p.key,i.number`)).rows;

const subscriptionSnapshot = async (pool:Pool) => (await pool.query(`SELECT owner_id,filter_id,group_id,
  version,only_when_results,schedule,next_run_at>now() AS future,
  to_char(next_run_at AT TIME ZONE 'Europe/Athens','HH24:MI') AS local_time
  FROM query_filter_subscriptions`)).rows;

test('the queue upgrade preserves demo issues, legacy opt-ins and pending or retried mail',async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_'+randomUUID().replaceAll('-','');
  url.pathname = '/'+name;
  const pool = new Pool({connectionString:url.toString()});
  const originalAdmin = process.env.DEMO_ADMIN_PASSWORD;
  const originalUser = process.env.DEMO_USER_PASSWORD;
  process.env.DEMO_ADMIN_PASSWORD = 'test-admin-password';
  process.env.DEMO_USER_PASSWORD = 'test-user-password';
  t.after(async()=>{
    if (originalAdmin===undefined) delete process.env.DEMO_ADMIN_PASSWORD;
    else process.env.DEMO_ADMIN_PASSWORD = originalAdmin;
    if (originalUser===undefined) delete process.env.DEMO_USER_PASSWORD;
    else process.env.DEMO_USER_PASSWORD = originalUser;
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS '+name+' WITH (FORCE)');
    await admin.end();
  });
  await admin.query('CREATE DATABASE '+name);
  await migrate(pool,'3350');
  await seed(pool);
  await pool.query(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id,assignee_id)
    SELECT p.id,1,'Проверить документы на груз',t.id,s.id,r.id,p.lead_id,p.lead_id
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'`);
  const before = await snapshot(pool);
  assert.deepEqual(before.map(({key,title})=>[key,title]),[['MOB','Проверить документы на груз'],['OPS',null]]);
  const {rows:[person]} = await pool.query<{id:string}>(`UPDATE users SET time_zone='Europe/Athens'
    WHERE email='maria@taskcup.test' RETURNING id`);
  const {rows:[filter]} = await pool.query<{id:string}>(`INSERT INTO query_saved_filters(owner_id,name,q,share_kind)
    VALUES($1,'Рейсы дежурных','project = MOB','private') RETURNING id`,[person!.id]);
  await pool.query(`INSERT INTO query_filter_preferences(filter_id,user_id,favorite,subscribed)
    SELECT $1,u.id,true,u.id=$2 FROM users u WHERE email IN ('maria@taskcup.test','oleg@taskcup.test')`,[filter!.id,person!.id]);
  await migrate(pool,'3352');
  const {rows:[mail]} = await pool.query<{id:string;available_at:Date}>(`
    INSERT INTO mail_delivery(user_id,digest,available_at) VALUES ($1,true,'2026-04-20 09:42:19Z') RETURNING id,available_at`,[person!.id]);
  const {rows:[failed]} = await pool.query<{id:string}>(`
    INSERT INTO mail_delivery(user_id,state,completed_at) VALUES ($1,'failed',clock_timestamp()) RETURNING id`,[person!.id]);
  await migrate(pool,'3359');
  assert.deepEqual((await pool.query("SELECT lane,owner_id FROM mail_delivery_turns")).rows,[]);
  assert.equal((await pool.query('SELECT FROM query_filter_subscriptions')).rowCount,0);
  await settleBackfills(pool);
  assert.deepEqual((await pool.query('SELECT state,available_at FROM mail_delivery WHERE id=$1',[mail!.id])).rows,
    [{state:'queued',available_at:mail!.available_at}]);
  await pool.query("UPDATE mail_delivery SET state='retry',completed_at=NULL WHERE id=$1",[failed!.id]);
  await pool.query("UPDATE mail_delivery SET state='failed',completed_at=now() WHERE id=$1",[failed!.id]);
  assert.deepEqual((await pool.query("SELECT lane,owner_id FROM mail_delivery_turns ORDER BY lane")).rows,
    [{lane:'transactional',owner_id:person!.id}]);
  const originalSubscriptions = await subscriptionSnapshot(pool);
  assert.deepEqual(originalSubscriptions,[{
    owner_id:person!.id,filter_id:filter!.id,group_id:null,version:1,only_when_results:true,
    schedule:{kind:'daily',time:'08:00',timeZone:'Europe/Athens'},future:true,local_time:'08:00',
  }]);
  assert.equal((await pool.query('SELECT FROM query_filter_subscription_runs')).rowCount,0);
  const {rows:[subscription]} = await pool.query<{id:string}>('SELECT id FROM query_filter_subscriptions WHERE owner_id=$1',[person!.id]);
  await pool.query('INSERT INTO query_filter_subscription_opt_outs VALUES ($1,$2)',[subscription!.id,person!.id]);
  await pool.query('INSERT INTO query_filter_subscription_runs(subscription_id,version) VALUES ($1,1)',[subscription!.id]);
  await pool.query("INSERT INTO mail_delivery(user_id,verify_address,available_at) VALUES ($1,true,'infinity')",[person!.id]);
  const {rows:[preparing]} = await pool.query<{id:string;user_id:string}>(`INSERT INTO mail_delivery(
      user_id,verify_address,state,lease_id,lease_until)
    SELECT id,true,'preparing',gen_random_uuid(),statement_timestamp() FROM users WHERE email='oleg@taskcup.test'
    RETURNING id,user_id`);
  await pool.query("INSERT INTO outbox_consumers(consumer,position,writer_xid) VALUES ('mail.enqueue',42,'23')");
  await pool.query(`INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error)
    SELECT 'mail.enqueue',gen_random_uuid(),event,'{}',5,'old attempt'
    FROM (VALUES ('bulk.completed'),('mfa.security.notice'),('issue.created')) AS events(event)`);
  await migrate(pool,'3470');
  const {rows:[groupMail]} = await pool.query<{id:string}>(`
    WITH verified AS (
      INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1 RETURNING verified_at
    )
    INSERT INTO mail_delivery(user_id,notice_owner_id,notice_template,notice_reference,notice_verified_at)
    SELECT $1,$2,'query.filter-subscription',gen_random_uuid()::text,verified_at FROM verified RETURNING id`,[preparing!.user_id,person!.id]);
  const owner = async (id:string) => (await pool.query<{queue_owner:string}>('SELECT queue_owner FROM mail_delivery WHERE id=$1',[id])).rows[0]?.queue_owner;
  await migrate(pool,'3498');
  assert.equal((await pool.query("SELECT FROM mail_delivery_turns WHERE owner_id=$1 AND lane='bulk'",[person!.id])).rowCount,1);
  // Reproduce the database left by the earlier migration before resuming the upgrade.
  await pool.query(`
    DROP TRIGGER register_mail_delivery_turn ON mail_delivery;
    DROP TRIGGER register_mail_delivery_retry_turn ON mail_delivery;
    DROP FUNCTION register_mail_delivery_turn();
    DROP TABLE mail_delivery_turns;`);
  await migrate(pool);
  await migrate(pool);
  assert.equal((await pool.query("SELECT FROM mail_delivery_turns WHERE lane='security'")).rowCount,0);
  assert.equal(await owner(mail!.id),null,'the migration must not rewrite waiting mail');
  await completeMigrationBackfills(url);
  assert.equal(await owner(mail!.id),'user:'+person!.id);
  assert.equal(await owner(groupMail!.id),'user:'+person!.id);
  assert.equal(await owner(failed!.id),null);
  assert.ok((await pool.query("SELECT to_regclass('mail_delivery_turns') AS legacy")).rows[0]?.legacy);
  assert.equal((await pool.query(`SELECT FROM pg_indexes WHERE tablename='mail_delivery'
    AND indexname IN ('mail_delivery_by_owner_due','mail_delivery_lane_ready','mail_delivery_owner_ready')`)).rowCount,0);
  assert.deepEqual((await pool.query('SELECT state,available_at FROM mail_delivery WHERE id=$1',[mail!.id])).rows,
    [{state:'queued',available_at:mail!.available_at}]);
  await pool.query("UPDATE mail_delivery SET state='retry',completed_at=NULL WHERE id=$1",[failed!.id]);
  assert.equal(await owner(failed!.id),'user:'+person!.id);
  const lane = async (id:string) => (await pool.query<{lane:string}>(`
    SELECT mail_queue_lane(notice_owner_id,digest,bulk_project_id,security_kind,verify_address) AS lane FROM mail_delivery WHERE id=$1`,[id])).rows[0]?.lane;
  assert.equal(await lane(mail!.id),'bulk');
  assert.equal(await lane(groupMail!.id),'bulk');
  assert.equal(await lane(failed!.id),'transactional');
  assert.deepEqual((await pool.query(`SELECT lane,delivery_id FROM mail_delivery_queue_heads
    WHERE queue_owner=$1 AND ready_at IS NOT NULL ORDER BY lane`,['user:'+person!.id])).rows,
  [{lane:'bulk',delivery_id:mail!.id},{lane:'transactional',delivery_id:failed!.id}]);
  assert.deepEqual(await subscriptionSnapshot(pool),
    originalSubscriptions.map(row=>({...row,version:2,future:null,local_time:null})));
  assert.deepEqual(await snapshot(pool),before);
  assert.deepEqual((await pool.query(`SELECT favorite,subscribed FROM query_filter_preferences WHERE filter_id=$1 ORDER BY subscribed`,
    [filter!.id])).rows,[{favorite:true,subscribed:false},{favorite:true,subscribed:true}]);
  assert.deepEqual((await pool.query('SELECT version,pause_reason,next_run_at FROM query_filter_subscriptions WHERE id=$1',
    [subscription!.id])).rows,[{version:2,pause_reason:'unsubscribed',next_run_at:null}]);
  assert.deepEqual((await pool.query('SELECT fanout_complete FROM query_filter_subscription_runs WHERE subscription_id=$1',
    [subscription!.id])).rows,[{fanout_complete:true}]);
  assert.deepEqual((await pool.query('SELECT lane FROM mail_delivery_turns WHERE owner_id=$1 ORDER BY lane',[person!.id])).rows,
    [{lane:'bulk'},{lane:'security'},{lane:'transactional'}]);
  await pool.query("UPDATE mail_delivery SET state='retry',lease_id=NULL,lease_until=NULL WHERE id=$1",[preparing!.id]);
  assert.equal((await pool.query("SELECT FROM mail_delivery_turns WHERE owner_id=$1 AND lane='security'",
    [preparing!.user_id])).rowCount,1);
  assert.deepEqual((await pool.query(`SELECT consumer,position::int AS position,writer_xid::text AS xid
    FROM outbox_consumers WHERE consumer LIKE 'mail.enqueue%' ORDER BY consumer`)).rows,
  ['mail.enqueue','mail.enqueue.bulk','mail.enqueue.security'].map(consumer=>({consumer,position:42,xid:'23'})));
  assert.deepEqual((await pool.query('SELECT consumer,type FROM outbox_dead_letters ORDER BY consumer')).rows,[
    {consumer:'mail.enqueue',type:'issue.created'},
    {consumer:'mail.enqueue.bulk',type:'bulk.completed'},
    {consumer:'mail.enqueue.security',type:'mfa.security.notice'},
  ]);
  // An older replica continues writing this preference after the
  // backfill has completed, including while the application code is rolled back.
  await pool.query(`UPDATE query_filter_preferences SET subscribed=true WHERE filter_id=$1 AND user_id=$2`,
    [filter!.id,preparing!.user_id]);
  assert.equal((await pool.query(`SELECT FROM query_filter_subscriptions
    WHERE filter_id=$1 AND owner_id=$2 AND group_id IS NULL`,[filter!.id,preparing!.user_id])).rowCount,1);
  await pool.query(`UPDATE query_filter_preferences SET subscribed=false WHERE filter_id=$1 AND user_id=$2`,
    [filter!.id,preparing!.user_id]);
  assert.equal((await pool.query(`SELECT FROM query_filter_subscriptions
    WHERE filter_id=$1 AND owner_id=$2 AND group_id IS NULL`,[filter!.id,preparing!.user_id])).rowCount,0);
  assert.deepEqual(await snapshot(pool),before);
});
