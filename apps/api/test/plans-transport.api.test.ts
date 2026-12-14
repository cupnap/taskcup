import assert from 'node:assert/strict';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Actor, Issue, Plan, WebhookPayload} from '@taskcup/shared';
import {MODULE_METADATA} from '@nestjs/common/constants';
import {AccessService, statusOf} from '../src/core';
import * as plansModule from '../src/modules/plans';
import {webhookReceiver, withWebhookEnv} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

test('plan webhooks respect live sharing and expose only whitelisted change references', async t => {
  withWebhookEnv(t);
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=ANY($1::uuid[])',[[f.admin.id,f.outsider.id]]);
  const items:WebhookPayload[] = [];
  const receiver = await webhookReceiver(t,({body,reply}) => {
    if (body.event !== 'webhook.test') items.push(body);
    reply.writeHead(204).end();
  });
  const events = {name:'Изменения плана поставок',url:receiver.url,events:['plans.changed']};
  const projectHook = await f.request(f.admin, '/projects/' + f.main.id + '/webhooks', 'POST', events);
  assert.equal(projectHook.status,400);
  await rejected(projectHook,400,'WEBHOOK_EVENT_SCOPE');
  const hook = await response<{item:{id:string}}>(await f.request(f.outsider,'/admin/webhooks','POST',events),201);
  const description = 'Оперативные контакты водителей';
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'План грузоперевозок',description,sources:[{kind:'project',id:f.main.id}],
  }),201);
  const journal = '/admin/webhooks/' + hook.item.id + '/deliveries';
  async function awaitDelivery(state:string) {
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const {rows:[delivery]} = await f.db.pool.query<{present:boolean}>(
        `SELECT EXISTS(SELECT FROM webhook_deliveries WHERE subscription_id=$1 AND event_type='plans.changed'
          AND status=$2) AS present`, [hook.item.id,state],
      );
      if (delivery!.present) return;
      await delay(25);
    }
    const {rows} = await f.db.pool.query(
      `SELECT status,error_code FROM webhook_deliveries WHERE subscription_id=$1 AND event_type='plans.changed'`,[hook.item.id],
    );
    assert.fail('Delivery did not reach ' + state + ': ' + JSON.stringify(rows));
  }
  await awaitDelivery('skipped');
  assert.equal(items.length,0);
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.outsider,journal),200)).items,[]);
  const updated = await response<Plan>(await f.request(f.admin,'/plans/' + plan.id,'PATCH',{
    version:plan.version,shares:[{kind:'user',id:f.outsider.id,role:'viewer'}],
  }),200);
  await awaitDelivery('delivered');
  assert.deepEqual(items[0]?.objects,[{kind:'plan',id:plan.id,operation:'updated'}]);
  assert.ok(!JSON.stringify(items).includes(description));
  await response(await f.request(f.admin,'/plans/' + plan.id,'PATCH',{version:updated.version,shares:[]}),200);
  assert.deepEqual((await response<{items:unknown[]}>(await f.request(f.outsider,journal),200)).items,[]);
  const {rows} = await f.db.pool.query(
    "SELECT object_id,object_name FROM audit_entries WHERE action='plans.change' AND object_id=$1", [plan.id],
  );
  assert.equal(rows.length,3);
  assert.ok(rows.every(row => row.object_name === null));
});

test('plan export guards CSV formula cells and escapes embeddable HTML', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'=1+1 <script>опасно</script>',
  }),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'<План> «Логистика»',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const path = '/plans/' + plan.id;
  const csv = await f.request(f.admin,path + '/export.csv');
  assert.equal(csv.status,200);
  assert.match(await csv.text(),new RegExp(issue.key + ",'=1"));
  const embed = await f.request(f.admin,path + '/embed');
  assert.equal(embed.status,200);
  assert.match(embed.headers.get('content-security-policy') ?? '',/frame-ancestors 'self'/);
  assert.match(await embed.text(),/&lt;script&gt;опасно&lt;\/script&gt;/);
  await rejected(await f.request(f.viewer,path + '/export.csv'),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,path + '/embed'),404,'NOT_FOUND');
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1',[JSON.stringify([{
    name:'Ограничение выгрузки',blocks:['export'],projectIds:[f.main.id],exceptProjectIds:[],classifications:[],
  }])]);
  assert.deepEqual(await response(await f.request(f.admin,path + '/export-policy'),200),{allowed:false});
  await rejected(await f.request(f.admin,path + '/export.csv'),403,'POLICIES_EXPORT_DENIED');
});

