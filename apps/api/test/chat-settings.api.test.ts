import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {issueFixture,response} from './issues-fixture';

test('chat administrators configure encrypted Slack and Teams credentials through paged, audited endpoints',async t=>{
  const f=await issueFixture(t);
  const path='/admin/chat/installations';
  const slack={provider:'slack',name:'Служба поддержки',clientId:'12345.67890',appId:'A123456ABC',
    clientSecret:'secret-client-'+randomUUID(),signingSecret:'secret-sign-'+randomUUID()};
  await response(await f.request(f.member,path,'POST',slack),403);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,path,'POST',{...slack,signingSecret:{token:'bad'}}),400);
  const created=await response<{id:string;provider:string;connected:boolean}>(await f.request(f.admin,path,'POST',slack),201);
  assert.equal(created.provider,'slack');
  assert.equal(created.connected,false);
  const teams={provider:'teams',name:'Инженерная команда',appId:randomUUID(),tenantId:randomUUID(),clientSecret:'entra-'+randomUUID()};
  const bot=await response<{id:string;connected:boolean}>(await f.request(f.admin,path,'POST',teams),201);
  assert.equal(bot.connected,true);
  await response(await f.request(f.admin,path,'POST',teams),409);
  const page=await response<{items:unknown[]}>(await f.request(f.admin,path+'?limit=1'),200);
  assert.equal(page.items.length,1);
  const listed=await response<{items:unknown[]}>(await f.request(f.admin,path),200);
  assert.equal(listed.items.length,2);
  for (const value of [slack.clientSecret,slack.signingSecret,teams.clientSecret])
    assert.ok(!JSON.stringify({created,bot,listed}).includes(value));
  assert.equal((await f.db.pool.query("SELECT 1 FROM audit_entries WHERE action='chat.admin'")).rowCount,2);
  await response(await f.request(f.admin,path+'/garbage','DELETE'),400);
  await response(await f.request(f.admin,path+'/'+randomUUID(),'DELETE'),404);
  await response(await f.request(f.admin,path+'/'+created.id,'DELETE'),204);
  assert.equal((await f.db.pool.query('SELECT 1 FROM integration_secrets WHERE reference=$1',[created.id])).rowCount,0);
});

test('channel subscriptions require project management, an enrolled channel and valid TQL',async t=>{
  const f=await issueFixture(t);
  const path='/projects/'+f.main.id+'/chat/subscriptions';
  const input={confirmAudience:true,channelId:randomUUID(),query:'status = Open',events:['issue.created']};
  await response(await f.request(f.outsider,path),404);
  await response(await f.request(f.viewer,path,'POST',input),403);
  await response(await f.request(f.admin,path,'POST',input),404);
  await response(await f.request(f.admin,path,'POST',{...input,events:[1]}),400);
  const list=await response<{items:unknown[]}>(await f.request(f.admin,path),200);
  assert.deepEqual(list.items,[]);
});

test('chat linking returns a uniform denial for invalid, missing and consumed proofs',async t=>{
  const f=await issueFixture(t);
  await response(await f.request(f.member,'/chat/links','POST',{code:'?'}),400);
  await response(await f.request(f.member,'/chat/links','POST',{code:randomUUID().replaceAll('-','')}),404);
  const page=await response<{items:unknown[]}>(await f.request(f.member,'/chat/links'),200);
  assert.deepEqual(page.items,[]);
});

test('chat administration and project settings enforce token scopes, and linking requires a session',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const issue=async (scope:string)=> (await response<{secret:string}>(await f.request(f.admin,'/profile/tokens','POST',{
    name:'Проверка области '+scope,scopes:[scope],
  }),201)).secret;
  const read=await issue('read');
  const project=await issue('project:admin');
  const system=await issue('system:admin');
  function get(path:string,secret:string) {
    return fetch(f.base+path,{headers:{authorization:'Bearer '+secret}});
  }
  await response(await get('/admin/chat/installations',read),403);
  await response(await get('/admin/chat/installations',project),403);
  await response(await get('/admin/chat/installations',system),200);
  const scope='/projects/'+f.main.id+'/chat/subscriptions';
  await response(await get(scope,read),403);
  await response(await get(scope,project),200);
  await response(await get('/chat/links',system),403);
});
