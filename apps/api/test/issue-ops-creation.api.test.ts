import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, IssueAttachment, IssueComment, IssueComponent, IssueLink, IssueOptions, Page, Sprint} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const issuePath = (key: string) => '/issues/' + key;

test('clone copies requested attachments and children and independent links, with a new workflow start', async t => {
  const previous = process.env.ATTACHMENTS_DIR;
  const storage = await mkdtemp(join(tmpdir(), 'taskcup-clone-'));
  process.env.ATTACHMENTS_DIR = storage;
  t.after(async () => {
    if (previous === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previous;
    await rm(storage, {recursive:true, force:true});
  });
  const f = await issueFixture(t);
  const {types, statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const original = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title:'Согласовать маршрут для северного склада', description:'Проверить маршрут и пропуска. '.repeat(80),
    assigneeId:f.member.id, labels:['логистика'], statusId:statuses.find(status => status.category === 'done')!.id,
  }), 201);
  const source = issuePath(original.key);
  const subtask = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проверить доступ в выходные', typeId:types.find(type => type.subtask)!.id, parentId:original.id,
  }),201);
  const peer = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Сверить окна доступа'}),201);
  await response(await f.request(f.member,source + '/links','POST',{type:'blocks',targetKey:peer.key}),201);
  const hiddenProject = await f.project('VAULT');
  const hidden = await response<Issue>(await f.request(f.admin,'/projects/'+hiddenProject.id+'/issues','POST',
    {title:'Доступ только для службы контроля'}),201);
  await response(await f.request(f.admin,source+'/links','POST',{type:'duplicates',targetKey:hidden.key}),201);
  const file = new FormData();
  const content = 'Маршрут сверки отгрузки на 42 точки';
  file.set('file',new Blob([content]),'Накладная.txt');
  const attachment = await response<IssueAttachment>(await fetch(f.base + source + '/attachments',{
    method:'POST', headers:{cookie:f.member.cookie,origin:'http://taskcup.test','x-taskcup-request':'1'}, body:file,
  }),201);
  await rejected(await f.request(f.viewer,source+'/clone','POST',{}),403,'FORBIDDEN');
  const unknown = await response(await f.request(f.outsider,'/issues/SHIP-1987/clone','POST',{}),404);
  assert.deepEqual(await response(await f.request(f.outsider,source+'/clone','POST',{}),404),unknown);
  await rejected(await f.request(f.member,source+'/clone','POST',{includeChildren:'true'}),400,'INVALID_INPUT');

  const copy = await response<Issue>(await f.request(f.member,source+'/clone','POST',{
    title:'Повторная доставка на северный склад', includeAttachments:true, includeChildren:true,
    includeLinks:true, includeAssignee:true,
  }),201);
  assert.notEqual(copy.id,original.id);
  assert.equal(copy.status.category,'todo');
  assert.equal(copy.assigneeId,original.assigneeId);
  assert.equal(copy.description,original.description);
  assert.deepEqual(copy.labels,['логистика']);
  const target = issuePath(copy.key);
  const {items: children} = await response<Page<Issue>>(await f.request(f.member,target+'/subtasks'),200);
  assert.equal(children[0]?.title,subtask.title);
  assert.notEqual(children[0]?.id, subtask.id);
  const {items: links} = await response<Page<IssueLink>>(await f.request(f.member,target+'/links'),200);
  assert.deepEqual(new Map(links.map(({type,issue}) => [type,issue.id])),
    new Map([['clones',original.id],['blocks',peer.id]]));
  const {items: attachments} = await response<Page<IssueAttachment>>(await f.request(f.member,target+'/attachments'),200);
  assert.equal(attachments[0]?.name,attachment.name);
  assert.notEqual(attachments[0]?.id,attachment.id);
  await response(await f.request(f.member,source+'/attachments/'+attachment.id,'DELETE'),204);
  const download = await f.request(f.member,target+'/attachments/'+attachments[0]!.id);
  assert.equal(download.status,200);
  assert.equal(await download.text(),content);
});

test('cloning and splitting retain source security without copying completed workflow state', async t => {
  const f = await issueFixture(t);
  const original = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Конфиденциальная реконфигурация склада', description:'Доступ для диспетчера',
    extensions:{storyPoints:13},
  }),201);
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/'+f.main.id+'/permission-levels','POST',
    {name:'Закрытая смена',principals:['role:admin']}),201);
  await response(await f.request(f.admin,issuePath(original.key)+'/security','PUT',{levelId:level.id}),204);
  const copy = await response<Issue>(await f.request(f.admin,issuePath(original.key)+'/clone','POST',{}),201);
  const splitPath = issuePath(original.key)+'/split';
  await rejected(await f.request(f.admin,splitPath,'POST',{title:'Неверный спринт',sprintId:randomUUID()}),404,'NOT_FOUND');
  const split = await response<Issue>(await f.request(f.admin,splitPath,'POST',{
    title:'Переоборудовать въездные ворота',sourceStoryPoints:8,storyPoints:5,
  }),201);
  assert.equal(split.typeId,original.typeId);
  assert.equal(split.status.category,'todo');
  assert.equal(split.resolvedAt,null);
  assert.equal(split.extensions?.storyPoints,5);
  assert.equal((await response<Issue>(await f.request(f.admin,issuePath(original.key)),200)).extensions?.storyPoints,8);
  for (const issue of [copy,split]) await rejected(await f.request(f.viewer,issuePath(issue.key)),404,'NOT_FOUND');
  const {items} = await response<Page<Issue>>(await f.request(f.admin,f.list),200);
  assert.equal(items.length,3);
  const {items: links} = await response<Page<IssueLink>>(await f.request(f.admin,issuePath(split.key)+'/links'),200);
  assert.equal(links[0]?.issue.id,original.id);
});

