import assert from 'node:assert/strict';
import test from 'node:test';
import {randomUUID} from 'node:crypto';
import {issueFixture,rejected,response} from './issues-fixture';
import {until} from './fixtures/webhooks';

const definition={feature:'definition',term:'Ретрай с экспоненциальной задержкой',language:'ru'};
const config={
  version:1, enabled:true, features:['definition'], monthlyUserCredits:1,monthlySiteCredits:2,
  provider:'openai',endpoint:'http://ai-fixture:8058/service-'+randomUUID()+'/v1',
  model:'taskcup-demo',embeddingModel:null,apiKey:'test-taskcup-provider-secret',
};

test('AI is disabled on upgrade and only system administrators can enable it with a sealed credential',async t=>{
  const f=await issueFixture(t);
  await response(await f.request(f.member,'/admin/ai'),403);
  await rejected(await f.request(f.member,'/ai/jobs','POST',definition),409,'AI_DISABLED');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const read=()=>f.request(f.admin,'/admin/ai');
  const save=(body:unknown)=>f.request(f.admin,'/admin/ai','PUT',body);
  await response(await save({...config,endpoint:'https://user:password@provider.example.test/'}),400);
  await response(await save({...config,apiKey:'bad\r\nvalue'}),400);
  const enabled=await response<{keyConfigured:boolean;version:number}>(await save(config),200);
  assert.equal(enabled.version,2);
  assert.equal(enabled.keyConfigured,true);
  await response(await save(config),409);
  assert.ok(!(await (await read()).text()).includes(config.apiKey));
  const {rows:[stored]}=await f.db.pool.query<{ciphertext:Buffer}>(
    "SELECT ciphertext FROM integration_secrets WHERE namespace='ai.provider'");
  assert.ok(stored?.ciphertext?.length);
  assert.ok(!stored.ciphertext.includes(config.apiKey));
  assert.equal((await f.db.pool.query("SELECT FROM audit_entries WHERE action='ai.manage'")).rowCount,1);
  assert.equal((await f.db.pool.query("SELECT FROM outbox_events WHERE type='ai.settings.changed'")).rowCount,1);
});

test('AI reserves the monthly quota atomically, returns a private job and validates all request data',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  await response(await f.request(f.admin,'/admin/ai','PUT',config),200);
  await response(await f.request(f.member,'/ai/jobs','POST',{...definition,term:'\u0000'}),400);
  await response(await f.request(f.member,'/ai/jobs','POST',{...definition,term:{text:'Ошибка'}}),400);
  const calls=await Promise.all(Array.from({length:4},()=>f.request(f.member,'/ai/jobs','POST',definition)));
  assert.deepEqual(calls.map(r=>r.status).sort(),[202,429,429,429]);
  const job=await calls.find(r=>r.status===202)!.json() as {id:string;status:string};
  assert.equal(job.status,'queued');
  await response(await f.request(f.viewer,'/ai/jobs/'+job.id),404);
  await response(await f.request(f.member,'/ai/jobs/'+randomUUID()),404);
  await response(await f.request(f.member,'/ai/jobs/not-a-uuid'),400);
  const owner=await response<{id:string}>(await f.request(f.member,'/ai/jobs/'+job.id),200);
  assert.equal(owner.id,job.id);
  const completed=await until(async()=>{
    const result=await response<{status:string;error?:string}>(await f.request(f.member,'/ai/jobs/'+job.id),200);
    if (result.status==='failed' || result.status==='succeeded') return result;
  }, 'The local AI provider did not finish the reserved job', 12_000);
  assert.equal(completed.status,'succeeded',completed.error);
  const usage=await response<{user:{credits:number}}>(await f.request(f.member,'/ai/usage'),200);
  assert.equal(usage.user.credits,1);
});

test('AI rejects loopback and internal provider addresses on save regardless of HTTP scheme',async t=>{
  const f=await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const save=(body:unknown)=>f.request(f.admin,'/admin/ai','PUT',body);
  for (const host of ['[::1]','127.0.0.1','10.32.4.9','[fd12:3456::1]','localhost']) {
    for (const scheme of ['http','https']) {
      const endpoint=scheme+'://'+host+'/v1';
      await response(await save({...config,endpoint}),400);
      await response(await save({...config,embeddingProvider:'openai',embeddingEndpoint:endpoint,embeddingModel:'embedding'}),400);
    }
  }
  assert.equal((await response<{version:number}>(await f.request(f.admin,'/admin/ai'),200)).version,1);
  await response(await save(config),200);
});
