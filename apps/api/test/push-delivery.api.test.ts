import assert from 'node:assert/strict';
import {createDecipheriv,createECDH,createPublicKey,hkdfSync,randomBytes,randomUUID,verify} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {DeliveredEvent,Issue,Notification,Page,PushDeliveryDetails} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {allowViewerAssignment,issueFixture,response,type IssueTestUser} from './issues-fixture';

const origin = 'https://push-fixture:9443';
const path = '/notifications/push';
type Evidence = {authorization:string;encoding:string;ttl:string;topic:string;body:string};
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

function device(kinds = ['created']) {
  const endpoint = origin + '/' + randomUUID();
  const key = createECDH('prime256v1');
  const p256dh = key.generateKeys();
  const auth = randomBytes(16);
  return {
    input:{endpoint,p256dh:p256dh.toString('base64url'),auth:auth.toString('base64url'),kinds},
    async configure(status:number,holdMs=0) {
      assert.equal((await fetch(endpoint,{method:'PUT',body:JSON.stringify({status,holdMs})})).status,204);
    },
    messages:async () => response<Evidence[]>(await fetch(endpoint),200),
    decrypt(body:string) {
      const record = Buffer.from(body,'base64url');
      const salt = record.subarray(0,16);
      assert.equal(record.readUInt32BE(16),4096);
      const keyLength = record[20]!;
      assert.equal(keyLength,65);
      const serverKey = record.subarray(21,21+keyLength);
      const encrypted = record.subarray(21+keyLength);
      const derive = (secret:Buffer, salt:Buffer, info:Buffer, size:number) =>
        Buffer.from(hkdfSync('sha256',secret,salt,info,size));
      const ikm = derive(key.computeSecret(serverKey),auth,
        Buffer.concat([Buffer.from('WebPush: info\0'),p256dh,serverKey]),32);
      const decipher = createDecipheriv('aes-128-gcm',derive(ikm,salt,Buffer.from('Content-Encoding: aes128gcm\0'),16),
        derive(ikm,salt,Buffer.from('Content-Encoding: nonce\0'),12));
      decipher.setAuthTag(encrypted.subarray(-16));
      const value = Buffer.concat([decipher.update(encrypted.subarray(0,-16)),decipher.final()]);
      assert.equal(value.at(-1),2);
      return JSON.parse(value.subarray(0,-1).toString()) as unknown;
    },
  };
}

async function waitFor<T>(read:()=>Promise<T|undefined>,message:string) {
  const until = Date.now() + 12_000;
  do {
    const result = await read();
    if (result !== undefined) return result;
    await delay(50);
  } while (Date.now() < until);
  assert.fail(message);
}
const register = (f:Fixture,person:IssueTestUser,client:ReturnType<typeof device>) =>
  f.request(person,path,'POST',client.input).then(res => response<{id:string}>(res,201));
const createIssue = (f:Fixture,assignee:IssueTestUser) => f.request(f.admin,f.list,'POST',{
  title:'Разрешение на доставку — только участникам проекта «Север»',
  description:'Внутреннее описание задачи для закрытой команды',
  assigneeId:assignee.id,
}).then(res => response<Issue>(res,201));
const received = (client:ReturnType<typeof device>) =>
  waitFor(async () => (await client.messages())[0],'Eligible device did not receive a Web Push request');

