import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

const root = '/rest/api/3';
const api = '/..' + root;

test('Jira REST v3 permissions check caller grants and hidden references in a batch', async t => {
  const f = await issueFixture(t);
  const privateProject = await f.project('PRIV', f.outsider);
  const issue = await response<{id: string; key: string}>(await f.request(f.member, f.list, 'POST', {title:'Сверка документов'}), 201);
  const check = '?permissions=BROWSE_PROJECTS,EDIT_ISSUES&issueKey=' + issue.key;
  type Grants = {permissions: Record<string,{havePermission:boolean}>};
  const viewer = await response<Grants>(await f.request(f.viewer, api + '/mypermissions' + check), 200);
  assert.equal(viewer.permissions.BROWSE_PROJECTS?.havePermission, true);
  assert.equal(viewer.permissions.EDIT_ISSUES?.havePermission, false);
  const editor = await response<Grants>(await f.request(f.member, api + '/mypermissions' + check), 200);
  assert.equal(editor.permissions.EDIT_ISSUES?.havePermission, true);
  const anywhere = await response<Grants>(await f.request(f.member, api + '/mypermissions?permissions=EDIT_ISSUES'), 200);
  assert.equal(anywhere.permissions.EDIT_ISSUES?.havePermission, true);
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Проверка доступа',scopes:['read'],
  }),201);
  const readGrant = await response<Grants>(await fetch(new URL(root + '/mypermissions' + check,f.base),{
    headers:{authorization:'Bearer ' + secret},
  }),200);
  assert.equal(readGrant.permissions.BROWSE_PROJECTS?.havePermission, true);
  assert.equal(readGrant.permissions.EDIT_ISSUES?.havePermission, false);
  const criteria = '?permissions=BROWSE_PROJECTS&projectKey=';
  const hidden = await response(await f.request(f.member, api + '/mypermissions' + criteria + privateProject.key), 404);
  const missing = await response(await f.request(f.member, api + '/mypermissions' + criteria + 'MISS'), 404);
  assert.deepEqual(hidden, missing);
  await rejected(await f.request(f.member, api + '/mypermissions?permissions=__proto__'), 400, 'INVALID_INPUT');
  const payload = {globalPermissions:['ADMINISTER'], projectPermissions:[
    {permissions:['EDIT_ISSUES'],projects:[f.main.id,privateProject.id,randomUUID()],issues:[issue.id,randomUUID()]},
  ]};
  assert.deepEqual(await response(await f.request(f.member, api + '/permissions/check', 'POST', payload), 200), {
    globalPermissions:[], projectPermissions:[{permission:'EDIT_ISSUES',projects:[f.main.id],issues:[issue.id]}],
  });
  await rejected(await f.request(f.member, api + '/permissions/check', 'POST', {...payload, accountId:f.viewer.id}), 403, 'FORBIDDEN');
});

test('Jira REST v3 projects page visible results and expose components and versions by key or ID', async t => {
  const f = await issueFixture(t);
  const privateProject = await f.project('PRIV', f.outsider);
  const project = api + '/project/' + f.main.key;
  const directory = await response<{values:{id:string;key:string}[]; isLast:boolean}>(
    await f.request(f.member, api + '/project/search?maxResults=1'), 200);
  assert.deepEqual(directory.values.map(({key})=>key), [f.main.key]);
  assert.match(directory.values[0]!.id,/^[1-9][0-9]*$/);
  assert.equal(directory.isLast, true);
  const detail = await response<{id:string;key:string}>(await f.request(f.viewer, project), 200);
  assert.equal(detail.id,directory.values[0]!.id);
  assert.equal(detail.key, f.main.key);
  assert.deepEqual(await response(await f.request(f.viewer, api + '/project/' + f.main.id), 200), detail);
  assert.deepEqual(await response(await f.request(f.viewer, api + '/project/' + privateProject.key), 404),
    await response(await f.request(f.viewer, api + '/project/MISS'), 404));
  await rejected(await f.request(f.viewer, project + '?expand[]=unknown'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, project, 'PUT', {name:'Склад'}), 403, 'FORBIDDEN');
  const saved = await response<{name:string}>(await f.request(f.admin, project, 'PUT', {name:'Склад'}), 200);
  assert.equal(saved.name, 'Склад');
  const search = await response<{values:{id:string}[]}>(await f.request(f.viewer,
    api + '/project/search?query=' + encodeURIComponent('склад')),200);
  assert.deepEqual(search.values.map(value=>value.id),[detail.id]);
  const created = await response<{id:string}>(await f.request(f.admin, api + '/component', 'POST', {project:f.main.key,name:'Электроника'}), 201);
  const components = await response<{id:string}[]>(await f.request(f.viewer, project + '/components'), 200);
  assert.deepEqual(components.map(value => value.id), [created.id]);
  await rejected(await f.request(f.viewer, api + '/version', 'POST', {project:f.main.key,name:'2026.11'}), 403, 'FORBIDDEN');
  const version = await response<{id:string}>(await f.request(f.admin, api + '/version', 'POST', {project:f.main.key,name:'2026.11'}), 201);
  const versions = await response<{values:{id:string}[]}>(await f.request(f.viewer, project + '/version'), 200);
  assert.deepEqual(versions.values.map(value => value.id), [version.id]);
  await rejected(await f.request(f.admin, api + '/version', 'POST', {project:f.main.key,name:'2026.11', releaseDate:'monday'}), 400, 'INVALID_INPUT');
});

