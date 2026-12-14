import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  pageResultSchema, pluginInstallationSchema, pluginManifestSchema, pluginOperationSchema, resolvedPluginModuleSchema,
  type PluginManifest,
} from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import { withWebhookEnv } from './fixtures/webhooks';
import { SecretStore } from '../src/modules/secrets';

const base = '/admin/plugins';

test('plugin administration and module responses match their published OpenAPI models', async t => {
  const f = await issueFixture(t);
  withWebhookEnv(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const manifest: PluginManifest = {
    kind:'remote', schemaVersion:1, key:'warehouse-journal', name:'Журнал склада', author:'Отдел логистики', version:'2.4.1',
    description:'Остатки по задачам поставки', scopes:['read'], events:[], baseUrl:'https://warehouse.example.test',
    modules:[{slot:'issue.panel', key:'stock', title:{ru:'Остатки на складе', en:'Stock levels'}, url:'/stock.html'}],
  };
  pluginManifestSchema.parse(await response(await f.request(f.admin, base + '/preview', 'POST', {manifest}), 201));
  const queued = pluginOperationSchema.parse(await response(await f.request(f.admin, base, 'POST', {
    manifest:{...manifest, key:'courier-log', baseUrl:'http://127.0.0.1:1'}, projectId:f.main.id, consent:true,
  }), 202));
  assert.equal(queued.status, 'pending');
  const journal = pageResultSchema(pluginOperationSchema).parse(await response(await f.request(f.admin, base + '/operations'), 200));
  assert.ok(journal.items.some(({id}) => id === queued.id));
  pluginOperationSchema.parse(await response(await f.request(f.admin, base + '/operations/' + queued.id), 200));

  const installation = randomUUID();
  const {rows:[bot]} = await f.db.pool.query(
    "INSERT INTO users(name,email,service_account) VALUES('Журнал склада','warehouse@service.invalid',true) RETURNING id");
  const {rows:[token]} = await f.db.pool.query(
    "INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at) VALUES($1,$2,'Склад',ARRAY['read'],now()+interval '1 day') RETURNING id",
    [bot.id, randomUUID()]);
  await f.db.pool.query(
    'INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id,project_ids) VALUES($1,$2,$3,true,$4,$5,ARRAY[$6::uuid])',
    [installation, manifest.key, manifest, bot.id, token.id, f.main.id]);
  await f.app.get(SecretStore).put(f.db.pool, {namespace:'plugin-signing', reference:installation}, 'issued to the warehouse service');
  const catalog = pageResultSchema(pluginInstallationSchema).parse(await response(await f.request(f.admin, base), 200));
  assert.deepEqual(catalog.items.find(({id}) => id === installation)?.projects, [{id:f.main.id, key:f.main.key}]);

  const issue = await response<{id:string}>(await f.request(f.admin, f.list, 'POST', {title:'Поставка стеллажей'}), 201);
  const modules = pageResultSchema(resolvedPluginModuleSchema).parse(await response(await f.request(f.member,
    '/plugins/modules?slot=issue.panel&projectId=' + f.main.id + '&issueId=' + issue.id), 200));
  assert.equal(modules.items[0]?.title.ru, 'Остатки на складе');
});
