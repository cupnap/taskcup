import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Issue, Page, Project} from '@taskcup/shared';
import {WebhookProjection} from '../src/modules/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

const categories = '/projects/categories';
type Category = {id:string; name:string; description:string};
type Shortcut = {id:string; name:string; url:string};

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const sysadmin = await f.user('Администратор каталога');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [sysadmin.id]);
  return {...f, sysadmin, projectPath:'/projects/' + f.main.id};
}

async function addCategory(f: Awaited<ReturnType<typeof fixture>>, name:string) {
  return response<Category>(await f.request(f.sysadmin, categories, 'POST', {name, description:' ' + 'А'.repeat(300) + ' '}),201);
}

test('only site administrators may change project keys and categories', async t => {
  const f = await fixture(t);
  const category = await addCategory(f,'Управление отгрузкой');
  const update = (actor: typeof f.admin, changes: unknown) => f.request(actor,f.projectPath,'PATCH',changes);
  await rejected(await update(f.admin,{key:'DISPATCH',name:'Приёмка груза'}),403,'FORBIDDEN');
  await rejected(await update(f.admin,{categoryId:category.id}),403,'FORBIDDEN');
  const original = await response<Project>(await f.request(f.admin,f.projectPath),200);
  assert.equal(original.key,f.main.key);
  assert.equal(original.categoryId,undefined);
  assert.notEqual(original.name,'Приёмка груза');
  await rejected(await f.request(f.admin,'/projects/by-key/DISPATCH'),404,'NOT_FOUND');
  await rejected(await update(f.sysadmin,{key:'!!!'}),400,'INVALID_INPUT');
  await rejected(await update(f.sysadmin,{categoryId:randomUUID()}),404,'NOT_FOUND');
  await rejected(await f.request(f.outsider,f.projectPath,'PATCH',{categoryId:category.id}),404,'NOT_FOUND');
  const changed = await response<Project>(await update(f.sysadmin,{key:'DISPATCH',categoryId:category.id}),200);
  assert.deepEqual([changed.key,changed.categoryId,changed.categoryName],['DISPATCH',category.id,category.name]);
  await rejected(await update(f.admin,{categoryId:null}),403,'FORBIDDEN');
  const ordinary = await response<Project>(await update(f.admin,{name:'Приёмка груза'}),200);
  assert.deepEqual([ordinary.name,ordinary.categoryId],['Приёмка груза',category.id]);
  assert.equal((await response<Project>(await update(f.sysadmin,{categoryId:null}),200)).categoryId,undefined);
});

test('a project administrator token cannot change site-level project attributes', async t => {
  const f = await fixture(t);
  const issueToken = async (scopes:string[]) =>
    (await response<{secret:string}>(await f.request(f.sysadmin,'/profile/tokens','POST',{
      name:'Обновление каталога проектов',scopes,
    }),201)).secret;
  const rename = (secret:string) => fetch(f.base + f.projectPath,{
    method:'PATCH',headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:JSON.stringify({key:'DISPATCH'}),
  });
  await rejected(await rename(await issueToken(['project:admin'])),403,'FORBIDDEN');
  assert.equal((await response<Project>(await rename(await issueToken(['project:admin','system:admin'])),200)).key,'DISPATCH');
});

test('self-service project creation cannot assign a site category', async t => {
  const f = await fixture(t);
  const previous = process.env.PROJECT_CREATE_FOR_ALL_USERS;
  process.env.PROJECT_CREATE_FOR_ALL_USERS = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.PROJECT_CREATE_FOR_ALL_USERS;
    else process.env.PROJECT_CREATE_FOR_ALL_USERS = previous;
  });
  const category = await addCategory(f,'Региональная доставка');
  const input = {key:'REGION',name:'План региональных поставок'};
  await rejected(await f.request(f.admin,'/projects','POST',{...input,categoryId:category.id}),403,'FORBIDDEN');
  const project = await response<Project>(await f.request(f.admin,'/projects','POST',input),201);
  assert.equal(project.key,input.key);
  assert.equal(project.categoryId,undefined);
  const siteProject = await response<Project>(await f.request(f.sysadmin,'/projects','POST',{
    ...input,key:'DELIVERY',categoryId:category.id,
  }),201);
  assert.equal(siteProject.categoryId,category.id);
});

