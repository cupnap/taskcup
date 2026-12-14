import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';

test('Jira REST v3 serverInfo uses the configured origin and OpenAPI mounts it at the root', async t => {
  const f = await issueFixture(t);
  const path = '/rest/api/3/serverInfo';
  const reply = await f.request(f.viewer, '/..' + path);
  const info = await response<{baseUrl: string; serverTitle: string; deploymentType: string}>(reply, 200);
  assert.equal(info.baseUrl, 'http://taskcup.test');
  assert.equal(info.serverTitle, 'Taskcup');
  assert.equal(info.deploymentType, 'Server');
  await rejected(await f.request(f.viewer, '/..' + path + '?surprise=true'), 400, 'INVALID_INPUT');
  await rejected(await fetch(new URL(path, f.base)), 401, 'UNAUTHENTICATED');
  await rejected(await f.request(f.viewer, '/rest/api/3/serverInfo'), 404, 'NOT_FOUND');

  const spec = await response<{paths: Record<string,{get: {'x-token-scopes': string[]; servers: {url:string}[]}}>}>(
    await fetch(f.base + '/openapi.json'), 200);
  assert.deepEqual(spec.paths[path]?.get.servers, [{url:'/'}]);
  assert.ok(spec.paths[path]?.get['x-token-scopes'].includes('read'));
});

test('versioned Taskcup extensions keep the original response, scopes and visibility', async t => {
  const f = await issueFixture(t);
  const hidden = await f.project('PRIV', f.outsider);
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Сборщик метрик',scopes:['read'],
  }),201);
  const bearer = (path: string, method = 'GET', body?: unknown) => fetch(new URL(path,f.base),{
    method,headers:{authorization:'Bearer ' + secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
  const native = '/rest/api/3/taskcup/projects';
  assert.deepEqual(await response(await bearer(native),200),await response(await bearer('/api/projects'),200));
  assert.deepEqual(await response(await bearer(native + '/' + hidden.id),404),
    await response(await bearer(native + '/3d06978c-eadb-4f46-89ab-a85fe380d987'),404));
  await rejected(await bearer(native + '/' + f.main.id,'PATCH',{name:'Новый склад'}),403,'FORBIDDEN');
  await rejected(await bearer('/rest/api/3/taskcup/profile/password','POST',{}),404,'NOT_FOUND');
  const spec = await response<{paths:Record<string,Record<string,{'x-token-scopes':string[];servers:{url:string}[]}>>}>(
    await fetch(f.base + '/openapi.json'),200);
  assert.deepEqual(spec.paths[native]?.get?.['x-token-scopes'],spec.paths['/projects']?.get?.['x-token-scopes']);
  assert.deepEqual(spec.paths[native]?.get?.servers,[{url:'/'}]);
  assert.equal(spec.paths['/rest/api/3/taskcup/profile/password'],undefined);
});
