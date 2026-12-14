import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, Page, Plan, PlanSavedView, PlanWorkItem} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const groupingId = (field:CustomFieldDefinition) => 'cf[' + field.id + ']';
type GroupedItem = PlanWorkItem & {groupValues:Record<string,string[]>};

test('Plans groups a keyset page by multiple custom values, components, labels and hierarchy', async t => {
  const f = await issueFixture(t);
  const main = '/projects/' + f.main.id;
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,main + '/custom-fields','POST',{
    name:'Районы разгрузки',kind:'multiselect',options:['Район, где есть холодильник','Юго-Запад'],
  }),201);
  const component = await response<{id:string;name:string}>(await f.request(f.admin,main + '/components','POST',{
    name:'Сервис поиска разгрузочных окон',
  }),201);
  const first = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Сверить маркировку термоконтейнеров',labels:['контейнер','склад'],assigneeId:f.member.id,
    extensions:{customFields:{[field.id]:field.options.map(({id}) => id)},components:[component.id]},
  }),201);
  const second = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверить остатки ' + 'запасного оборудования '.repeat(7).trim(),
  }),201);
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Распределение поставок',sources:[{kind:'project',id:f.main.id}],access:'authenticated',
  }),201);
  const path = '/plans/' + plan.id;
  const group = groupingId(field);
  const items = (params:Record<string,string>) => f.request(f.viewer,path + '/items?' + new URLSearchParams(params))
    .then(res => response<Page<GroupedItem>>(res,200));

  const page = await items({groupBy:group,colorBy:'component',limit:'1'});
  assert.equal(page.items[0]?.id,first.id);
  assert.deepEqual(page.items[0]?.groupValues[group],field.options.map(({name}) => name).sort());
  assert.deepEqual(page.items[0]?.groupValues.component,[component.name]);
  assert.ok(page.nextCursor);
  const next = await items({groupBy:group,colorBy:'component',limit:'1',cursor:page.nextCursor});
  assert.equal(next.items[0]?.id,second.id);
  assert.deepEqual(next.items[0]?.groupValues,{[group]:[],component:[]});
  assert.equal(next.nextCursor,null);
  const other = await items({groupBy:'labels',colorBy:'hierarchy'});
  assert.deepEqual(other.items[0]?.groupValues.labels,['контейнер','склад']);
  assert.equal(other.items[0]?.groupValues.hierarchy?.length,1);
  assert.deepEqual((await items({groupBy:'assignee',colorBy:'project'})).items[0]?.groupValues,
    {assignee:['Ведущий Карандашей'],project:['Платформа доставки SHIP']});

  const settings = {kind:'timeline',groupBy:group,colorBy:'component',rollups:true,showCompleted:false};
  const view = await response<PlanSavedView>(await f.request(f.admin,path + '/views','POST',{
    name:'График по районам',settings,
  }),201);
  assert.deepEqual(view.settings,settings);
  await rejected(await f.request(f.viewer,path + '/items?groupBy=broken'),400,'INVALID_INPUT');
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY['role:admin'] WHERE action='components.view'");
  assert.deepEqual((await items({groupBy:'component'})).items[0]?.groupValues.component,[]);
});

test('Plans offers custom grouping fields from visible sources and hides unavailable fields', async t => {
  const f = await issueFixture(t);
  const privateProject = await f.project('VAULT');
  const field = async (projectId:string,name:string,kind:string) => response<CustomFieldDefinition>(
    await f.request(f.admin,'/projects/' + projectId + '/custom-fields','POST',{name,kind,options:kind === 'select' ? ['В работе'] : []}),201,
  );
  const publicField = await field(f.main.id,'Обслуживающий отдел','select');
  const hiddenField = await field(privateProject.id,'Секретная линия поставки','select');
  const disabledField = await field(f.main.id,'Комментарий к поставке','textarea');
  const plan = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Мониторинг поставок',sources:[{kind:'project',id:f.main.id},{kind:'project',id:privateProject.id}],access:'authenticated',
    shares:[{kind:'user',id:f.member.id,role:'editor'}],
  }),201);
  const path = '/plans/' + plan.id;
  const choices = (url:string,actor = f.viewer) => f.request(actor,url).then(res => response<{fields:{id:string;name:string}[]}>(res,200));
  assert.deepEqual((await choices(path + '/grouping-fields')).fields,[{id:groupingId(publicField),name:publicField.name}]);
  const adminChoices = (await choices(path + '/grouping-fields',f.admin)).fields;
  assert.deepEqual(new Set(adminChoices.map(({id}) => id)),new Set([groupingId(publicField),groupingId(hiddenField)]));
  assert.ok(adminChoices.every(({id}) => id !== groupingId(disabledField)));
  const save = (actor:typeof f.admin, groupBy:string) => f.request(actor,path + '/views','POST',{
    name:'График по линиям поставки',settings:{kind:'timeline',groupBy,colorBy:'project',rollups:true,showCompleted:true},
  });
  const hiddenView = await response<PlanSavedView>(await save(f.admin,groupingId(hiddenField)),201);
  const view = (actor:typeof f.admin) => f.request(actor,path + '/views/' + hiddenView.id).then(res => response<PlanSavedView>(res,200));
  assert.equal((await view(f.admin)).settings.groupBy,groupingId(hiddenField));
  assert.equal((await view(f.viewer)).settings.groupBy,'none');
  const denied = (groupBy:string) => save(f.member,groupBy).then(res => response(res,404));
  assert.deepEqual(await denied(groupingId(hiddenField)),await denied('cf[' + randomUUID() + ']'));
  const filter = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Только северный терминал',q:'project = SHIP',share:{kind:'all'},
  }),201);
  const filtered = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'По фильтру терминала',sources:[{kind:'filter',id:filter.id}],access:'authenticated',
  }),201);
  assert.deepEqual((await choices('/plans/' + filtered.id + '/grouping-fields',f.admin)).fields,
    [{id:groupingId(publicField),name:publicField.name}]);
  const other = await response<Plan>(await f.request(f.admin,'/plans','POST',{
    name:'Внутренние поставки',sources:[{kind:'project',id:f.main.id}],
  }),201);
  const inaccessible = (id:string) => f.request(f.viewer,'/plans/' + id + '/grouping-fields').then(res => response(res,404));
  assert.deepEqual(await inaccessible(other.id),await inaccessible(randomUUID()));
  await rejected(await f.request(f.viewer,'/plans/garbage/grouping-fields'),400,'INVALID_INPUT');
});
