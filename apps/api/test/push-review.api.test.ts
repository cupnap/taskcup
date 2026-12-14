import assert from 'node:assert/strict';
import {createECDH, randomBytes, randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const origin = 'https://push-fixture:9443';
const pushPath = '/notifications/push';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;

function registration(kinds = ['created','assigned'], endpoint = origin + '/' + randomUUID()) {
  return {endpoint, p256dh:createECDH('prime256v1').generateKeys().toString('base64url'),
    auth:randomBytes(16).toString('base64url'), kinds};
}
const messages = async (endpoint:string) => (await fetch(endpoint)).json() as Promise<unknown[]>;
const draftPath = (projectId:string) => '/pwa/projects/' + projectId + '/drafts';
const draft = (userId:string, title = 'Черновик: проверить пломбы на складе №3') =>
  ({id:randomUUID(),userId,issue:{title,description:'Описание черновика с кириллицей.'}});
async function body(res:Response) { return {status:res.status, body:await res.text()}; }
async function issueCount(f:Fixture, projectId:string, title:string) {
  const {rows:[row]} = await f.db.pool.query<{count:number}>(
    'SELECT count(*)::int AS count FROM issues WHERE project_id=$1 AND title=$2',[projectId,title]);
  return row!.count;
}

test('draft after losing project membership is not created and answers like a missing project', async t => {
  const f = await issueFixture(t);
  const saved = draft(f.member.id);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  await f.db.pool.query("SELECT pg_notify('permissions','x')");
  const lost = await body(await f.request(f.member,draftPath(f.main.id),'POST',saved));
  const missing = await body(await f.request(f.member,draftPath(randomUUID()),'POST',{...saved,id:randomUUID()}));
  t.diagnostic('lost=' + JSON.stringify(lost) + ' missing=' + JSON.stringify(missing));
  assert.equal(await issueCount(f,f.main.id,saved.issue.title),0);
  assert.equal(lost.status,404);
  assert.deepEqual(lost,missing);
});

test('replay of a submitted draft after losing access does not return the issue', async t => {
  const f = await issueFixture(t);
  const saved = draft(f.member.id);
  const created = await response<{id:string;key:string}>(await f.request(f.member,draftPath(f.main.id),'POST',saved),201);
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2',[f.main.id,f.member.id]);
  const replay = await body(await f.request(f.member,draftPath(f.main.id),'POST',saved));
  t.diagnostic('replay=' + JSON.stringify(replay));
  assert.ok(replay.status>=400 && replay.status<500);
  assert.doesNotMatch(replay.body,new RegExp(created.key));
});

test('drafts reject garbage with 4xx and never 5xx', async t => {
  const f = await issueFixture(t);
  const ok = draft(f.member.id);
  const cases:[string,string,unknown][] = [
    ['garbage path', draftPath('мусор'), ok],
    ['null body', draftPath(f.main.id), null],
    ['array body', draftPath(f.main.id), []],
    ['missing issue', draftPath(f.main.id), {id:randomUUID(),userId:f.member.id}],
    ['empty title', draftPath(f.main.id), {...ok,id:randomUUID(),issue:{title:''}}],
    ['huge title', draftPath(f.main.id), {...ok,id:randomUUID(),issue:{title:'Я'.repeat(100_000)}}],
    ['extra field', draftPath(f.main.id), {...ok,id:randomUUID(),extra:true}],
    ['bad draft id', draftPath(f.main.id), {...ok,id:'мусор'}],
    ['unknown type', draftPath(f.main.id), {...ok,id:randomUUID(),issue:{title:'Тест',typeId:randomUUID()}}],
    ['unknown assignee', draftPath(f.main.id), {...ok,id:randomUUID(),issue:{title:'Тест',assigneeId:randomUUID()}}],
  ];
  const results:Record<string,{status:number;body:string}> = {};
  for (const [name,path,payload] of cases) {
    const res = await f.request(f.member,path,'POST',payload);
    results[name] = await body(res);
  }
  t.diagnostic(JSON.stringify(results));
  for (const [name,result] of Object.entries(results)) assert.ok(result.status>=400 && result.status<500,name+' '+result.status);
});

test('draft to an archived project and draft id reused in another project', async t => {
  const f = await issueFixture(t);
  const other = await f.project('DOCK');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[other.id,f.member.id]);
  const saved = draft(f.member.id);
  await response(await f.request(f.member,draftPath(f.main.id),'POST',saved),201);
  const moved = await body(await f.request(f.member,draftPath(other.id),'POST',saved));
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[other.id]);
  const archived = await body(await f.request(f.member,draftPath(other.id),'POST',draft(f.member.id,'В архивный проект')));
  t.diagnostic('moved=' + JSON.stringify(moved) + ' archived=' + JSON.stringify(archived));
  assert.equal(moved.status,409);
  assert.equal(archived.status,409);
  assert.match(archived.body,/PROJECT_ARCHIVED/);
  assert.equal(await issueCount(f,other.id,'В архивный проект'),0);
});

