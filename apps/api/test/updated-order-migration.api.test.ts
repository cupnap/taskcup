import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
import {applyPreview} from './updated-order-migration-fixtures';
import {test} from 'node:test';
import {promisify} from 'node:util';
import type {ApiLimitDetails,Issue,WebhookSubscription} from '@taskcup/shared';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {migrate} from '../src/migrate';
import {createTestServer} from './harness';
import {rejected,response} from './issues-fixture';

async function snapshot(pool:Pool) {
  return {
    projects:(await pool.query('SELECT id,key,name FROM projects ORDER BY key')).rows,
    issues:(await pool.query('SELECT id,project_id,number,title,description,labels FROM issues ORDER BY id')).rows,
    hooks:(await pool.query('SELECT id,project_id,owner_id,actor_id,name,state,revision FROM webhook_subscriptions ORDER BY id')).rows,
  };
}

test('the API limits and webhook upgrade preserves the demo seed, old issue and old subscription',async t=>{
  const env=Object.fromEntries(
    (await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n').map(row=>row.split('=')),
  );
  const token=randomBytes(32).toString('hex');
  let before:Awaited<ReturnType<typeof snapshot>>;
  let webhook:{id:string;project_id:string};
  const server=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      assert.equal((await legacy.query("SELECT to_regclass('api_limit_policy') AS relation")).rows[0]?.relation,null);
      await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{env:{...process.env,...env}});
      await legacy.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,labels,author_id)
        SELECT p.id,1,t.id,s.id,r.id,'Проверить выписку из банка','Сверить договоры и комиссии',ARRAY['договора'],p.lead_id
        FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
        JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
        JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'`);
      await legacy.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
        SELECT id,$1,now()+interval '1 day' FROM users WHERE email='admin@taskcup.test'`,[tokenHash(token)]);
      const {rows:[created]}=await legacy.query<typeof webhook>(`INSERT INTO webhook_subscriptions(project_id,owner_id,actor_id,name,url,events,state,revision)
        SELECT id,lead_id,lead_id,'Сигнал о выписках','http://127.0.0.1:1',ARRAY['issue.updated'],'disabled',31
        FROM projects WHERE key='MOB' RETURNING id,project_id`);
      webhook=created!;
      before=await snapshot(legacy);
      assert.equal(before.projects.length,2);
      assert.equal(before.issues.length,1);
      assert.equal(before.hooks.length,1);
    } finally {await legacy.end();}
    return createApp();
  },undefined,'3800');
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool),before!);
  const get=(path:string)=>fetch(server.base+path,{headers:{cookie:'taskcup_session='+token}});
  const issue=await response<Issue>(await get('/issues/MOB-1'),200);
  assert.equal(issue.description,'Сверить договоры и комиссии');
  const hook=await response<WebhookSubscription>(await get('/projects/'+webhook!.project_id+'/webhooks/'+webhook!.id),200);
  assert.equal(hook.excludeBody,false);
  assert.equal(hook.version,'31');
  const policy=await response<ApiLimitDetails>(await get('/admin/api-limits'),200);
  assert.deepEqual(policy,{version:1,pointsPerHour:null,burst:null,issue:null,user:null,session:null,ip:null,exemptUserIds:[],userOverrides:{},exemptUsers:[]});
});

test('the per-rule policy upgrade retains a previously exhausted counter',async t=>{
  const token=randomBytes(32).toString('hex');
  const signature="to_regprocedure('api_limit_admit(uuid,uuid,text,text,uuid,integer)')::oid AS oid";
  let oldOid:number|undefined;
  let userId:string|undefined;
  const server=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[user]}=await legacy.query<{id:string}>(
        "INSERT INTO users(name,email) VALUES ('Контроль отгрузок','dispatch@example.test') RETURNING id",
      );
      userId=user!.id;
      oldOid=(await legacy.query<{oid:number}>('SELECT '+signature)).rows[0]!.oid;
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [user!.id,tokenHash(token)]);
      await legacy.query(`UPDATE api_limit_policy SET version=37,
        settings=settings || '{"user":{"capacity":1,"refillPerMinute":1}}'::jsonb WHERE singleton`);
      await legacy.query(`INSERT INTO api_limit_counters(kind,subject,owner,version,credit,measured_at,expires_at)
        VALUES('user',$1::uuid::text,$1,37,0,extract(epoch FROM now())*1000,now()+interval '1 hour')`,[user!.id]);
    } finally {await legacy.end();}
    return createApp();
  },undefined,'3803');
  t.after(server.close);
  const limited=await fetch(server.base+'/profile',{headers:{cookie:'taskcup_session='+token}});
  assert.equal(limited.headers.get('RateLimit-Reason'),'taskcup-user-based');
  await rejected(limited,429,'RATE_LIMITED');
  const {rows:[compatibility]}=await server.db.pool.query<{oid:number}>('SELECT '+signature);
  assert.ok(oldOid);
  assert.equal(compatibility?.oid,oldOid,'a running replica can still resolve the original SQL function');
  const {rows:[used]}=await server.db.pool.query<{kind:string;remaining:number}>(
    'SELECT kind,remaining FROM api_limit_admit($1::uuid,NULL,NULL,NULL,NULL,2)',[userId],
  );
  assert.deepEqual(used,{kind:'user',remaining:0});
  const {rows}=await server.db.pool.query<{version:number;credit:number}>(
    "SELECT version,credit FROM api_limit_counters WHERE kind='user'",
  );
  assert.deepEqual(rows,[{version:37,credit:0}]);
});

test('upgrading to an account quota carries over the current hour of personal token usage',async t=>{
  const session=randomBytes(32).toString('hex');
  const credentials=Array.from({length:2},()=> 'trk_'+randomBytes(32).toString('base64url'));
  let owner:string|undefined;
  const server=await createTestServer(async ()=>{
    const legacy=new Pool({connectionString:process.env.DATABASE_URL});
    try {
      const {rows:[account]}=await legacy.query<{id:string}>(
        "INSERT INTO users(name,email) VALUES ('Управление поставками','quota@example.test') RETURNING id");
      owner=account!.id;
      await legacy.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
        [owner,tokenHash(session)]);
      await legacy.query(`UPDATE api_limit_policy SET version=25,
        settings=settings || '{"pointsPerHour":30}'::jsonb WHERE singleton`);
      for (const [index,secret] of credentials.entries()) {
        const {rows:[issued]}=await legacy.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,token_hash,scopes,expires_at)
          VALUES($1,$2,$3,ARRAY['read'],now()+interval '1 day') RETURNING id`,[owner,'Реестр № '+index,tokenHash(secret)]);
        await legacy.query(`INSERT INTO api_limit_counters(kind,subject,version,credit,measured_at,expires_at)
          VALUES('quota',$1,25,$2,extract(epoch FROM now())*1000,now()+interval '1 hour')`,['token/'+issued!.id,22-index*5]);
      }
    } finally {await legacy.end();}
    return createApp();
  },undefined,'3805');
  t.after(server.close);
  const {rows:[migrated]}=await server.db.pool.query<{credit:number}>(
    "SELECT credit FROM api_limit_counters WHERE kind='quota' AND subject=$1",['account/'+owner]);
  assert.equal(migrated?.credit,9);
  for (const [index,secret] of [session,...credentials].entries()) {
    const headers:Record<string,string>=index ? {authorization:'Bearer '+secret} : {cookie:'taskcup_session='+secret};
    const result=await fetch(server.base+'/profile',{headers});
    await response(result,200);
    assert.equal(result.headers.get('X-RateLimit-Remaining'),String(6-index*3));
  }
  await rejected(await fetch(server.base+'/profile',{headers:{authorization:'Bearer '+credentials[1]}}),429,'RATE_LIMITED');
});