test('category administration serializes duplicate names, journals changes and detaches projects', async t => {
  const f = await fixture(t);
  await rejected(await f.request(f.viewer, categories, 'POST', {name:'Снабжение'}),403,'FORBIDDEN');
  await rejected(await f.request(f.sysadmin,categories,'POST',{name:'\u0000'}),400,'INVALID_INPUT');
  const duplicate = await Promise.all(['Снабжение','снабжение'].map(name => f.request(f.sysadmin,categories,'POST',{name})));
  assert.deepEqual(duplicate.map(r => r.status).sort(),[201,409]);
  const category = await response<Category>(duplicate.find(r => r.status === 201)!,201);
  const other = await addCategory(f,'Внутренние проекты');
  assert.equal(other.description.length,300);
  const fromCatalogue = await response<Page<Category>>(await f.request(f.viewer,categories + '?limit=1'),200);
  assert.ok(fromCatalogue.nextCursor);
  const nextPage = await response<Page<Category>>(await f.request(f.viewer,categories + '?limit=1&cursor=' + fromCatalogue.nextCursor),200);
  assert.equal(nextPage.items.length,1);
  assert.notEqual(fromCatalogue.items[0]?.id,nextPage.items[0]?.id);
  const path = categories + '/' + category.id;
  await rejected(await f.request(f.sysadmin,categories + '/broken','PATCH',{name:'Отгрузка'}),400,'INVALID_INPUT');
  await rejected(await f.request(f.sysadmin,categories + '/' + randomUUID(),'DELETE'),404,'NOT_FOUND');
  const project = await response<Project>(await f.request(f.sysadmin,f.projectPath,'PATCH',{categoryId:category.id}),200);
  assert.equal(project.categoryId,category.id);
  const filtered = await response<Page<Project>>(await f.request(f.viewer,'/projects?categoryId=' + category.id),200);
  assert.deepEqual(filtered.items.map(p => p.id),[f.main.id]);
  await response<Category>(await f.request(f.sysadmin,path,'PATCH',{name:'Транспорт',description:''}),200);
  assert.equal((await response<Project>(await f.request(f.viewer,f.projectPath),200)).categoryName,'Транспорт');
  assert.equal((await f.request(f.sysadmin, path, 'DELETE')).status,204);
  assert.equal((await response<Project>(await f.request(f.viewer,f.projectPath),200)).categoryId,undefined);
  const {rows:[audit]} = await f.db.pool.query<{changes:number}>(`SELECT count(*)::int AS changes FROM audit_entries
    WHERE actor_id=$1 AND action='projects.categories.manage' AND object_id=$2`,[f.sysadmin.id,category.id]);
  assert.equal(audit?.changes,3);
});

test('project stars are idempotent and private to each user, disappear after access is revoked', async t => {
  const f = await fixture(t);
  const star = f.projectPath + '/star';
  await rejected(await f.request(f.outsider,star,'PUT'),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,'/projects/invalid/star','PUT'),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,star,'PUT',{userId:f.admin.id}),400,'INVALID_INPUT');
  const stars = () => Promise.all(Array.from({length:3},() => f.request(f.viewer,star,'PUT')));
  assert.deepEqual((await stars()).map(r => r.status),[204,204,204]);
  const list = async (who: typeof f.viewer, filter:string) =>
    (await response<Page<Project>>(await f.request(who,'/projects?' + filter),200)).items;
  assert.deepEqual((await list(f.viewer,'starred=true')).map(p => [p.id,p.starred]),[[f.main.id,true]]);
  assert.deepEqual(await list(f.viewer,'starred=false'),[]);
  assert.deepEqual(await list(f.member,'starred=true'),[]);
  await response(await f.request(f.admin,f.projectPath,'PATCH',{archived:true}),200);
  await rejected(await f.request(f.outsider,star,'PUT'),404,'NOT_FOUND');
  await rejected(await f.request(f.member,star,'PUT'),409,'PROJECT_ARCHIVED');
  assert.deepEqual((await list(f.viewer,'starred=true')).map(p => p.id),[f.main.id]);
  await response(await f.request(f.admin,f.projectPath,'PATCH',{archived:false}),200);
  assert.equal((await list(f.member,'starred=false'))[0]?.id,f.main.id);
  await response(await f.request(f.admin,f.projectPath + '/members/' + f.viewer.id,'DELETE'),204);
  assert.deepEqual(await list(f.viewer,'starred=true'),[]);
  await rejected(await f.request(f.viewer,star,'DELETE'),404,'NOT_FOUND');
  await response(await f.request(f.member,star,'PUT'),204);
  await response(await f.request(f.member,star,'DELETE'),204);
  await response(await f.request(f.member,star,'DELETE'),204);
  assert.deepEqual(await list(f.member,'starred=true'),[]);
});

