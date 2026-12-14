import assert from 'node:assert/strict';
import {createECDH, randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue,OfflineLease} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

const endpoint = 'https://push-fixture:9443/' + randomUUID();
const root = '/notifications/push';
type Device = {id:string; version:number; kinds:string[]; currentSession:boolean};

function registration(kinds = ['assigned','mentioned']) {
  const client = createECDH('prime256v1');
  return {endpoint, p256dh:client.generateKeys().toString('base64url'),
    auth:randomBytes(16).toString('base64url'), kinds};
}

test('web push devices are session-owned, versioned, and safe to list', async t => {
  const f = await issueFixture(t);
  const config = await response<{publicKey:string; devices:Device[]}>(await f.request(f.member,root),200);
  assert.equal(Buffer.from(config.publicKey,'base64url').length,65);
  assert.deepEqual(config.devices,[]);
  const input = registration();
  const device = await response<Device>(await f.request(f.member,root,'POST',input),201);
  assert.deepEqual(Object.keys(device).sort(),['createdAt','currentSession','id','kinds','version']);
  assert.equal(device.currentSession,true);
  assert.deepEqual(device.kinds,input.kinds);
  assert.equal((await response<Device>(await f.request(f.member,root,'POST',input),201)).id,device.id);
  const listed = await response<typeof config>(await f.request(f.member,root),200);
  assert.equal(listed.publicKey,config.publicKey);
  assert.deepEqual(listed.devices,[device]);
  const url = root + '/' + device.id;
  const update = {version:device.version,kinds:['created','commented']};
  const unknown = await response(await f.request(f.outsider,root + '/' + randomUUID(),'PATCH',update),404);
  assert.deepEqual(await response(await f.request(f.outsider,url,'PATCH',update),404),unknown);
  await rejected(await f.request(f.member,root + '/мусор','DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,root,'POST',{...input,p256dh:'A'.repeat(87)}),400,'INVALID_INPUT');
  await rejected(await f.request(f.member,root,'POST',{...input,endpoint:'https://169.254.169.254'}),400,'OUTBOUND_ADDRESS');
  await rejected(await f.request(f.member,root,'POST',{...input,endpoint:'http://push-fixture:9443'}),400,'INVALID_INPUT');
  const updated = await response<Device>(await f.request(f.member,url,'PATCH',update),200);
  assert.deepEqual(updated.kinds,update.kinds);
  await rejected(await f.request(f.member,url,'PATCH',update),409,'CONFLICT');
  const token = 'trk_'+randomBytes(32).toString('base64url');
  await f.db.pool.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
    VALUES($1,$2,'Отчёты доставки',ARRAY['read','write'],statement_timestamp()+interval '1 day')`,
  [f.member.id,tokenHash(token)]);
  await rejected(await fetch(f.base+root,{headers:{authorization:'Bearer '+token}}),403,'FORBIDDEN');
  const {rows:audit} = await f.db.pool.query<{action:string;object_id:string}>(
    "SELECT action,object_id FROM audit_entries WHERE actor_id=$1 AND action='push.manage'",[f.member.id],
  );
  assert.ok(audit.some(item=>item.object_id===device.id));
  assert.doesNotMatch(JSON.stringify(audit),/(?:https:\/\/|push-fixture)/);
  await rejected(await f.request(f.member,url,'DELETE',{unknown:true}),400,'INVALID_INPUT');
  const next = {...registration(),endpoint:endpoint+'/renewed',userId:f.member.id};
  await rejected(await f.request(f.member,root,'POST',{...next,replace:{id:device.id,version:device.version}}),409,'CONFLICT');
  assert.equal((await response<typeof config>(await f.request(f.member,root),200)).devices[0]?.id,device.id);
  const replacement = await response<Device>(await f.request(f.member,root,'POST',{
    ...next,kinds:updated.kinds,replace:{id:device.id,version:updated.version},
  }),201);
  assert.notEqual(replacement.id,device.id);
  assert.deepEqual(replacement.kinds,updated.kinds);
  await rejected(await f.request(f.member,url,'DELETE'),404,'NOT_FOUND');
  await response(await f.request(f.member,'/auth/logout','POST'),204);
  assert.deepEqual((await f.db.pool.query('SELECT count(*)::int AS count FROM push_devices')).rows,[{count:0}]);
});

test('offline lease validates recent issue access and ten parallel draft replays create one work item', async t => {
  const f = await issueFixture(t);
  const lease = '/pwa/offline-lease';
  const draft = '/pwa/projects/' + f.main.id + '/drafts';
  const body = {id:randomUUID(),userId:f.member.id,issue:{title:'Подготовить возвраты со склада',description:'Проверить накладные и упаковку.'}};
  await rejected(await f.request(f.member,lease+'?issues=мусор'),400,'INVALID_INPUT');
  const replies = await Promise.all(Array.from({length:10},()=>f.request(f.member,draft,'POST',body)));
  const [created,...replayed] = await Promise.all(replies.map(result=>response<Issue>(result,201)));
  assert.ok(created);
  assert.deepEqual(new Set(replayed.map(issue=>issue.id)),new Set([created.id]));
  assert.deepEqual((await f.db.pool.query('SELECT id FROM issues WHERE project_id=$1 AND title=$2',
    [f.main.id,body.issue.title])).rows,[{id:created.id}]);
  assert.equal((await response<Issue>(await f.request(f.member,draft,'POST',body),201)).id,created.id);
  const snapshot = await response<OfflineLease>(await f.request(f.member,lease+'?issues='+created.id),200);
  assert.deepEqual(snapshot.issueIds,[created.id]);
  assert.ok(Date.parse(snapshot.expiresAt ?? '')>Date.now());
  const issue = {id:created.id,key:created.key,title:created.title,status:created.status.name,description:body.issue.description};
  assert.deepEqual(snapshot.issues,[issue]);
  const title = 'Проверить накладные после смены поставщика';
  await response(await f.request(f.member,'/issues/'+created.key,'PATCH',{title}),200);
  assert.deepEqual((await response<OfflineLease>(await f.request(f.member,lease+'?issues='+created.id),200)).issues,[{...issue,title}]);
  const hidden = await response<OfflineLease>(await f.request(f.outsider,lease+'?issues='+created.id),200);
  const missing = await response<OfflineLease>(await f.request(f.outsider,lease+'?issues='+randomUUID()),200);
  assert.deepEqual({ids:hidden.issueIds,issues:hidden.issues},{ids:missing.issueIds,issues:missing.issues});
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Служебное согласование',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+created.key+'/security','PUT',{levelId:level.id}),204);
  const restricted = await response<OfflineLease>(await f.request(f.admin,lease+'?issues='+created.id),200);
  assert.deepEqual(restricted.issueIds,[]);
  assert.deepEqual(restricted.issues,[]);
  await rejected(await f.request(f.member,draft,'POST',body),409,'OFFLINE_DRAFT_SUBMITTED');
  await rejected(await f.request(f.member,draft,'POST',{...body,userId:f.admin.id}),409,'CONFLICT');
  const fixed = {id:randomUUID(),userId:f.member.id,issue:{title:'Сверить накладные после восстановления сети'}};
  await rejected(await f.request(f.member,draft,'POST',{...fixed,issue:{...fixed.issue,typeId:randomUUID()}}),404,'NOT_FOUND');
  const sent = await response<Issue>(await f.request(f.member,draft,'POST',fixed),201);
  await response(await f.request(f.admin,'/issues/'+sent.key,'DELETE'),204);
  await rejected(await f.request(f.member,draft,'POST',fixed),409,'OFFLINE_DRAFT_SUBMITTED');
});