test('offline lease rejects garbage and drops archived/hidden issues', async t => {
  const f = await issueFixture(t);
  const issue = await response<{id:string;key:string}>(await f.request(f.member,f.list,'POST',{title:'Снимок для офлайна'}),201);
  const ids = Array.from({length:21},()=>randomUUID()).join(',');
  const results = {
    tooMany:await body(await f.request(f.member,'/pwa/offline-lease?issues='+ids)),
    unknownParam:await body(await f.request(f.member,'/pwa/offline-lease?x=1')),
    repeated:await body(await f.request(f.member,'/pwa/offline-lease?issues='+issue.id+'&issues='+issue.id)),
    emptyItems:await body(await f.request(f.member,'/pwa/offline-lease?issues=,,')),
    upper:await body(await f.request(f.member,'/pwa/offline-lease?issues='+issue.id.toUpperCase())),
  };
  t.diagnostic(JSON.stringify(results));
  for (const [name,result] of Object.entries(results)) assert.ok(result.status<500,name+' '+result.status);
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1',[f.main.id]);
  const lease = await response<{issueIds:string[]}>(await f.request(f.member,'/pwa/offline-lease?issues='+issue.id),200);
  assert.deepEqual(lease.issueIds,[]);
});

test('push registration garbage and address checks', async t => {
  const f = await issueFixture(t);
  const cases:Record<string,unknown> = {
    loopback6:registration(undefined,'https://[::1]/push'),
    loopback4:registration(undefined,'https://127.0.0.1/push'),
    mappedAddress:registration(undefined,'https://[::ffff:8efa:4aaa]/push'),
    hexAddress:registration(undefined,'https://0x7f000001/push'),
    decimalAddress:registration(undefined,'https://2130706433/push'),
    metadataName:registration(undefined,'https://metadata.google.internal/push'),
    localhostName:registration(undefined,'https://localhost/push'),
    userinfo:registration(undefined,'https://user:secret@push-fixture:9443/'+randomUUID()),
    userinfoTrustedName:registration(undefined,'https://fcm.googleapis.com@evil.example/x'),
    userinfoTrustedHost:registration(undefined,'https://user@fcm.googleapis.com/x'),
    providerAsPath:registration(undefined,'https://evil.example/fcm.googleapis.com'),
    providerMixedAlphabet:registration(undefined,'https://fcm.googleаpis.com/x'),
    providerPunycode:registration(undefined,'https://xn--fcm-googleapis-abc.com/x'),
    providerHttp:registration(undefined,'http://fcm.googleapis.com/x'),
    providerEncodedDot:registration(undefined,'https://fcm.googleapis.com%2eevil.example/x'),
    providerBackslash:registration(undefined,'https://fcm.googleapis.com\\@evil.example/x'),
    providerSuffix:registration(undefined,'https://web.push.apple.com.evil.example/x'),
    providerUnapprovedWindows:registration(undefined,'https://evilnotify.windows.com/x'),
    wrongFixturePort:registration(undefined,'https://push-fixture:9444/x'),
    nullBody:null, arrayBody:[], stringBody:'x',
    badKinds:{...registration(),kinds:['assigned','assigned']},
    unknownKind:{...registration(),kinds:['nonsense']},
  };
  const results:Record<string,{status:number;body:string}> = {};
  for (const [name,payload] of Object.entries(cases)) results[name] = await body(await f.request(f.member,pushPath,'POST',payload));
  results.patchGarbage = await body(await f.request(f.member,pushPath+'/'+randomUUID(),'PATCH',{version:0,kinds:[]}));
  results.deleteString = await body(await f.request(f.member,pushPath+'/'+randomUUID(),'DELETE','x'));
  results.getQuery = await body(await f.request(f.member,pushPath+'?x=1'));
  t.diagnostic(JSON.stringify(results));
  for (const [name,result] of Object.entries(results)) assert.ok(result.status>=400 && result.status<500,name+' '+result.status);
});

