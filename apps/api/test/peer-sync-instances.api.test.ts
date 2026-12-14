import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {Database} from '../src/core';
import {SecretStore} from '../src/modules/secrets';
import {seed} from '../src/seed';
import {until,withWebhookEnv} from './fixtures/webhooks';
import {createTestServer} from './harness';
import {issueFixture,response} from './issues-fixture';

import {comments,issue,pair,wake} from './fixtures/peer-sync-sites';

test('one Taskcup comment source admits exactly one copy across different request IDs',async t=>{
  const instance=await issueFixture(t);
  const target=await issue(instance,'Приёмка на складе');
  const path='/issues/'+target.key+'/peer-site-sync/import-comments/';
  const input={sourceId:randomUUID(),body:'Водитель передал документы дежурному.'};
  const [a,b]=await Promise.all([instance.member,instance.admin].map(async actor=>
    response<{id:string}>(await instance.request(actor,path+randomUUID(),'PUT',input),200)));
  assert.deepEqual(a,b);
  assert.deepEqual(await comments(instance,target.key),[input.body]);
});

for (const {before,creationRule,pending,reconfigured} of [
  {before:'4076',creationRule:false,pending:false},
  {before:'4076',creationRule:true,pending:false},
  {before:'4076',creationRule:false,pending:true},
  {before:'4085',creationRule:true,pending:false},
  {before:'4085',creationRule:true,pending:false,reconfigured:true},
]) test(`an existing Taskcup pair retains its authorized scope on upgrade from ${before}, creation rule=${creationRule}, pending=${pending}${reconfigured?', explicit scope edit':''}`,async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1',DEMO_ADMIN_PASSWORD:'legacy-test-admin',DEMO_USER_PASSWORD:'legacy-test-user'});
  const cluster=process.env.DATABASE_URL;
  const remote=await issueFixture(t);
  const target=await issue(remote,'Неподтверждённое расписание');
  const otherProject=creationRule?await remote.project('PLANB'):undefined;
  const {secret}=await response<{secret:string}>(await remote.request(remote.admin,'/profile/tokens','POST',{
    name:'Связь со старым экземпляром',scopes:['read','write'],
  }),201);
  const confirmed='Расписание проверено после обновления';
  const site=randomUUID(),binding=randomUUID();
  process.env.DATABASE_URL=cluster;
  const local=await createTestServer(async()=>{
    const app=await createApp();
    await app.get(SecretStore).put(app.get(Database).pool,{namespace:'peer-sync.credentials',reference:site},
      JSON.stringify({kind:'token',token:secret}));
    return app;
  },undefined,before,async pool=>{
    await seed(pool);
    const {rows:[account]}=await pool.query<{id:string}>(`
      INSERT INTO users(name,email,service_account) VALUES('Старая пара Taskcup',$1,true) RETURNING id`,
    [randomUUID()+'@example.test']);
    const {rows:[localIssue]}=await pool.query<{id:string;project_id:string}>(`
      INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,27,t.id,s.id,r.id,$1,p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
      WHERE p.key='MOB' RETURNING id,project_id`,[confirmed]);
    assert.ok(account && localIssue);
    await pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[localIssue.project_id,account.id]);
    const {rows:[peer]}=await pool.query<{id:string}>(`
      INSERT INTO oauth_peers(name,origin,client_id,scopes) VALUES('Соседний Taskcup',$1,$2,ARRAY['read','write']) RETURNING id`,
    [new URL(remote.base).origin,randomUUID()]);
    await pool.query(`
      INSERT INTO peer_sites(id,project_id,name,provider,oauth_peer_id) VALUES($1,$2,'Старая площадка','taskcup',$3)`,
    [site,localIssue.project_id,peer!.id]);
    await pool.query(`
      INSERT INTO peer_sync_configurations(site_id,actor_id,enabled,sync_comments,sync_attachments,statuses,authentication,authorization_state,creation)
      VALUES($1,$2,true,false,false,'[]','token','configured',$3)`,
    [site,account.id,otherProject?JSON.stringify({project:otherProject.id,type:randomUUID()}):null]);
    if (before==='4085') await pool.query('UPDATE peer_sync_configurations SET remote_projects=$2 WHERE site_id=$1',
      [site,JSON.stringify([otherProject!.id])]);
    if (reconfigured) await pool.query(`
      INSERT INTO audit_entries(actor_id,via,action,project_id,object_id,user_agent,method,route)
      SELECT lead_id,'session','peer-sync.manage',id,$2,'test','PUT','/projects/:projectId/peer-sites/:peerSiteId/sync'
      FROM projects WHERE id=$1`,[localIssue.project_id,site]);
    await pool.query(`
      INSERT INTO peer_sync_bindings(id,site_id,issue_id,remote_id,remote_key,initial,state,last_synced_at)
      VALUES($1,$2,$3,$4::text,$5,'taskcup',$6,CASE WHEN $4 IS NULL THEN NULL ELSE now()-interval '1 day' END)`,
    [binding,site,localIssue.id,pending?null:target.id,target.key,pending?'pending':before==='4085'?'remote-unavailable':'synced']);
  });
  t.after(local.close);
  const {rows:[config]}=await local.db.pool.query<{remote_projects:string[]}>(
    'SELECT remote_projects FROM peer_sync_configurations WHERE site_id=$1',[site]);
  assert.deepEqual(config?.remote_projects,otherProject?[otherProject.id]:[]);
  if (reconfigured) {
    const result=await local.db.pool.query('SELECT FROM peer_sync_legacy_pair_scope WHERE binding_id=$1',[binding]);
    assert.equal(result.rowCount,0,'an administrator explicitly narrowed the remote scope after 4076');
    assert.equal((await response<Issue>(await remote.request(remote.member,'/issues/'+target.key),200)).title,target.title);
    return;
  }
  await until(async()=>{
    const issue=await response<Issue>(await remote.request(remote.member,'/issues/'+target.key),200);
    const {rows:[pair]}=await local.db.pool.query<{state:string;remote_id:string}>(
      'SELECT state,remote_id FROM peer_sync_bindings WHERE id=$1',[binding]);
    return issue.title===confirmed && pair!.state==='synced' && pair!.remote_id===target.id || undefined;
  },'the pre-4076 pair did not send its title after migrating the populated database',12_000);
  const {rows:[scope]}=await local.db.pool.query<{remote_id:string;remote_key:string|null}>(
    'SELECT remote_id,remote_key FROM peer_sync_legacy_pair_scope WHERE binding_id=$1',[binding]);
  assert.deepEqual(scope,{remote_id:target.id,remote_key:null});
  const updated='Расписание изменилось на соседней площадке';
  await response(await remote.request(remote.member,'/issues/'+target.key,'PATCH',{title:updated}),200);
  await wake(local);
  await until(async()=>{
    const {rows:[row]}=await local.db.pool.query<{title:string;state:string}>(`
      SELECT i.title,b.state FROM peer_sync_bindings b JOIN issues i ON i.id=b.issue_id WHERE b.id=$1`,[binding]);
    return row?.state==='synced' && row.title===updated || undefined;
  },'the migrated scope was lost after the first successful synchronization',12_000);
});

