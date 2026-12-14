import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import test from 'node:test';
import type {Issue, IssueHierarchySettings, TeamProfile, WebhookPayload} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('team and hierarchy routes respect API token scopes, OpenAPI and audit field allowlists', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const token = async (scope: string) => (await response<{secret: string}>(
    await f.request(f.admin,'/profile/tokens','POST',{name:'Синхронизация каталога',scopes:[scope]}),201)).secret;
  const read = await token('read');
  const write = await token('write');
  const system = await token('system:admin');
  const request = (secret: string,path: string,method = 'GET',body?: unknown) =>
    fetch(f.base + path,{method, headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
      body:body === undefined ? undefined : JSON.stringify(body)});
  const path = '/admin/issue-hierarchy';
  await response(await request(read,'/teams'),200);
  await rejected(await request(read,'/teams','POST',{name:'Отказ по области'}),403,'FORBIDDEN');
  await rejected(await request(write,path),403,'FORBIDDEN');
  const {version,levels} = await response<IssueHierarchySettings>(await request(system,path),200);
  const privateDescription = 'Личные контакты в описании команды — Жанна';
  const team = await response<TeamProfile>(await request(write,'/teams','POST',{
    name:'Команда учёта возврата тары',description:privateDescription,
  }),201);
  await response(await request(system,path,'PATCH',{version,levels}),200);
  const {rows} = await f.db.pool.query<{action: string; object_id: string | null; object_name: string | null}>(
    `SELECT action,object_id,object_name FROM audit_entries WHERE action IN ('teams.change','teams.hierarchy.manage') ORDER BY at`);
  assert.deepEqual(rows,[
    {action:'teams.change',object_id:team.id,object_name:null},
    {action:'teams.hierarchy.manage',object_id:null,object_name:null},
  ]);
  assert.ok(!JSON.stringify(rows).includes(privateDescription));
  const spec = await response<{paths: Record<string,unknown>}>(await f.request(f.admin,'/openapi.json'),200);
  for (const route of ['/teams','/teams/{teamId}','/teams/{teamId}/members/{personId}','/admin/issue-hierarchy'])
    assert.ok(spec.paths[route],route);
});

test('team and hierarchy webhooks deliver whitelisted IDs and Team field changes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const oldAllowlist = process.env.OUTBOUND_ALLOWLIST;
  process.env.OUTBOUND_ALLOWLIST = '127.0.0.1';
  t.after(() => {
    if (oldAllowlist === undefined) delete process.env.OUTBOUND_ALLOWLIST;
    else process.env.OUTBOUND_ALLOWLIST = oldAllowlist;
  });
  const deliveries: WebhookPayload[] = [];
  const receiver = createServer((req,res) => {
    let data = '';
    req.setEncoding('utf8').on('data',chunk => {data += chunk;});
    req.on('end',() => {
      assert.match(String(req.headers['x-taskcup-signature']),/^t=\d+,v1=[a-f0-9]{64}$/);
      deliveries.push(JSON.parse(data) as WebhookPayload);
      res.writeHead(204).end();
    });
  });
  await new Promise<void>(resolve => receiver.listen(0,'127.0.0.1',resolve));
  t.after(() => {
    receiver.closeAllConnections();
    return new Promise<void>(resolve => receiver.close(() => resolve()));
  });
  const target = receiver.address();
  assert.ok(target && typeof target === 'object');
  const input = {name:'События команд',url:'http://127.0.0.1:' + target.port,
    events:['teams.changed','teams.hierarchy.changed','issue.updated']};
  const inappropriate = await f.request(f.admin,'/projects/' + f.main.id + '/webhooks','POST',input);
  assert.equal(inappropriate.status,400);
  await rejected(inappropriate,400,'WEBHOOK_EVENT_SCOPE');
  const {item} = await response<{item: {id: string}}>(await f.request(f.admin,'/admin/webhooks','POST',input),201);
  const team = await response<TeamProfile>(await f.request(f.member,'/teams','POST',{
    name:'Координация поставок',description:'Описание с внутренними данными',
  }),201);
  const hierarchy = '/admin/issue-hierarchy';
  const {version,levels} = await response<IssueHierarchySettings>(await f.request(f.admin,hierarchy),200);
  await response(await f.request(f.admin,hierarchy,'PATCH',{version,levels}),200);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Уточнить график получателей'}),201);
  await response(await f.request(f.member,'/issues/' + issue.key,'PATCH',{extensions:{team:team.id}}),200);
  const until = Date.now() + 5000;
  while (deliveries.length < 3 && Date.now() < until) await delay(25);
  assert.equal(deliveries.length,3);
  // The worker claims the newest pending delivery first, so deliveries are matched by object kind.
  const delivered = (kind: string) => deliveries.filter(delivery => delivery.objects[0]?.kind === kind);
  assert.deepEqual(delivered('team').map(delivery => delivery.objects),[[{kind:'team',id:team.id,operation:'created'}]]);
  assert.deepEqual(delivered('issue-hierarchy').map(delivery => delivery.objects),[[{kind:'issue-hierarchy',version:version+1}]]);
  const object = delivered('issue')[0]?.objects[0];
  assert.equal(object?.kind,'issue');
  assert.equal(object.fields?.teamId,team.id);
  assert.deepEqual(object.changes,[{field:'team',before:null,after:team.id}]);
  assert.ok(!JSON.stringify(deliveries).includes(team.description));
  const journal = '/admin/webhooks/' + item.id + '/deliveries';
  const {items} = await response<{items: {eventType: string}[]}>(await f.request(f.admin,journal),200);
  assert.deepEqual(new Set(items.map(row => row.eventType)),new Set(input.events));
});
