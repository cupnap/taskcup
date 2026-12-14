import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, CustomFieldDefinition, Issue, IssueHistory, Page, SiteConfigurationItem} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const configuration = '/admin/settings/configuration';
const fieldPath = (id: string) => configuration + '/fields/' + id;
type Dependency = {kind:string;id:string;name:string;containerName?:string};
type Analyzed = SiteConfigurationItem & {dependencies?:Dependency[];narrowable?:boolean};

test('named TQL dependencies protect cleanup, direct deletion and transfer, and show only readable objects', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST',{
    name:'Смена "Север"',kind:'text',
  }),201);
  const query = `NOT ('смена "север"' IS EMPTY) ORDER BY "Смена \\"Север\\"" DESC`;
  const own = await response<{id:string}>(await f.request(f.admin,'/query/filters','POST',{
    name:'Накладные северной смены',q:query,
  }),201);
  const secretName = 'Личная эскалация начальника';
  const hidden = await response<{id:string}>(await f.request(f.member,'/query/filters','POST',{
    name:secretName,q:query,
  }),201);
  const widgetId = randomUUID();
  const dashboard = await response<{id:string}>(await f.request(f.member,'/dashboards','POST',{
    name:'Дежурство диспетчеров',share:{kind:'all'},widgets:[
      {id:widgetId,column:0,kind:'results',pageSize:10,fields:['key','title'],source:{kind:'tql',q:query}},
    ],
  }),201);
  const board = await response<Board>(await f.request(f.admin,'/projects/'+f.main.id+'/boards','POST',{name:'Складская доска',kind:'kanban'}),201);
  const boardUrl = '/boards/'+board.id;
  const filtered = await response<Board>(await f.request(f.admin,boardUrl,'PATCH',{
    name:board.name,version:board.version,swimlanes:board.swimlanes,columns:board.columns.map(
      ({id,name,wipLimit,statusIds,backlog}) => ({id,name,wipLimit,statusIds,backlog})),
    quickFilters:[{name:'Северная смена',q:query}],
  }),200);

  const data = await response<Page<Analyzed>>(await f.request(f.admin,configuration),200);
  const item = data.items.find(({id}) => id === field.id);
  assert.ok(item);
  assert.equal(item.cleanupEligible,false);
  assert.deepEqual(new Set(item.dependencies?.map(({kind,id}) => kind+':'+id)),new Set([
    'saved-filter:'+own.id,'board-filter:'+filtered.quickFilters[0]!.id,'dashboard-widget:'+widgetId,
  ]));
  assert.equal(JSON.stringify(item).includes(secretName),false);
  const confirm = await f.request(f.admin,fieldPath(field.id),'DELETE');
  assert.equal(confirm.status,409);
  assert.equal((await confirm.text()).includes(secretName),false);
  await rejected(await f.request(f.admin,'/custom-fields/'+field.id+'?confirm=true','DELETE'),409,'CUSTOMFIELD_IN_USE');
  await rejected(await f.request(f.admin,'/custom-fields/'+field.id+'/transfers','POST',{operation:'delete-field'}),409,'CUSTOMFIELD_IN_USE');

  await response(await f.request(f.admin,'/query/filters/'+own.id,'DELETE'),204);
  await response(await f.request(f.member,'/query/filters/'+hidden.id,'DELETE'),204);
  await response(await f.request(f.member,'/dashboards/'+dashboard.id,'DELETE'),204);
  await response(await f.request(f.admin,boardUrl,'PATCH',{
    name:board.name,version:filtered.version,swimlanes:board.swimlanes,
    columns:board.columns.map(({id,name,wipLimit,statusIds,backlog}) => ({id,name,wipLimit,statusIds,backlog})),quickFilters:[],
  }),200);
  await response(await f.request(f.member,'/query/filters','POST',{
    name:'Поиск по тексту',q:`summary ~ 'cf[${field.id}]' OR summary ~ 'Смена "Север"'`,
  }),201);
  await response(await f.request(f.admin,fieldPath(field.id),'DELETE'),204);
});