const legacyOrder = '3806_jira_compat_compact_update_order.sql';
const legacyIndex = '3808_jira_compat_compact_updated_order_concurrent.sql';
const legacyMoves = '3809_jira_compat_issue_update_moves.sql';
const legacySnapshots = '3811_jira_compat_search_snapshots.sql';

test('upgrading the already applied updated projection removes the obsolete index and heap setting',async t=>{
  const server=await createTestServer(undefined,undefined,'3809',async pool=>{
    await applyPreview(pool,legacyOrder,legacyIndex);
    await pool.query('ALTER TABLE issues SET (fillfactor=80)');
    await pool.query('DROP INDEX jira_compat_compact_updated_order');
    await pool.query(`CREATE INDEX jira_compat_compact_updated_order ON query_document_issue_rows
      (project_id,updated_at DESC NULLS LAST,id DESC) WHERE deleted_at IS NULL AND archived_at IS NULL`);
    const {rows:[before]}=await pool.query(`SELECT reloptions,
      (SELECT count(*)::int FROM taskcup_migrations WHERE name ~ '^380[678]_') AS applied
      FROM pg_class WHERE oid='issues'::regclass`);
    assert.deepEqual(before,{reloptions:['fillfactor=80'],applied:3});
    await migrate(pool);
  });
  t.after(server.close);
  const {rows:[after]}=await server.db.pool.query(`SELECT
    NOT coalesce('fillfactor=80'=ANY(reloptions),false) AS default_fill,
    to_regclass('jira_compat_compact_updated_order') IS NULL AS index_removed
    FROM pg_class WHERE oid='issues'::regclass`);
  assert.deepEqual(after,{default_fill:true,index_removed:true});
});