test('Plans routes honor bearer read and write scopes and appear in OpenAPI', async t => {
  const f = await issueFixture(t);
  const token = async (scope:string) => (await response<{secret:string}>(
    await f.request(f.admin,'/profile/tokens','POST',{name:'Планирование поставок',scopes:[scope]}),201,
  )).secret;
  const read = await token('read');
  const write = await token('write');
  const request = (secret:string,path:string,method='GET',body?:unknown) => fetch(f.base + path,{
    method,headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const body = {name:'План распределения заказов',sources:[{kind:'project',id:f.main.id}]};
  await rejected(await request(read,'/plans','POST',body),403,'FORBIDDEN');
  const plan = await response<Plan>(await request(write,'/plans','POST',body),201);
  const path = '/plans/' + plan.id;
  const readonly = await response<Plan>(await request(read,path),200);
  assert.equal(readonly.canEdit,false);
  await rejected(await request(read,path,'PATCH',{version:plan.version,name:'Новый план'}),403,'FORBIDDEN');
  assert.equal((await response<Plan>(await request(write,path,'PATCH',{version:plan.version,name:'График рейсов'}),200)).version,2);
  type PlanningBody = {properties:{removed:{properties:Record<string,unknown>}};required:string[]};
  type UpdateBody = {properties:Record<string,{description?:string}>;required:string[]};
  type Body<T> = {requestBody:{content:{'application/json':{schema:T}}}};
  type Route = {put:Body<PlanningBody>;patch:Body<UpdateBody>};
  const spec = await response<{paths:Record<string,Route>}>(await f.request(f.admin,'/openapi.json'),200);
  for (const route of ['/plans','/plans/{planId}/items','/plans/{planId}/planning','/plans/{planId}/auto-schedule',
    '/plans/{planId}/scenarios/{scenarioId}/drafts/commit','/plans/{planId}/scenarios/{scenarioId}/drafts/create',
    '/plans/{planId}/draft-options','/plans/{planId}/grouping-fields','/plans/{planId}/export.csv'])
    assert.ok(spec.paths[route],route);
  const schema = spec.paths['/plans/{planId}/planning']!.put.requestBody.content['application/json'].schema;
  assert.ok(!schema.required.includes('removed'));
  assert.deepEqual(Object.keys(schema.properties.removed.properties).sort(),
    ['allocations','iterations','releaseIssues','releaseVersions','releases','teamIssues','teams']);
  const update = spec.paths['/plans/{planId}']!.patch.requestBody.content['application/json'].schema;
  assert.ok(!update.required.includes('removedSources'));
  assert.match(update.properties.sources!.description ?? '',/Omitted sources are retained/);
  assert.match(update.properties.removedSources!.description ?? '',/remove readable sources/);
});

test('the plan embed source is exported and applies plan and issue visibility on each read', async t => {
  const f = await issueFixture(t);
  const outside = await f.project('DOCK');
  await response(await f.request(f.admin,f.list,'POST',{title:'График открытого терминала'}),201);
  await response(await f.request(f.admin,'/projects/' + outside.id + '/issues','POST',{title:'Охраняемый склад'}),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'План доставки',access:'authenticated',sources:[{kind:'project',id:f.main.id},{kind:'project',id:outside.id}],
  }),201);
  type Source = {read(actor:Actor, planId:string):Promise<{
    name:string;items:{title:string}[];
  }>};
  const source = plansModule.PlanEmbedSource;
  assert.ok(source,'Plans exports an injectable embed data source');
  assert.ok((Reflect.getMetadata(MODULE_METADATA.EXPORTS,plansModule.featureModule) as unknown[]).includes(source));
  const read = f.app.get<Source>(source);
  const viewer = await f.app.get(AccessService).authenticate(f.viewer.cookie);
  assert.ok(viewer);
  const snapshot = await read.read(viewer,plan.id);
  assert.equal(snapshot.name,'План доставки');
  assert.deepEqual(snapshot.items.map(({title}) => title),['График открытого терминала']);
  await response(await f.request(f.admin,'/plans/' + plan.id,'PATCH',{access:'private',version:plan.version}),200);
  await assert.rejects(read.read(viewer,plan.id),error => statusOf(error) === 404);
});