test('narrowing preserves values and returning issue histories while blocking invisible scope and invalid inputs', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const spare = await f.project('SPARE');
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST',{
    name:'Входящий акт',kind:'text',
  }),201);
  const existing = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Заявка с актом',extensions:{customFields:{[field.id]:'Склад № 22'}},
  }),201);
  await response(await f.request(f.member,'/issues/'+existing.key,'PATCH',{
    extensions:{customFields:{[field.id]:'Акт № 138 для склада № 22'}},
  }),200);
  const url = fieldPath(field.id)+'/narrow';
  await rejected(await f.request(f.member,url,'POST',{}),403,'FORBIDDEN');
  await rejected(await f.request(f.admin,url,'POST',{unknown:true}),400,'INVALID_INPUT');
  await rejected(await f.request(f.admin,fieldPath(randomUUID())+'/narrow','POST',{}),404,'NOT_FOUND');
  const preview = await response<Page<Analyzed>>(await f.request(f.admin,configuration),200);
  assert.equal(preview.items.find(({id}) => id === field.id)?.narrowable,true);
  const narrowed = await response<{projectIds:string[]}>(await f.request(f.admin,url,'POST',{}),200);
  assert.deepEqual(narrowed.projectIds,[f.main.id]);
  const card = await response<Issue>(await f.request(f.admin,'/issues/'+existing.key),200);
  assert.deepEqual(card.extensions?.customFields,{[field.id]:'Акт № 138 для склада № 22'});
  const history = await response<Page<IssueHistory>>(await f.request(f.admin,'/issues/'+existing.key+'/history'),200);
  assert.ok(history.items.some(({display}) => display?.fieldName===field.name && display.afterText==='Акт № 138 для склада № 22'));
  const fields = await response<Page<CustomFieldDefinition>>(await f.request(f.admin,'/projects/'+spare.id+'/custom-fields'),200);
  assert.ok(!fields.items.some(({id}) => id === field.id));
  await rejected(await f.request(f.admin,url,'POST',{}),409,'CUSTOMFIELD_NOT_NARROWABLE');
  const {rows:[event]} = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='customfields.definition.changed' AND payload->>'fieldId'=$1 ORDER BY position DESC",[field.id]);
  assert.equal(event?.payload.operation,'updated');

  const privateProject = await f.project('SECRET',f.outsider);
  const hidden = await response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST', {
    name:'Секретный акт',kind:'text',
  }),201);
  await response(await f.request(f.outsider,'/projects/'+privateProject.id+'/issues','POST',{
    title:'Засекреченный акт',extensions:{customFields:{[hidden.id]:'Акт № 157'}},
  }),201);
  await rejected(await f.request(f.admin,fieldPath(hidden.id)+'/narrow','POST',{}),409,'CUSTOMFIELD_CLEANUP_RESTRICTED');
});

test('the named saved-filter and queued field deletion race never leaves a broken query', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST',{
    name:'Номер нового маршрута',kind:'text',
  }),201);
  await response(await f.request(f.member,f.list,'POST',{
    title:'Заявка на маршрут',extensions:{customFields:{[field.id]:'Маршрут № 13'}},
  }),201);
  const [save,remove] = await Promise.all([
    f.request(f.member,'/query/filters','POST',{name:'Новые маршруты',q:`"${field.name}" IS NOT EMPTY`}),
    f.request(f.admin,'/custom-fields/'+field.id+'/transfers','POST',{operation:'delete-field'}),
  ]);
  if (save.status === 201) await rejected(remove,409,'CUSTOMFIELD_IN_USE');
  else {
    await response(remove,202);
    assert.ok([400,404,409].includes(save.status),await save.text());
  }
});

test('a board query still needs its field when the field belongs to another project context', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {types} = await response<{types:{id:string}[]}>(await f.request(f.admin,f.options),200);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,'/custom-fields','POST',{
    name:'Код региональной ведомости',kind:'text',typeIds:[types[0]!.id],
  }),201);
  const other = await f.project('OTHER');
  const board = await response<Board>(await f.request(f.admin,'/projects/'+other.id+'/boards','POST',{
    name:'Ведомости соседнего склада',kind:'kanban',
  }),201);
  await response(await f.request(f.admin,'/boards/'+board.id,'PATCH',{
    name:board.name,version:board.version,swimlanes:board.swimlanes,columns:board.columns,
    quickFilters:[{name:'Согласованная ведомость',q:'"'+field.name+'" IS NOT EMPTY'}],
  }),200);
  await rejected(await f.request(f.admin,fieldPath(field.id),'DELETE'),409,'CUSTOMFIELD_IN_USE');
  await rejected(await f.request(f.admin,fieldPath(field.id)+'/narrow','POST',{}),409,'CUSTOMFIELD_IN_USE');
});