test('the integrated release keeps preview snapshots for rollback and preserves issues',async t=>{
  let before:Awaited<ReturnType<typeof snapshot>>|undefined;
  const server=await createTestServer(undefined,undefined,'3812',async pool=>{
    const env=Object.fromEntries(
      (await readFile(join(__dirname,'../../../seed.env.example'),'utf8')).trim().split('\n').map(row=>row.split('=')),
    );
    await promisify(execFile)(process.execPath,['--import','tsx',join(__dirname,'../src/seed.ts')],{
      env:{...process.env,...env,DATABASE_URL:pool.options.connectionString},
    });
    const issue=await pool.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,1,t.id,s.id,r.id,'Проверить накладную перед отгрузкой',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='MOB'`);
    assert.equal(issue.rowCount,1);
    await applyPreview(pool,legacyOrder,legacyMoves,legacySnapshots);
    const applied=await pool.query("SELECT FROM taskcup_migrations WHERE name ~ '^38(0[6-9]|1[01])_'");
    assert.equal(applied.rowCount,5);
    await pool.query(`INSERT INTO query_search_snapshots(total,issue_ids)
      SELECT 1,uuid_send(id) FROM issues`);
    before=await snapshot(pool);
  });
  t.after(server.close);
  assert.deepEqual(await snapshot(server.db.pool),before);
  const {rows:[layout]}=await server.db.pool.query(`SELECT
    to_regclass('query_search_snapshots') AS snapshots,
    to_regclass('query_issue_update_moves') AS journal,
    to_regclass('jira_compat_issue_updated_order') AS issue_index,
    to_regclass('jira_compat_compact_updated_order') AS projection_index,
    EXISTS(SELECT FROM information_schema.columns WHERE table_name='query_document_issue_rows' AND column_name='updated_at') AS updated_projection,
    EXISTS(SELECT FROM core_backfills WHERE name='query.issue_update_order') AS update_backfill`);
  assert.deepEqual((await server.db.pool.query('SELECT total,octet_length(issue_ids) AS bytes FROM query_search_snapshots')).rows,
    [{total:1,bytes:16}]);
  assert.deepEqual(layout,{snapshots:'query_search_snapshots',journal:null,issue_index:null,projection_index:null,updated_projection:false,update_backfill:false});
});