test('same browser endpoint for a second account while the first session is expired but not deleted', async t => {
  const f = await issueFixture(t);
  const shared = registration();
  await response(await f.request(f.member,pushPath,'POST',shared),201);
  await f.db.pool.query("UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE user_id=$1",[f.member.id]);
  const second = await body(await f.request(f.viewer,pushPath,'POST',{...registration(),endpoint:shared.endpoint}));
  t.diagnostic('second account on same endpoint=' + JSON.stringify(second));
  assert.equal(second.status,201);
  assert.equal((await f.db.pool.query('SELECT 1 FROM push_devices WHERE user_id=$1',[f.member.id])).rowCount,0);
});

test('a live shared subscription transfers only with proof of the existing browser keys', async t => {
  const f = await issueFixture(t);
  const shared = registration();
  const original = await response<{id:string}>(await f.request(f.member,pushPath,'POST',shared),201);
  const impostor = registration(undefined,shared.endpoint);
  for (const payload of [impostor,{...shared,auth:impostor.auth},{...shared,p256dh:impostor.p256dh}])
    await rejected(await f.request(f.viewer,pushPath,'POST',payload),409,'CONFLICT');
  await rejected(await f.request(f.viewer,pushPath+'/'+original.id,'PATCH',{version:1,kinds:['assigned']}),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,pushPath+'/'+original.id,'DELETE'),404,'NOT_FOUND');
  const before = await response<{devices:{id:string}[]}>(await f.request(f.member,pushPath),200);
  assert.deepEqual(before.devices.map(device=>device.id),[original.id]);
  const next = await response<{id:string}>(await f.request(f.viewer,pushPath,'POST',shared),201);
  assert.notEqual(next.id,original.id);
  const {devices} = await response<{devices:unknown[]}>(await f.request(f.member,pushPath),200);
  assert.deepEqual(devices,[]);
  assert.equal((await f.db.pool.query("SELECT 1 FROM integration_secrets WHERE namespace='push-device' AND reference=$1",[original.id])).rowCount,0);
});