test('Jira REST v3 catalogues and screen schemes enforce project and admin permissions', async t => {
  const f = await issueFixture(t);
  const priorities = await response<{id:string;name:string}[]>(await f.request(f.viewer, api + '/priority'), 200);
  const resolutions = await response<{id:string;name:string}[]>(await f.request(f.viewer, api + '/resolution'), 200);
  assert.ok(priorities.length > 0);
  assert.ok(resolutions.length > 0);
  const statuses = await response<{id:string;name:string}[]>(await f.request(f.viewer, api + '/status'), 200);
  assert.ok(statuses.length > 0);
  await rejected(await f.request(f.outsider, api + '/status/' + statuses[0]!.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, api + '/priority/broken'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, api + '/screenscheme'), 403, 'FORBIDDEN');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const schemes = await response<{values:unknown[];isLast:boolean}>(await f.request(f.admin, api + '/screenscheme'), 200);
  assert.ok(Array.isArray(schemes.values));
  const spec = await response<{paths:Record<string,{get:{'x-permission':string;servers:{url:string}[]}}>}>(
    await fetch(f.base + '/openapi.json'), 200);
  assert.equal(spec.paths[root + '/screenscheme']?.get['x-permission'], 'screens.manage');
  assert.deepEqual(spec.paths[root + '/status']?.get.servers, [{url:'/'}]);
});

test('project property and screen tab writes retain the domain guards and reject stale changes', async t => {
  const f = await issueFixture(t);
  const path = api + '/project/' + f.main.key + '/properties/transport.zone';
  await rejected(await f.request(f.viewer,path,'PUT',null),403,'FORBIDDEN');
  const property = await response<{key:string;value:unknown}>(await f.request(f.admin,path,'PUT',null),201);
  assert.deepEqual(property,{key:'transport.zone',value:null});
  const keys = await response<{keys:{key:string;self:string}[]}>(await f.request(f.viewer,path.slice(0,path.lastIndexOf('/'))),200);
  const publicProject = await response<{id:string}>(await f.request(f.admin,api+'/project/'+f.main.key),200);
  assert.deepEqual(keys.keys,[{key:'transport.zone',self:'http://taskcup.test/rest/api/3/project/' + publicProject.id + '/properties/transport.zone'}]);
  assert.deepEqual(await response(await f.request(f.viewer,path),200),property);
  await rejected(await f.request(f.outsider,path),404,'NOT_FOUND');
  await response(await f.request(f.admin,path,'DELETE'),204);
  await rejected(await f.request(f.viewer,path),404,'NOT_FOUND');

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const initial = await response<{id:string;version:number}>(await f.request(f.admin,api + '/screens','POST',{
    name:'Приём товара',description:'',tabs:[{id:randomUUID(),name:'Общие',fields:['title']}],
  }),201);
  const tabs = api + '/screens/' + initial.id + '/tabs';
  await rejected(await f.request(f.viewer,tabs,'POST',{name:'Акт'}),403,'FORBIDDEN');
  const results = await Promise.all(['Акт','Накладная'].map(name=>f.request(f.admin,tabs,'POST',{name,version:initial.version})));
  assert.deepEqual(results.map(result=>result.status).sort(),[201,409]);
  const all = await response<{id:string;name:string}[]>(await f.request(f.admin,tabs),200);
  assert.equal(all.length,2);
  const destination = tabs + '/' + all[1]!.id + '/fields';
  const added = await response<{id:string}>(await f.request(f.admin,destination,'POST',{fieldId:'description'}),201);
  assert.equal(added.id,'description');
  await rejected(await f.request(f.admin,destination,'POST',{fieldId:'badField'}),400,'INVALID_INPUT');
  await response(await f.request(f.admin,destination + '/description','DELETE'),204);
  assert.deepEqual(await response(await f.request(f.admin,destination),200),[]);
});