test('two running Taskcup instances synchronize a pair in both directions without echoing comments back',async t=>{
  withWebhookEnv(t,{OUTBOUND_ALLOWLIST:'127.0.0.1'});
  const cluster=process.env.DATABASE_URL;
  const first=await issueFixture(t);
  // Each running instance gets its own database cloned from the same test cluster.
  process.env.DATABASE_URL=cluster;
  const second=await issueFixture(t);
  const left=await issue(first,'Проверить маршрут рефрижератора');
  const right=await issue(second,'Черновик на втором складе');
  const forward=await pair(first,second,left,right,'taskcup');
  const mirrored=await response<Issue>(await second.request(second.member,'/issues/'+right.key),200);
  assert.equal(mirrored.title,left.title);
  const backward=await pair(second,first,right,left,'remote');
  await response(await first.request(first.member,'/issues/'+left.key+'/comments','POST',{body:'Рефрижератор выехал со склада.'}),201);
  await wake(first);
  await until(async()=> (await comments(second,right.key)).length===1||undefined,'the comment did not reach the second Taskcup',20_000);
  await response(await second.request(second.member,'/issues/'+right.key+'/comments','POST',{body:'Принято, готовим ворота.'}),201);
  for (let round=0;round<3;round++) {
    await wake(first);
    await wake(second);
    await delay(1500);
  }
  const expected=['Принято, готовим ворота.','Рефрижератор выехал со склада.'];
  assert.deepEqual(await comments(first,left.key),expected,'a comment echoed back or was lost on the first Taskcup');
  assert.deepEqual(await comments(second,right.key),expected,'a comment echoed back or was lost on the second Taskcup');
  await response(await second.request(second.member,'/issues/'+right.key,'PATCH',{title:'Маршрут рефрижератора согласован'}),200);
  await wake(first);
  await until(async()=> (await response<Issue>(await first.request(first.member,'/issues/'+left.key),200)).title==='Маршрут рефрижератора согласован'
    ||undefined,'a title edited on the second Taskcup did not come back',20_000);
  assert.equal((await forward.read()).state,'synced');
  assert.equal((await backward.read()).state,'synced');
});
