import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue,Page,Retroscan} from '@taskcup/shared';
import {RetroscanWorker} from '../src/modules/security-detect/retroscan';
import {alertsOf,detectionSettings,manualScanQueue,securityAdmin,uploadAttachment} from './fixtures/security-detect';
import {issueFixture,response} from './issues-fixture';

const route = '/admin/security-detect/retroscans';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function manualRetroscans(f:Fixture) {
  const worker = f.app.get(RetroscanWorker);
  await worker.onModuleDestroy();
  return worker;
}

test('1 a retroscan finds secrets written before scanning was on, resumes after an interrupted portion and can be cancelled',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const worker = await manualRetroscans(f);
  const queue = await manualScanQueue(f);
  await detectionSettings(f,{dlpEnabled:false});
  const field = await response<{id:string}>(await f.request(f.admin,'/custom-fields','POST',{name:'Реквизиты доступа',kind:'textarea'}),201);
  const token = 'ghp_'+'R'.repeat(36);
  const issues:Issue[] = [];
  for (let i=0;i<150;i++)
    issues.push(await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Поставка '+i,description:i===7 ? 'Ключ '+token : 'Обычная задача'}),201));
  await response(await f.request(f.member,'/issues/'+issues[20]!.key+'/comments','POST',{body:'Пароль: password = Sup3rS3cretValue'}),201);
  await response(await f.request(f.member,'/issues/'+issues[30]!.key,'PATCH',{extensions:{customFields:{[field.id]:'почта склада sklad@example.test'}}}),200);
  await uploadAttachment(f,issues[40]!.key,'выгрузка.env','AWS_KEY=AKIA'+'Q'.repeat(16)+'\n');
  await detectionSettings(f,{dlpEnabled:true});
  assert.equal((await alertsOf(f,'dlp')).length,0);
  await response(await f.request(f.member,route,'POST',{projectId:f.main.id}),403);
  await response(await f.request(f.admin,route,'POST',{projectId:'нет'}),400);
  await response(await f.request(f.admin,route,'POST',{projectId:crypto.randomUUID()}),404);
  const job = await response<Retroscan>(await f.request(f.admin,route,'POST',{projectId:f.main.id}),201);
  assert.ok(job.total>=152);
  await response(await f.request(f.admin,route,'POST',{projectId:f.main.id}),409);
  assert.equal(await worker.advance(),true);
  const first = await response<Retroscan>(await f.request(f.admin,route+'/'+job.id),200);
  assert.deepEqual([first.state,first.phase,first.processed],['running','issues',100]);
  // A replica that died after claiming leaves the lease to expire; the next turn continues from the saved cursor.
  await f.db.pool.query(`UPDATE security_detect_retroscans SET ready_at=clock_timestamp()+interval '2 minutes' WHERE id=$1`,[job.id]);
  assert.equal(await worker.advance(),false);
  await f.db.pool.query('UPDATE security_detect_retroscans SET ready_at=now() WHERE id=$1',[job.id]);
  while (await worker.advance()) { /* drain portions */ }
  await queue.drain();
  await f.db.pool.query('UPDATE security_detect_retroscans SET ready_at=now() WHERE id=$1',[job.id]);
  while (await worker.advance()) { /* collect attachment results */ }
  const done = await response<Retroscan>(await f.request(f.admin,route+'/'+job.id),200);
  assert.deepEqual([done.state,done.phase],['completed','done']);
  assert.ok(done.processed>=152);
  const found = await alertsOf(f,'dlp');
  const byIssue = new Map(found.map(alert=>[alert.issueId,alert]));
  assert.deepEqual(byIssue.get(issues[7]!.id)?.evidence.classifications,['accessToken']);
  assert.deepEqual(byIssue.get(issues[20]!.id)?.evidence.classifications,['embeddedCredential']);
  assert.equal(byIssue.get(issues[30]!.id)?.fieldId,field.id);
  assert.deepEqual(byIssue.get(issues[40]!.id)?.evidence.classifications,['accessToken']);
  assert.equal(found.length,4);
  const again = await response<Retroscan>(await f.request(f.admin,route,'POST',{projectId:null}),201);
  await response(await f.request(f.admin,route+'/'+again.id,'PATCH',{version:again.version+1,state:'cancelled'}),409);
  const cancelled = await response<Retroscan>(await f.request(f.admin,route+'/'+again.id,'PATCH',{version:again.version,state:'cancelled'}),200);
  assert.equal(cancelled.state,'cancelled');
  assert.equal(await worker.advance(),false);
  await response(await f.request(f.admin,route+'/'+again.id,'PATCH',{version:cancelled.version,state:'cancelled'}),409);
  await response(await f.request(f.admin,route+'/'+crypto.randomUUID()),404);
  const listed = await response<Page<Retroscan>>(await f.request(f.admin,route),200);
  assert.deepEqual(listed.items.map(item=>item.id),[again.id,job.id]);
});

test('1 scopes take turns: a small project finishes while a large site scan is still running',async t=>{
  const f = await issueFixture(t);
  await securityAdmin(f);
  const worker = await manualRetroscans(f);
  const other = await f.project('SIDE');
  for (let i=0;i<5;i++) await response(await f.request(f.admin,'/projects/'+other.id+'/issues','POST',{title:'Боковая '+i}),201);
  for (let i=0;i<250;i++) await response(await f.request(f.member,f.list,'POST',{title:'Основная '+i}),201);
  const site = await response<Retroscan>(await f.request(f.admin,route,'POST',{projectId:null}),201);
  const side = await response<Retroscan>(await f.request(f.admin,route,'POST',{projectId:other.id}),201);
  for (let turn=0;turn<6;turn++) await worker.advance();
  const states = await Promise.all([site.id,side.id].map(async id=>(await response<Retroscan>(await f.request(f.admin,route+'/'+id),200)).state));
  assert.deepEqual(states,['running','completed']);
});
