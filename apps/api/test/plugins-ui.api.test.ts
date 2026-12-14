import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { pageResultSchema, resolvedPluginModuleSchema } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

test('issue slots batch by visible issue and declarative plugins cannot issue frame privileges', async t=>{
  const f=await issueFixture(t,undefined,undefined,{installation:'unconfigured'});
  const issue=await response<{id:string;typeId:string}>(await f.request(f.member,f.list,'POST',{title:'Сверка грузовых накладных'}),201);
  const installation=randomUUID();
  const kit=[{kind:'text',text:{ru:'Партия готова к отгрузке',en:'The shipment is ready',es:'El envío está listo'}}];
  const manifest={schemaVersion:1,key:'shipping-ui',name:'Доставка',author:'Склад',description:'Warehouse panels',descriptionRu:'Панели склада',descriptions:{es:'Paneles del almacén'},version:'1.0.0',
    kind:'static',scopes:[],events:[],modules:['issue.glance','issue.activity','issue.fullscreen','global.page'].map((slot,index)=>({
      key:'delivery-'+index,slot,title:{ru:'Сводка склада',en:'Warehouse summary'},ui:kit,
    })),
    uiModifications:[{key:'shipping-title',views:['create','edit'],field:'title',issueTypeId:issue.typeId,
      label:{ru:'Название поставки',en:'Shipment name'}}],
  };
  const {rows:[bot]}=await f.db.pool.query<{id:string}>(
    "INSERT INTO users(name,email,service_account) VALUES('Склад','warehouse@service.invalid',true) RETURNING id");
  await f.db.pool.query(
    'INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,project_ids) VALUES($1,$2,$3,true,$4,ARRAY[$5::uuid])',
    [installation,manifest.key,manifest,bot!.id,f.main.id]);

  const context='&projectId='+f.main.id+'&issueId='+issue.id;
  const endpoint='/plugins/modules?slot=issue.panel&includeIssueSlots=1';
  const hidden=await response(await f.request(f.outsider,endpoint+context),404);
  const absent=await response(await f.request(f.outsider,endpoint+context.replace(issue.id,randomUUID())),404);
  assert.deepEqual(hidden,absent);
  await response(await f.request(f.member,endpoint+context.replace(issue.id,'invalid-id')),400);
  const result=pageResultSchema(resolvedPluginModuleSchema).parse(await response(await f.request(f.member,endpoint+context),200));
  assert.deepEqual(result.items.map(row=>row.slot),['issue.glance','issue.activity','issue.fullscreen']);
  const item=result.items[0]!;
  assert.deepEqual(item.ui,kit);
  assert.equal(item.bridgeGrant,'');
  await response(await f.request(f.member,item.url.slice('/api'.length)),404);
  const global=pageResultSchema(resolvedPluginModuleSchema).parse(await response(await f.request(f.member,
    '/plugins/modules?slot=global.page'),200));
  assert.equal(global.items[0]?.slot,'global.page');
  const outside=pageResultSchema(resolvedPluginModuleSchema).parse(await response(await f.request(f.outsider,
    '/plugins/modules?slot=global.page'),200));
  assert.deepEqual(outside.items,[]);
  const catalog=await response<{items:unknown[]}>(await f.request(f.member,'/plugins/catalog'),200);
  assert.deepEqual(catalog.items,[{key:manifest.key,name:manifest.name,description:manifest.description,version:manifest.version}]);
  for (const [locale, description] of [['es','Paneles del almacén'],['ru','Панели склада']]) {
    await f.db.pool.query('UPDATE users SET language_preference=$2,language_inherited=false WHERE id=$1',[f.member.id,locale]);
    const translated=await response<{items:Array<{description:string}>}>(await f.request(f.member,'/plugins/catalog'),200);
    assert.equal(translated.items[0]?.description,description);
  }

  const formContext='&projectId='+f.main.id+'&issueTypeId='+issue.typeId;
  const create='/plugins/ui-modifications?view=create'+formContext;
  assert.deepEqual(await response(await f.request(f.member,create),200),manifest.uiModifications);
  await response(await f.request(f.viewer,create),403);
  const edit='/plugins/ui-modifications?view=edit'+formContext+'&issueId='+issue.id;
  assert.equal((await response<unknown[]>(await f.request(f.member,edit),200)).length,1);
  await response(await f.request(f.viewer,edit),404);
  const absentType='/plugins/ui-modifications?view=create'+formContext.replace(issue.typeId,randomUUID());
  await response(await f.request(f.member,absentType),404);
  await response(await f.request(f.member,edit.replace(issue.typeId,'invalid-id')),400);

  await f.db.pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[installation]);
  assert.deepEqual(await response(await f.request(f.member,create),200),[]);
  const disabled=pageResultSchema(resolvedPluginModuleSchema).parse(await response(await f.request(f.member,endpoint+context),200));
  assert.deepEqual(disabled.items,[]);
});