test('clone copies selected sprint, comments and custom fields and keeps the active component assignment', async t => {
  const f = await issueFixture(t);
  const project = '/projects/'+f.main.id;
  const field = await response<CustomFieldDefinition>(await f.request(f.admin,project+'/custom-fields','POST',
    {name:'Маршрут поставки',kind:'textarea'}),201);
  const component = await response<IssueComponent>(await f.request(f.admin,project+'/components','POST',
    {name:'Терминал для охлаждённых грузов'}),201);
  const {rows:[board]} = await f.db.pool.query<{id:string; version:number}>(
    "SELECT id,version FROM boards WHERE project_id=$1 AND kind='scrum'",[f.main.id],
  );
  const boardPath = '/boards/'+board!.id;
  const sprint = await response<Sprint>(await f.request(f.admin,boardPath+'/sprints','POST',
    {name:'Ускорение зимней приемки'}),201);
  const value = 'Участки контроля и ответственные за приёмку. '.repeat(20);
  const original = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Перенастроить терминал', extensions:{components:[component.id],customFields:{[field.id]:value}},
  }),201);
  await response(await f.request(f.admin,boardPath+'/move','POST',
    {version:board!.version,issueIds:[original.id],sprintId:sprint.id}),200);
  const path = issuePath(original.key);
  const comment = await response<IssueComment>(await f.request(f.member,path+'/comments','POST',
    {body:'Данные сверены по накладной № 32.'}),201);
  const all = await response<Issue>(await f.request(f.admin,path+'/clone','POST',{
    includeSprint:true, includeCustomFields:true, includeComments:true,
  }),201);
  assert.equal(all.extensions?.sprint,sprint.id);
  assert.deepEqual(all.extensions?.customFields,{[field.id]:value});
  assert.deepEqual(all.extensions?.components,[{id:component.id,name:component.name,archived:false}]);
  const comments = await response<Page<IssueComment>>(await f.request(f.viewer,issuePath(all.key)+'/comments'),200);
  assert.ok(comments.items[0]);
  assert.notEqual(comments.items[0].id,comment.id);
  assert.equal(comments.items[0].body,comment.body);
  assert.equal(comments.items[0].author.id,f.member.id);
  const simple = await response<Issue>(await f.request(f.admin,path+'/clone','POST',{}),201);
  assert.equal(simple.extensions?.sprint,undefined);
  assert.equal(simple.extensions?.customFields,undefined);
  assert.deepEqual((await response<Page<IssueComment>>(await f.request(f.viewer,issuePath(simple.key)+'/comments'),200)).items,[]);
});

test('create linked validates both projects and atomically creates the selected relation', async t => {
  const f = await issueFixture(t);
  const other = await f.project('LOAD');
  const source = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Подготовить новый реестр рейсов'}),201);
  const path = issuePath(source.key)+'/create-linked';
  await rejected(await f.request(f.member,path,'POST',{projectId:other.id,type:'blocks',issue:{title:'Перевесить окно'}}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,path,'POST',{projectId:other.id,type:randomUUID(),issue:{title:'Перевесить окно'}}),404,'NOT_FOUND');
  const targetPath = '/projects/'+other.id+'/issues';
  assert.deepEqual((await response<Page<Issue>>(await f.request(f.admin,targetPath),200)).items,[]);
  const created = await response<Issue>(await f.request(f.admin,path,'POST',{
    projectId:other.id,type:'blocks',issue:{title:'Сверить пропуска на погрузку',description:'На 20 машин'},
  }),201);
  assert.equal(created.projectId,other.id);
  const {items} = await response<Page<IssueLink>>(await f.request(f.admin,issuePath(source.key)+'/links'),200);
  assert.equal(items[0]?.type,'blocks');
  assert.equal(items[0]?.issue.id,created.id);
  assert.deepEqual((await response<Page<IssueLink>>(await f.request(f.member,issuePath(source.key)+'/links'),200)).items,[]);
});
test('default clone title uses the language of the initiating profile', async t => {
  const f = await issueFixture(t);
  const title = 'Проверка пломб после разгрузки';
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  for (const [language, prefix] of [['de', 'Kopie: '], ['en', 'Clone: '], ['ru', 'Копия: ']]) {
    await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Диспетчер Приёмки', language, theme: 'system'}), 200);
    const copy = await response<Issue>(await f.request(f.member, issuePath(issue.key) + '/clone', 'POST', {}), 201);
    assert.equal(copy.title, prefix + title);
  }
});
