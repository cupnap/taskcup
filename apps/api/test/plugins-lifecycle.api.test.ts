import assert from 'node:assert/strict';
import { test } from 'node:test';
import { issueFixture, response } from './issues-fixture';
import { until, withWebhookEnv } from './fixtures/webhooks';

const base = '/admin/plugins';
const manifest = {
  schemaVersion:1, kind:'remote', key:'supply-log', name:'Журнал поставок', version:'1.0.0',
  author:'Отдел учёта', description:'История поступлений', icon:'/icon.png', scopes:['read'],
  events:['issue.created'], modules:[], baseUrl:'http://127.0.0.1:1',
};
test('failed remote installation has an actionable journal entry and creates no live credentials or hooks', async t => {
  const f = await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.viewer,base),403);
  await response(await f.request(f.admin,base+'/preview','POST',{manifest:{...manifest,scopes:['root']}}),400);
  await response(await f.request(f.admin,base+'/preview','POST',{manifest}),201);
  const {id} = await response<{id:string}>(await f.request(f.admin,base,'POST',{manifest,projectId:f.main.id,consent:true}),202);
  const failure = await until(async () => {
    const job = await response<{status:string; errorCode:string}>(await f.request(f.admin,base+'/operations/'+id),200);
    return job.status==='failed' ? job : undefined;
  },'remote error visible in journal',12000);
  assert.equal(failure.errorCode,'PLUGIN_REMOTE_UNAVAILABLE');
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.admin,base),200)).items,[]);
  assert.equal((await f.db.pool.query('SELECT FROM users WHERE service_account')).rowCount,0);
  assert.equal((await f.db.pool.query('SELECT FROM webhook_subscriptions')).rowCount,0);
});

test('credential delivery needs a separate cookie hostname and encrypted transport outside explicit local destinations',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  for (const baseUrl of ['http://taskcup.test:8040','http://public-plugin.invalid']) {
    const denied=await response<{error:{code:string}}>(await f.request(f.admin,base,'POST',{
      manifest:{...manifest,baseUrl},projectId:f.main.id,consent:true,
    }),400);
    assert.equal(denied.error.code,'PLUGIN_ORIGIN');
  }
});

test('malformed manifest text returns a validation error before it reaches PostgreSQL',async t=>{
  const f=await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const broken={...manifest,name:'Панель '+String.fromCharCode(0xd802)};
  await response(await f.request(f.admin,base,'POST',{manifest:broken,projectId:f.main.id,consent:true}),400);
  const preview=await response<{name:string}>(await f.request(f.admin,base+'/preview','POST',{
    manifest:{...manifest,name:'Смена 🚚 — диспетчерская'},
  }),201);
  assert.equal(preview.name,'Смена 🚚 — диспетчерская');
});