test('project shortcuts admit readers and editors, reject unsafe links and hide foreign IDs', async t => {
  const f = await fixture(t);
  const other = await f.project('YARD');
  const path = f.projectPath + '/shortcuts';
  const shortcutInput = {name:'План отгрузки',url:'https://wiki.example.test/доставка?спринт=декабрь'};
  await rejected(await f.request(f.outsider,path),404,'NOT_FOUND');
  await rejected(await f.request(f.viewer,path,'POST',shortcutInput),403,'FORBIDDEN');
  for (const url of ['no-protocol.example', 'javascript:alert(1)', 'https://user:secret@wiki.example.test/'])
    await rejected(await f.request(f.admin,path,'POST',{name:shortcutInput.name,url}),400,'INVALID_INPUT');
  const shortcut = await response<Shortcut>(await f.request(f.admin,path,'POST',shortcutInput),201);
  assert.deepEqual(shortcut,{...shortcutInput,id:shortcut.id});
  const page = await response<Page<Shortcut>>(await f.request(f.viewer,path),200);
  assert.deepEqual(page,{items:[shortcut],nextCursor:null});
  const foreign = '/projects/' + other.id + '/shortcuts/' + shortcut.id;
  await rejected(await f.request(f.admin,foreign,'PATCH',{name:'Перенести'}),404,'NOT_FOUND');
  await rejected(await f.request(f.admin,path + '/invalid','DELETE'),400,'INVALID_INPUT');
  await rejected(await f.request(f.viewer,path + '/' + shortcut.id,'DELETE'),403,'FORBIDDEN');
  const updated = await response<Shortcut>(await f.request(f.admin,path + '/' + shortcut.id,'PATCH',{name:'Новый график'}),200);
  assert.equal(updated.name,'Новый график');
  assert.equal(updated.url,shortcutInput.url);
  await response(await f.request(f.admin,path + '/' + shortcut.id,'DELETE'),204);
  assert.deepEqual((await response<Page<Shortcut>>(await f.request(f.viewer,path),200)).items,[]);
});

test('TQL category supports case-insensitive matching, sorting, negation and empty values within project visibility', async t => {
  const f = await fixture(t);
  const yard = await f.project('YARD');
  const plain = await f.project('PLAIN');
  const secret = await f.project('HUSH');
  await f.db.pool.query("INSERT INTO project_members(project_id,user_id,role) SELECT unnest($1::uuid[]),$2,'viewer'", [[yard.id,plain.id],f.viewer.id]);
  for (const [projectId, name] of [[f.main.id,'Электроника'],[yard.id,'Доставка'],[secret.id,'Секретные закупки']] as const) {
    await f.db.pool.query(`WITH created AS (INSERT INTO project_categories(name) VALUES($2) RETURNING id)
      UPDATE projects SET category_id=(SELECT id FROM created) WHERE id=$1`,[projectId,name]);
  }
  for (const project of [f.main,yard,plain,secret])
    await response<Issue>(await f.request(f.admin,'/projects/' + project.id + '/issues','POST',{title:'Проверка комплектации'}),201);
  const query = async (q:string) => (await response<{items:Issue[]}>(
    await f.request(f.viewer,'/query/search?' + new URLSearchParams({q})),200)).items.map(i => i.key);
  assert.deepEqual(await query('category = "доставка"'),['YARD-1']);
  assert.deepEqual(await query('category IN ("Электроника", "Доставка") ORDER BY category ASC'),['YARD-1','SHIP-1']);
  assert.deepEqual(await query('category != "Электроника"'),['YARD-1']);
  assert.deepEqual(await query('NOT (category = "Электроника")'),['YARD-1']);
  assert.deepEqual(await query('category IS EMPTY'),['PLAIN-1']);
  assert.deepEqual(await query('category = "Секретные закупки"'),[]);
  const suggestions = await response<{values:string[]}>(await f.request(f.viewer,'/query/suggestions?field=category'),200);
  assert.deepEqual(suggestions.values.sort(),['Доставка','Электроника']);
  const columns = await response<{items:{key:string;values:{category:string|null}}[]}>(await f.request(f.viewer,
    '/query/search?' + new URLSearchParams({q:'ORDER BY category ASC NULLS LAST',columns:'key,category'})),200);
  assert.deepEqual(columns.items.map(({key,values}) => [key,values.category]),
    [['YARD-1','Доставка'],['SHIP-1','Электроника'],['PLAIN-1',null]]);
  await rejected(await f.request(f.viewer,'/query/search?' + new URLSearchParams({q:'category ~ "Электроника"'})),400,'TQL_INVALID');
});

