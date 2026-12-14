import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import {taskcupRecord} from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

const itemSchema = z.object({
  request:z.object({
    method:z.string(),
    auth:z.object({
      type:z.string(),
      bearer:z.array(z.object({key:z.string(),value:z.string()})).optional(),
      basic:z.array(z.object({key:z.string(),value:z.string()})).optional(),
    }),
    url:z.object({
      raw:z.string(),variable:z.array(z.object({key:z.string()})),
      query:z.array(z.object({key:z.string(),value:z.string(),disabled:z.boolean()})),
    }),
    body:z.object({mode:z.string(),formdata:z.array(z.object({key:z.string(),type:z.string()})).optional()}).optional(),
  }),
});
const collectionSchema = z.object({
  info:z.object({schema:z.string()}),
  variable:z.array(z.object({key:z.string(),value:z.string()})),
  item:z.array(z.object({item:z.array(itemSchema)})),
});
const specSchema = z.object({
  paths:taskcupRecord(z.string(),taskcupRecord(z.string(),z.object({
    responses:taskcupRecord(z.string(),z.object({headers:taskcupRecord(z.string(),z.unknown()).optional()})),
  }))),
});

test('Postman Collection v2.1 represents every OpenAPI operation and carries no credentials', async t => {
  const f = await issueFixture(t);
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Проверка запроса Postman',scopes:['read'],
  }),201);
  const downloaded = await fetch(f.base+'/postman.json');
  assert.match(downloaded.headers.get('content-disposition') ?? '', /taskcup.postman_collection.json/);
  const collection = collectionSchema.parse(await response(downloaded,200));
  assert.equal(collection.info.schema,'https://schema.postman.com/json/collection/v2.1.0/collection.json');
  assert.equal(collection.variable.find(variable=>variable.key==='token')?.value,'');
  assert.ok(!JSON.stringify(collection).includes(secret));
  const spec = specSchema.parse(await response(await fetch(f.base+'/openapi.json'),200));
  const all = collection.item.flatMap(folder=>folder.item);
  assert.equal(all.length,Object.values(spec.paths).flatMap(Object.keys).length);
  const profile = all.find(({request})=>request.method==='GET' && request.url.raw==='{{baseUrl}}/api/profile')!.request;
  assert.deepEqual(profile.auth.bearer,[{key:'token',value:'{{token}}'}]);
  const origin = new URL(f.base).origin;
  const authorized = await fetch(profile.url.raw.replace('{{baseUrl}}',origin),{
    headers:{Authorization:'Bearer '+profile.auth.bearer![0]!.value.replace('{{token}}',secret)},
  });
  assert.equal((await response<{id:string}>(authorized,200)).id,f.member.id);
  for (const version of [2,3]) {
    const jira = all.find(({request})=>request.method==='GET' && request.url.raw.startsWith('{{baseUrl}}/rest/api/'+version+'/search'))!.request;
    assert.equal(jira.auth.type,'basic');
    assert.deepEqual(jira.auth.basic,[{key:'username',value:'{{jiraUsername}}'},{key:'password',value:'{{token}}'}]);
  }
  const mcp = all.find(({request})=>request.method==='POST' && request.url.raw==='{{baseUrl}}/mcp')!.request;
  assert.equal(mcp.auth.type,'bearer');
  const openapi = all.find(({request})=>request.url.raw==='{{baseUrl}}/api/openapi.json')!.request;
  assert.equal(openapi.auth.type,'noauth');
  const upload = all.find(({request})=>request.method==='POST' && request.url.raw==='{{baseUrl}}/api/issues/:issueKey/attachments')!.request;
  assert.deepEqual(upload.url.variable,[{key:'issueKey'}]);
  assert.equal(upload.body?.mode,'formdata');
  assert.ok(upload.body.formdata?.some(field=>field.key==='file' && field.type==='file'));
});

test('OpenAPI documents admission limit headers on protected and anonymous routes', async t => {
  const f = await issueFixture(t);
  const spec = specSchema.parse(await response(await fetch(f.base+'/openapi.json'),200));
  const profile = spec.paths['/profile']!.get!.responses;
  assert.ok(profile['200']?.headers?.['X-RateLimit-Remaining']);
  assert.deepEqual(Object.keys(profile['429']?.headers ?? {}).sort(),[
    'RateLimit-Reason','Retry-After','X-RateLimit-Limit','X-RateLimit-NearLimit','X-RateLimit-Remaining','X-RateLimit-Reset',
  ]);
  const anonymous = spec.paths['/auth/session-policy']!.get!.responses;
  assert.ok(anonymous['200']?.headers?.['X-RateLimit-Remaining']);
  assert.deepEqual(anonymous['429']?.headers,profile['429']?.headers);
  assert.equal(spec.paths['/health']?.get?.responses['200']?.headers,undefined);
});