test('admin can update push policy with a version, and only approved provider hosts are accepted', async t => {
  const f = await issueFixture(t);
  const outboundAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = [outboundAllowlist,'private-push.example.net','127.0.0.1'].filter(Boolean).join(',');
  t.after(() => {
    if (outboundAllowlist===undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = outboundAllowlist;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const settings = '/admin/push';
  assert.equal((await f.request(f.member,settings)).status,403);
  const current = await response<{version:number;ttlSeconds:number;maxAgeSeconds:number;additionalHosts:string[]}>(
    await f.request(f.admin,settings),200);
  assert.deepEqual(current,{version:1,ttlSeconds:86400,maxAgeSeconds:259200,additionalHosts:[]});
  const next = {...current,ttlSeconds:3600,maxAgeSeconds:172800,additionalHosts:['notify.example.net','private-push.example.net']};
  for (const payload of [null,{...next,maxAgeSeconds:3000},{...next,additionalHosts:['metadata.google.internal']},
    {...next,additionalHosts:['*.example.net']},{...next,additionalHosts:['127.0.0.1']}]) {
    await rejected(await f.request(f.admin,settings,'PATCH',payload),400,'INVALID_INPUT');
  }
  assert.equal((await f.request(f.member,settings,'PATCH',next)).status,403);
  await response(await f.request(f.admin,settings,'PATCH',next),200);
  await rejected(await f.request(f.admin,settings,'PATCH',next),409,'CONFLICT');
  for (const host of ['fcm.googleapis.com','web.push.apple.com','updates.push.services.mozilla.com','wns.notify.windows.com','notify.example.net']) {
    // No provider receives a request: these devices have every event disabled.
    await response(await f.request(f.member,pushPath,'POST',registration([],'https://'+host+'/push')),201);
    const config = await response<{devices:{id:string}[]}>(await f.request(f.member,pushPath),200);
    await response(await f.request(f.member,pushPath+'/'+config.devices[0]!.id,'DELETE'),204);
  }
  for (const host of ['fcm.googleapis.com:444','fcm.googleapis.com.example.net','push.apple.com.example.net',
    'notify.example.org','private-push.example.net']) {
    await rejected(await f.request(f.member,pushPath,'POST',registration([],'https://'+host+'/push')),400,'OUTBOUND_ADDRESS');
  }
});

test('expired (not deleted) session gets no push; deactivated user gets no push', async t => {
  const f = await issueFixture(t);
  const expired = registration(['assigned','created']);
  const disabled = registration(['commented']);
  const followed = await response<{id:string;key:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить склад, который отслеживает наблюдатель',
  }),201);
  await response(await f.request(f.viewer,'/issues/'+followed.key+'/watchers','PUT'),200);
  await response(await f.request(f.member,pushPath,'POST',expired),201);
  await response(await f.request(f.viewer,pushPath,'POST',disabled),201);
  await f.db.pool.query("UPDATE sessions SET expires_at=now()-interval '1 minute' WHERE user_id=$1",[f.member.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1',[f.viewer.id]);
  const late = await response<{id:string}>(await f.request(f.admin,f.list,'POST',{
    title:'Назначено на истёкшую сессию',assigneeId:f.member.id,
  }),201);
  await response(await f.request(f.admin,'/issues/'+followed.key+'/comments','POST',{
    body:'Инвентаризацию перенесли на четверг',
  }),201);
  const until = Date.now()+12_000;
  for (;;) {
    const {rowCount} = await f.db.pool.query(`SELECT 1 FROM outbox_consumers c JOIN outbox_events e
      ON e.type='issue.commented' AND e.payload->>'issueId'=$1
      WHERE c.consumer='push.enqueue' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[followed.id]);
    if (rowCount) break;
    assert.ok(Date.now()<until,'Push subscriber did not see the comment');
    await delay(50);
  }
  assert.equal((await f.db.pool.query('SELECT 1 FROM push_deliveries WHERE issue_id=ANY($1::uuid[])',[[late.id,followed.id]])).rowCount,0);
  assert.deepEqual(await messages(expired.endpoint),[]);
  assert.deepEqual(await messages(disabled.endpoint),[]);
});

test('device limit holds under concurrent registrations from many sessions', async t => {
  const previous = process.env.PUSH_DEVICE_LIMIT;
  process.env.PUSH_DEVICE_LIMIT = '3';
  t.after(() => { if (previous===undefined) delete process.env.PUSH_DEVICE_LIMIT; else process.env.PUSH_DEVICE_LIMIT = previous; });
  const f = await issueFixture(t);
  const {tokenHash} = await import('../src/core');
  const sessions = await Promise.all(Array.from({length:8},async () => {
    const token = randomBytes(32).toString('hex');
    await f.db.pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",[f.member.id,tokenHash(token)]);
    return {id:f.member.id,cookie:'taskcup_session='+token};
  }));
  const results = await Promise.all(sessions.map(person => f.request(person,pushPath,'POST',registration()).then(r=>r.status)));
  const {rows:[row]} = await f.db.pool.query<{count:number}>('SELECT count(*)::int AS count FROM push_devices WHERE user_id=$1',[f.member.id]);
  t.diagnostic('statuses=' + results.join(',') + ' stored=' + row!.count);
  assert.equal(row!.count,3);
  assert.ok(results.every(status=>status===201 || status===409));
});