test('catalogue tokens enforce write scopes and webhook events keep links and hidden project IDs private', async t => {
  const f = await fixture(t);
  const issueToken = async (who: typeof f.viewer, scope:string) =>
    (await response<{secret:string}>(await f.request(who,'/profile/tokens','POST',{name:'Сверка каталога',scopes:[scope]}),201)).secret;
  const bearer = (secret:string,path:string,method:string,body?:unknown) => fetch(f.base + path, {
    method,headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const read = await issueToken(f.viewer,'read');
  const write = await issueToken(f.viewer,'write');
  await rejected(await bearer(read,f.projectPath + '/star','PUT'),404,'NOT_FOUND');
  assert.equal((await bearer(write,f.projectPath + '/star','PUT')).status,204);
  const category = await addCategory(f,'Диспетчерская');
  const shortcut = await response<Shortcut>(await f.request(f.admin,f.projectPath + '/shortcuts','POST',{
    name:'Смена',url:'mailto:dispatch@example.test',
  }),201);
  const events = await f.db.pool.query<{id:string; type:string}>(`SELECT id,type FROM outbox_events
    WHERE type IN ('projects.category.changed','projects.shortcut.changed')`);
  const categoryEvent = events.rows.find(e => e.type === 'projects.category.changed')!;
  const shortcutEvent = events.rows.find(e => e.type === 'projects.shortcut.changed')!;
  const projection = f.app.get(WebhookProjection);
  const actor = (user:typeof f.viewer,sysadmin=false) => ({id:user.id,sysadmin,sessionId:''});
  const client = await f.db.pool.connect();
  try {
    const categoryJob = await projection.reference(client,categoryEvent.id,null);
    assert.deepEqual(await projection.visibleObjects(client,actor(f.viewer),categoryJob),[]);
    assert.deepEqual(await projection.visibleObjects(client,actor(f.sysadmin,true),categoryJob),
      [{kind:'project-category',id:category.id,operation:'created'}]);
    const shortcutJob = await projection.reference(client,shortcutEvent.id,f.main.id);
    assert.deepEqual(await projection.visibleObjects(client,actor(f.outsider),shortcutJob),[]);
    const publicShortcut = await projection.visibleObjects(client,actor(f.viewer),shortcutJob);
    assert.deepEqual(publicShortcut,[{kind:'project-shortcut',id:shortcut.id,projectId:f.main.id,operation:'created'}]);
    await response(await f.request(f.admin,f.projectPath + '/members/' + f.viewer.id,'DELETE'),204);
    assert.deepEqual(await projection.visibleObjects(client,actor(f.viewer),shortcutJob),[]);
  } finally {
    client.release();
  }
});

test('saved project and issue key filters resolve aliases without revealing renamed private projects', async t => {
  const f = await fixture(t);
  await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Первичная отгрузка'}),201);
  await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Контроль отгрузки'}),201);
  await response<Project>(await f.request(f.sysadmin,f.projectPath,'PATCH',{key:'SUPPLY'}),200);
  const query = async (q:string,who=f.viewer) => (await response<{items:Issue[]}>(
    await f.request(who,'/query/search?' + new URLSearchParams({q})),200)).items.map(i => i.key);
  assert.deepEqual(await query('project = SHIP ORDER BY key'),['SUPPLY-1','SUPPLY-2']);
  assert.deepEqual(await query('project = "ship" AND key = SHIP-1'),['SUPPLY-1']);
  assert.deepEqual(await query('project IN (SHIP, MISSING) AND key IN (SHIP-2)'),['SUPPLY-2']);
  assert.deepEqual(await query('project = SHIP AND key >= SUPPLY-2'),['SUPPLY-2']);
  assert.deepEqual(await query('project = SHIP OR key = SHIP-1',f.outsider),[]);
});