test('RFC 8291 and RFC 8292: opaque push, distinct entity topics and replay deduplication',async t => {
  const f = await issueFixture(t);
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'ru'}), 200);
  await allowViewerAssignment(f.db);
  const client = device();
  const ignored = device(['commented']);
  const {id} = await register(f,f.member,client);
  await register(f,f.viewer,ignored);
  const {publicKey} = await response<{publicKey:string}>(await f.request(f.member,path),200);
  const issue = await createIssue(f,f.member);
  const message = await received(client);
  assert.equal(message.encoding,'aes128gcm');
  assert.ok(Number(message.ttl)>86_390 && Number(message.ttl)<=86_400,`default TTL ${message.ttl}`);
  assert.match(message.topic,/^[A-Za-z0-9_-]{32}$/);
  const match = /^vapid t=([\w.-]+),\s*k=([\w-]+)$/.exec(message.authorization);
  assert.ok(match);
  assert.equal(match[2],publicKey);
  const [head,claims,signature] = match[1]!.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(head!,'base64url').toString()),{typ:'JWT',alg:'ES256'});
  const decoded = JSON.parse(Buffer.from(claims!,'base64url').toString()) as {aud:string;exp:number};
  assert.equal(decoded.aud,origin);
  assert.ok(decoded.exp>Date.now()/1000 && decoded.exp<Date.now()/1000+86_400);
  const uncompressed = Buffer.from(publicKey,'base64url');
  assert.equal(uncompressed[0],4);
  assert.ok(verify('sha256',Buffer.from(head+'.'+claims),{dsaEncoding:'ieee-p1363',key:createPublicKey({
    format:'jwk',key:{kty:'EC',crv:'P-256',x:uncompressed.subarray(1,33).toString('base64url'),
      y:uncompressed.subarray(33,65).toString('base64url')},
  })},Buffer.from(signature!,'base64url')));
  const value = client.decrypt(message.body) as {version:number;id:string;language:string};
  assert.deepEqual(Object.keys(value).sort(),['id','language','version']);
  assert.equal(value.version,1);
  assert.equal(value.language,'ru');
  assert.match(value.id,/^[\da-f-]{36}$/);
  const {rows:[source]} = await f.db.pool.query<{id:string;position:string;writer_xid:string}>(
    "SELECT id,position,writer_xid FROM outbox_events WHERE type='issue.created' AND payload->>'issueId'=$1",[issue.id],
  );
  assert.ok(source);
  const caughtUp = () => waitFor(async () => {
    const {rowCount} = await f.db.pool.query(
      "SELECT 1 FROM outbox_consumers WHERE consumer='push.enqueue' AND (writer_xid,position)>=($1::xid8,$2::bigint)",
      [source.writer_xid,source.position],
    );
    return rowCount ? true : undefined;
  },'Push subscriber did not reach the event');
  await caughtUp();
  await f.db.pool.query("UPDATE outbox_consumers SET writer_xid=$1,position=$2::bigint-1 WHERE consumer='push.enqueue'",
    [source.writer_xid,source.position]);
  await caughtUp();
  assert.deepEqual((await f.db.pool.query('SELECT count(*)::int AS count FROM push_deliveries WHERE device_id=$1',[id])).rows,[{count:1}]);
  assert.equal((await client.messages()).length,1);
  const filtered = await createIssue(f,f.viewer);
  await waitFor(async () => {
    const {rowCount} = await f.db.pool.query(`
      SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.type='issue.created' AND e.payload->>'issueId'=$1
      WHERE c.consumer='push.enqueue' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[filtered.id]);
    return rowCount ? true : undefined;
  },'Push subscriber did not reach the event filtered by device preferences');
  assert.deepEqual(await ignored.messages(),[]);
  await response(await f.request(f.member, '/profile', 'PATCH', {language:'es'}), 200);
  await createIssue(f,f.member);
  const nextMessage = await waitFor(async () => (await client.messages())[1],'Second task did not produce a push');
  assert.notEqual(nextMessage.topic,message.topic);
  const {id: spanishDeliveryId, ...localized} = client.decrypt(nextMessage.body) as
    {version:number; id:string; language:string; locale:string};
  assert.match(spanishDeliveryId,/^[\da-f-]{36}$/);
  assert.deepEqual(localized, {version:1, language:'en', locale:'es'});
});

test('H1 push details recheck the device session, security level, and revoked project access',async t => {
  const f = await issueFixture(t);
  const client = device(['assigned','commented']);
  await register(f,f.member,client);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Полное название задачи для складской смены',assigneeId:null,
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key,'PATCH',{assigneeId:f.member.id}),200);
  const message = await received(client);
  const {id} = client.decrypt(message.body) as {id:string};
  const detailsPath = path+'/deliveries/'+id;
  const details = await f.request(f.member,detailsPath);
  assert.deepEqual(await response(details,200),{
    actor:'Архивариус Декораций',key:issue.key,title:issue.title,kind:'assigned',href:'/browse/'+issue.key,topic:message.topic,
  });
  assert.equal(details.headers.get('cache-control'),'no-store');
  const missing = await response(await f.request(f.member,path+'/deliveries/'+randomUUID()),404);
  for (const other of [f.viewer,f.admin,f.outsider])
    assert.deepEqual(await response(await f.request(other,detailsPath),404),missing);
  const {tokenHash} = await import('../src/core');
  const session = randomBytes(32).toString('hex');
  await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
    [f.member.id,tokenHash(session)]);
  assert.deepEqual(await response(await f.request({...f.member,cookie:'taskcup_session='+session},detailsPath),404),missing);
  for (const bad of ['мусор','%20','00000000-0000-0000-0000-000000000000x','a'.repeat(300)])
    await response(await f.request(f.member,path+'/deliveries/'+bad),400);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/comments','POST',{
    body:'Сверка заказов завершена, можно передавать на отгрузку',
  }),201);
  const commented = await waitFor(async () => (await client.messages())[1],'Comment did not produce a push');
  const commentPath = path+'/deliveries/'+(client.decrypt(commented.body) as {id:string}).id;
  assert.equal(commented.topic,message.topic);
  assert.deepEqual(await response(await f.request(f.member,commentPath),200),{
    actor:'Архивариус Декораций',key:issue.key,title:issue.title,kind:'commented',href:'/browse/'+issue.key,topic:message.topic,
  });
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Только администраторы',principals:['role:admin'],
  }),201);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  assert.deepEqual(await response(await f.request(f.member,detailsPath),404),missing);
  assert.deepEqual(await response(await f.request(f.member,commentPath),404),missing);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:null}),204);
  await response(await f.request(f.member,detailsPath),200);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  assert.deepEqual(await response(await f.request(f.member,detailsPath),404),missing);
  await response(await f.request(f.member,'/auth/logout','POST'),204);
  await response(await f.request(f.member,detailsPath),401);
});

test('a live device handover cuts off old deliveries and starts pushes for the new account',async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const client = device();
  await register(f,f.member,client);
  await createIssue(f,f.member);
  const {id:old} = client.decrypt((await received(client)).body) as {id:string};
  await response(await f.request(f.member,path+'/deliveries/'+old),200);
  await register(f,f.viewer,client);
  const skipped = await createIssue(f,f.member);
  const next = await createIssue(f,f.viewer);
  const message = await waitFor(async () => (await client.messages())[1],'Handover did not start new-account push delivery');
  const {id} = client.decrypt(message.body) as {id:string};
  const details = await response<PushDeliveryDetails>(await f.request(f.viewer,path+'/deliveries/'+id),200);
  assert.equal(details.key,next.key);
  const missing = await response(await f.request(f.viewer,path+'/deliveries/'+randomUUID()),404);
  assert.deepEqual(await response(await f.request(f.viewer,path+'/deliveries/'+old),404),missing);
  assert.deepEqual(await response(await f.request(f.member,path+'/deliveries/'+old),404),missing);
  assert.equal((await f.db.pool.query('SELECT 1 FROM push_deliveries WHERE issue_id=$1',[skipped.id])).rowCount,0);
  assert.equal((await client.messages()).length,2);
});

test('H1 sprint and release push details link to the current entity',async t => {
  const f = await issueFixture(t);
  const client = device(['sprintStarted','sprintCompleted','versionApprovalRequested']);
  await register(f,f.member,client);
  const {rows:[board]} = await f.db.pool.query<{id:string;version:number}>('SELECT id,version FROM boards WHERE project_id=$1',[f.main.id]);
  assert.ok(board);
  const boardPath = '/boards/'+board.id;
  const name = 'Сверка приёмки контейнеров';
  const sprint = await response<{id:string}>(await f.request(f.admin,boardPath+'/sprints','POST',{name}),201);
  const sprintPath = boardPath+'/sprints/'+sprint.id;
  const issue = await createIssue(f,f.member);
  await response(await f.request(f.admin,boardPath+'/move','POST',{
    version:board.version,issueIds:[issue.id],sprintId:sprint.id,
  }),200);
  await response(await f.request(f.admin,sprintPath+'/start','POST'),200);
  async function detailsAt(index:number) {
    const message = await waitFor(async () => (await client.messages())[index],'Entity did not produce a push');
    const {id} = client.decrypt(message.body) as {id:string};
    const {topic,...details} = await response<PushDeliveryDetails>(await f.request(f.member,path+'/deliveries/'+id),200);
    assert.equal(topic,message.topic);
    return details;
  }
  const started = await detailsAt(0);
  assert.deepEqual(started,{actor:'Архивариус Декораций',title:name,key:null,kind:'sprintStarted',href:boardPath+'?sprint='+sprint.id});
  await response(await f.request(f.admin,sprintPath+'/complete','POST',{nextSprintId:null}),200);
  const completed = await detailsAt(1);
  assert.deepEqual(completed,{actor:'Архивариус Декораций',title:name,key:null,kind:'sprintCompleted',
    href:'/projects/'+f.main.id+'/reports?kind=sprint&board='+board.id+'&sprint='+sprint.id});

  const versions = '/projects/'+f.main.id+'/versions';
  const releaseName = 'Обновление учёта тары';
  const release = await response<{id:string}>(await f.request(f.admin,versions,'POST',{name:releaseName}),201);
  await response(await f.request(f.admin,versions+'/'+release.id+'/approvers','PUT',{
    items:[{userId:f.member.id,description:'Проверить накладные'}],
  }),200);
  assert.deepEqual(await detailsAt(2),{actor:'Архивариус Декораций',title:releaseName,key:null,kind:'versionApprovalRequested',
    href:'/projects/'+f.main.id+'/releases/'+release.id});
});

test('M3 delayed events keep the configured push TTL until the age cutoff and remain in the feed',async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const client = device();
  const {id} = await register(f,f.member,client);
  const {PushEnqueue} = await import('../src/modules/push/enqueue');
  const enqueue = f.app.get(PushEnqueue);
  enqueue.onModuleDestroy();
  await f.db.pool.query("UPDATE push_devices SET created_at=now()-interval '4 days' WHERE id=$1",[id]);
  await response(await f.request(f.admin,'/admin/push','PATCH',{
    version:1,ttlSeconds:3600,maxAgeSeconds:172800,additionalHosts:[],
  }),200);
  const recent = await createIssue(f,f.member);
  const stale = await createIssue(f,f.member);
  for (const [issue,seconds] of [[recent,20*60],[stale,3*86400]] as const) {
    const {rows:[event]} = await f.db.pool.query<DeliveredEvent>(`UPDATE outbox_events
      SET created_at=now()-$2*interval '1 second' WHERE type='issue.created' AND payload->>'issueId'=$1
      RETURNING id,type,payload`,[issue.id,seconds]);
    assert.ok(event);
    await enqueue.enqueue(event,new AbortController().signal);
  }
  const message = await received(client);
  assert.equal(Number(message.ttl),3600);
  assert.equal((await f.db.pool.query('SELECT 1 FROM push_deliveries WHERE issue_id=$1',[stale.id])).rowCount,0);
  await waitFor(async () => {
    const feed = await response<Page<Notification>>(await f.request(f.member,'/notifications'),200);
    return [recent,stale].every(issue => feed.items.some(entry => entry.issue?.key===issue.key)) || undefined;
  },'The notification feed must still include events outside the push age cutoff');
});

test('provider outage leaves other owners eligible; retry skips a task that became hidden',async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const slow = device();
  const healthy = device();
  const {id} = await register(f,f.member,slow);
  await register(f,f.viewer,healthy);
  await slow.configure(503,1800);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',{
    name:'Внутреннее согласование',principals:['role:admin'],
  }),201);
  const issue = await createIssue(f,f.member);
  await received(slow);
  await createIssue(f,f.viewer);
  await received(healthy);
  await response(await f.request(f.admin,'/issues/'+issue.key+'/security','PUT',{levelId:level.id}),204);
  await slow.configure(201);
  await waitFor(async () => {
    const {rows:[job]} = await f.db.pool.query<{state:string}>('SELECT state FROM push_deliveries WHERE device_id=$1',[id]);
    return job?.state==='skipped' ? true : undefined;
  },'Retry did not drop the newly hidden event');
  assert.equal((await slow.messages()).length,1);
});

test('provider expiry and logout during an in-flight failure remove deliveries and device secrets',async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const expired = device();
  const revoked = device();
  const {id:expiredId} = await register(f,f.member,expired);
  const {id:revokedId} = await register(f,f.viewer,revoked);
  await expired.configure(410);
  await revoked.configure(503,1200);
  await createIssue(f,f.member);
  await received(expired);
  await createIssue(f,f.viewer);
  await received(revoked);
  await response(await f.request(f.viewer,'/auth/logout','POST'),204);
  await waitFor(async () => {
    const {rowCount} = await f.db.pool.query('SELECT 1 FROM push_devices WHERE id=ANY($1::uuid[])',[[expiredId,revokedId]]);
    return rowCount===0 ? true : undefined;
  },'Expired and revoked subscriptions still exist');
  assert.equal((await f.db.pool.query('SELECT 1 FROM push_deliveries WHERE device_id=ANY($1::uuid[])',[[expiredId,revokedId]])).rowCount,0);
  assert.equal((await f.db.pool.query("SELECT 1 FROM integration_secrets WHERE namespace='push-device' AND reference=ANY($1::text[])",
    [[expiredId,revokedId]])).rowCount,0);
  await delay(1600);
  assert.equal((await revoked.messages()).length,1);
});

test('an interrupted Web Push attempt resumes on a new replica with the same notification id',async t => {
  const f = await issueFixture(t);
  const client = device();
  const {id} = await register(f,f.member,client);
  await client.configure(503,1800);
  await createIssue(f,f.member);
  const first = await received(client);
  const {PushDelivery} = await import('../src/modules/push/delivery');
  await f.app.get(PushDelivery).onModuleDestroy();
  assert.deepEqual((await f.db.pool.query('SELECT state,attempts FROM push_deliveries WHERE device_id=$1',[id])).rows,
    [{state:'waiting',attempts:1}]);
  await client.configure(201);
  const second = await createApp();
  try {
    await second.listen(0,'127.0.0.1');
    await f.db.pool.query("UPDATE push_delivery_owners SET lease_until=statement_timestamp()-interval '1 second' WHERE owner_id=$1",
      [f.member.id]);
    const repeated = await waitFor(async () => (await client.messages())[1],'Replacement did not reclaim the interrupted turn');
    assert.equal(repeated.topic,first.topic);
    assert.equal(repeated.authorization,first.authorization);
    assert.deepEqual(client.decrypt(repeated.body),client.decrypt(first.body));
    await waitFor(async () => {
      const {rows:[job]} = await f.db.pool.query<{state:string;attempts:number}>(
        'SELECT state,attempts FROM push_deliveries WHERE device_id=$1',[id]);
      return job?.state==='sent' && job.attempts===2 ? true : undefined;
    },'Replacement did not complete the interrupted delivery');
  } finally {
    await second.close();
  }
});

test('a saturated device owner leaves another owner’s quota available',async t => {
  const previous = process.env.PUSH_OWNER_QUEUE_LIMIT;
  process.env.PUSH_OWNER_QUEUE_LIMIT = '2';
  t.after(() => {
    if (previous===undefined) delete process.env.PUSH_OWNER_QUEUE_LIMIT;
    else process.env.PUSH_OWNER_QUEUE_LIMIT = previous;
  });
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  await register(f,f.member,device());
  await register(f,f.viewer,device());
  const {PushDelivery} = await import('../src/modules/push/delivery');
  await f.app.get(PushDelivery).onModuleDestroy();
  for (let number = 0; number < 4; number++) await createIssue(f,f.member);
  const last = await createIssue(f,f.viewer);
  await waitFor(async () => {
    const {rowCount} = await f.db.pool.query(`
      SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.type='issue.created' AND e.payload->>'issueId'=$1
      WHERE c.consumer='push.enqueue' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[last.id]);
    return rowCount ? true : undefined;
  },'Push subscriber did not enqueue recent events');
  const {rows} = await f.db.pool.query<{owner_id:string;count:number}>(
    "SELECT owner_id,count(*)::int FROM push_deliveries WHERE state='waiting' GROUP BY owner_id",
  );
  assert.deepEqual(new Map(rows.map(row => [row.owner_id,row.count])),new Map([[f.member.id,2],[f.viewer.id,1]]));
});
