import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {importPreviewSchema, importSavedMappingPageSchema, importSavedMappingSchema, type TokenScope} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {until} from './fixtures/webhooks';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const preview = {format:'csv',content:'Тема\nЗаменить замок в пункте выдачи\n'};
const mapping = {
  name:'Выдача посылок',
  mapping:{version:1,delimiter:',',columns:[{index:0,header:'Тема',field:'title'}]},
};

function bearer(f: Fixture, secret: string, path: string, method = 'GET', body?: unknown) {
  return fetch(f.base + path, {
    method, headers:{authorization:'Bearer '+secret,'content-type':'application/json'},
    body:body === undefined ? undefined : JSON.stringify(body),
  });
}

async function issueToken(f: Fixture, owner: IssueTestUser, scope: TokenScope, path = '/profile/tokens') {
  return response<{id:string;secret:string}>(await f.request(owner,path,'POST',{
    name:'Доступ к импорту · '+scope,scopes:[scope],
  }),201);
}

test('Import PAT and service account scopes intersect current project rights and site administration', async t => {
  const f = await issueFixture(t);
  const project = `/projects/${f.main.id}/imports`;
  const read = await issueToken(f,f.member,'read');
  const write = await issueToken(f,f.member,'write');
  await rejected(await bearer(f,read.secret,project+'/preview','POST',preview),403,'FORBIDDEN');
  await rejected(await bearer(f,read.secret,project+'/mappings'),403,'FORBIDDEN');
  await rejected(await bearer(f,write.secret,'/imports/preview','POST',preview),403,'FORBIDDEN');

  const report = importPreviewSchema.parse(await response(await bearer(f,write.secret,project+'/preview','POST',
    {...preview,mapping:mapping.mapping}),200));
  assert.equal(report.valid,1);
  const item = importSavedMappingSchema.parse(await response(await bearer(f,write.secret,project+'/mappings','POST',mapping),201));
  const list = importSavedMappingPageSchema.parse(await response(await bearer(f,write.secret,project+'/mappings'),200));
  assert.deepEqual(list.items,[item]);

  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const adminRead = await issueToken(f,f.admin,'read');
  const system = await issueToken(f,f.admin,'system:admin');
  await rejected(await bearer(f,adminRead.secret,'/imports/preview','POST',preview),403,'FORBIDDEN');
  const systemReport = importPreviewSchema.parse(await response(await bearer(f,system.secret,'/imports/preview','POST',preview),200));
  assert.deepEqual(systemReport.columns,['Тема']);
  const siteMapping = importSavedMappingSchema.parse(await response(await bearer(f,system.secret,'/imports/mappings','POST',mapping),201));
  assert.equal(siteMapping.name,mapping.name);

  const bot = await response<{id:string}>(await f.request(f.admin,'/service-accounts','POST',{name:'Робот приёмки'}),201);
  const botToken = await issueToken(f,f.admin,'write',`/service-accounts/${bot.id}/tokens`);
  const hidden = await response(await bearer(f,botToken.secret,project+'/preview','POST',preview),404);
  const missing = await response(await bearer(f,botToken.secret,`/projects/${randomUUID()}/imports/preview`,'POST',preview),404);
  assert.deepEqual(hidden,missing);
  await response(await f.request(f.admin,`/projects/${f.main.id}/members`,'POST',{userId:bot.id,role:'member'}),201);
  const botReport = importPreviewSchema.parse(await response(await bearer(f,botToken.secret,project+'/preview','POST',preview),200));
  assert.equal(botReport.total,1);
  const botMappings = importSavedMappingPageSchema.parse(await response(await bearer(f,botToken.secret,project+'/mappings'),200));
  assert.deepEqual(botMappings.items,[]);
});

test('A revoked token cannot persist import configuration waiting for the permission lock', async t => {
  const f = await issueFixture(t);
  const token = await issueToken(f,f.member,'write');
  const path = `/projects/${f.main.id}/imports/mappings`;
  const blocker = await f.db.pool.connect();
  let waiting: Promise<Response> | undefined;
  try {
    await blocker.query('BEGIN');
    await f.app.get(AccessService).lockPermissionChanges(blocker);
    waiting = bearer(f,token.secret,path,'POST',mapping);
    await until(async () => (await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query='SELECT pg_advisory_xact_lock_shared(740301)'`)).rowCount || undefined,
    'mapping save waits for the permission lock',2500);
    await response(await f.request(f.member,'/profile/tokens/'+token.id,'DELETE'),204);
    await blocker.query('COMMIT');
    await rejected(await waiting,401,'UNAUTHENTICATED');
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    await waiting?.catch(() => undefined);
  }
  const stored = importSavedMappingPageSchema.parse(await response(await f.request(f.member,path),200));
  assert.deepEqual(stored.items,[]);
});

type Media = {required?:boolean;content:{'application/json':{schema:{properties?:Record<string,unknown>; anyOf?:unknown[]}};
  'multipart/form-data'?:{schema:{properties:Record<string,{type:string;format?:string}>;required:string[]}}}};
type Operation = {
  'x-permission':string;
  'x-token-scopes':string[];
  parameters: {in:string;name:string;required:boolean;schema:{format?:string}}[];
  requestBody?: Media;
  responses: Record<number, Media | {description:string}>;
};

test('OpenAPI describes every import route and rejects malformed path IDs before storage access', async t => {
  const f = await issueFixture(t);
  const {paths} = await response<{paths:Record<string,Record<string,Operation>>}>(await f.request(f.member,'/openapi.json'),200);
  for (const [scope, root, permission] of [
    ['write','/projects/{projectId}/imports','import.project'],
    ['system:admin','/imports','import.system'],
  ] as const) {
    for (const [tail,method,status,hasBody] of [
      ['/preview','post',200,true],
      ['/mappings','get',200,false],
      ['/mappings','post',201,true],
      ['/mappings/{mappingId}','put',200,true],
      ['/mappings/{mappingId}','delete',204,false],
      ['/jobs','post',202,true],
      ['/jobs/{jobId}','get',200,false],
      ['/jobs/{jobId}/report','get',200,false],
      ['/jobs/{jobId}/cancel','post',200,false],
      ['/jobs/{jobId}/run','post',202,true],
      ['/jobs/remote','post',202,true],
      ['/connections','post',201,true],
      ['/connections/{connectionId}/sources','get',200,false],
      ['/connections/{connectionId}','delete',204,false],
    ] as const) {
      const route = root+tail;
      const operation = paths[route]?.[method];
      assert.ok(operation,method+' '+route);
      assert.equal(operation['x-permission'],permission);
      assert.deepEqual(operation['x-token-scopes'],[scope]);
      assert.equal(Boolean(operation.requestBody),hasBody);
      if (tail === '/jobs') {
        const content = operation.requestBody?.content['multipart/form-data']?.schema;
        assert.deepEqual(content?.required,['file','config']);
        assert.deepEqual(content?.properties.file,{type:'string',format:'binary'});
      }
      if (tail === '/jobs/{jobId}/run') {
        assert.equal(operation.requestBody?.required,false);
        assert.ok(operation.requestBody?.content['application/json'].schema.properties?.sourceMatches);
      }
      const success = operation.responses[status];
      assert.ok(success);
      if (status !== 204) assert.ok('content' in success && success.content['application/json'].schema.properties);
      for (const {name,required,schema} of operation.parameters.filter(parameter=>parameter.in==='path')) {
        assert.equal(schema.format,'uuid');
        assert.equal(required,true);
        assert.ok(route.includes('{'+name+'}'));
      }
      if (method==='delete' && tail.includes('mappings')) {
        assert.ok(operation.parameters.some(parameter=>parameter.in==='query' && parameter.name==='version' && parameter.required));
        assert.ok(operation.responses[409]);
      }
      if (method==='put') assert.ok(operation.responses[409]);
    }
  }
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const endpoints = [
    ['/projects/not-a-uuid/imports/preview','POST',preview],
    ['/projects/not-a-uuid/imports/mappings','GET',undefined],
    ['/projects/not-a-uuid/imports/mappings','POST',mapping],
    ['/projects/not-a-uuid/imports/mappings/'+randomUUID(),'PUT',{...mapping,version:1}],
    ['/projects/not-a-uuid/imports/mappings/'+randomUUID()+'?version=1','DELETE',undefined],
    [`/projects/${f.main.id}/imports/mappings/not-a-uuid`,'PUT',{...mapping,version:1}],
    [`/projects/${f.main.id}/imports/mappings/not-a-uuid?version=1`,'DELETE',undefined],
    ['/imports/mappings/not-a-uuid','PUT',{...mapping,version:1}],
    ['/imports/mappings/not-a-uuid?version=1','DELETE',undefined],
    [`/projects/${f.main.id}/imports/jobs/not-a-uuid`,'GET',undefined],
    [`/projects/${f.main.id}/imports/jobs/not-a-uuid/report`,'GET',undefined],
    [`/projects/${f.main.id}/imports/jobs/not-a-uuid/run`,'POST',undefined],
    [`/projects/${f.main.id}/imports/jobs/not-a-uuid/cancel`,'POST',undefined],
    ['/imports/jobs/not-a-uuid','GET',undefined],
    ['/imports/jobs/not-a-uuid/report','GET',undefined],
    ['/imports/jobs/not-a-uuid/run','POST',undefined],
    ['/imports/jobs/not-a-uuid/cancel','POST',undefined],
    ['/imports/connections/not-a-uuid','DELETE',undefined],
    ['/imports/connections/not-a-uuid/sources','GET',undefined],
    [`/projects/${f.main.id}/imports/connections/not-a-uuid`,'DELETE',undefined],
    [`/projects/${f.main.id}/imports/connections/not-a-uuid/sources`,'GET',undefined],
  ] as const;
  for (const [path,method,body] of endpoints) await rejected(await f.request(f.admin,path,method,body),400,'INVALID_INPUT');
});

test('Import migrations preserve the real demo workspace and existing issues and initialize empty jobs and mappings', async t => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString:url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-','');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString:url.toString()});
  t.after(async () => {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  });
  for (const key of ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD']) {
    const original = process.env[key];
    process.env[key] = randomUUID();
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }

  await admin.query('CREATE DATABASE ' + name);
  await migrate(pool,'3850');
  await seed(pool);
  await pool.query(`INSERT INTO issues(project_id,number,title,description,type_id,status_id,priority_id,author_id)
    SELECT p.id,1,'Перевыпустить пропуск','Согласовать с руководителем смены',t.id,s.id,r.id,p.lead_id
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default`);
  const snapshot = async () => (await pool.query(`SELECT p.id,p.key,p.name,p.lead_id,u.name AS lead_name,c.last_number,
    i.id AS issue_id,i.title,i.description,i.type_id,i.priority_id,i.status_id,i.author_id,i.updated_at
    FROM projects p JOIN users u ON u.id=p.lead_id JOIN issue_counters c ON c.project_id=p.id
      JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number`)).rows;
  const before = await snapshot();
  assert.deepEqual(before.map(project=>project.key),['MOB','OPS']);
  assert.equal((await pool.query<{relation:string|null}>("SELECT to_regclass('import_saved_mappings') AS relation")).rows[0]?.relation,null);
  await migrate(pool,'3899');
  await seed(pool);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual((await pool.query('SELECT * FROM import_saved_mappings')).rows,[]);
  assert.deepEqual((await pool.query('SELECT * FROM import_jobs')).rows,[]);
  assert.deepEqual((await pool.query('SELECT * FROM import_provider_connections')).rows,[]);

  const {rows:[legacy]} = await pool.query<{scheme_id:string}>(`INSERT INTO permission_rules(scheme_id,action,principals)
    SELECT permission_scheme_id,'import.project',ARRAY[]::text[] FROM projects WHERE key='MOB'
    ON CONFLICT (scheme_id,action) DO UPDATE SET principals=excluded.principals RETURNING scheme_id`);
  await migrate(pool,'4154');
  const client = await pool.connect();
  try {
    const read = () => client.query(`SELECT principals FROM project_permission_rules
      WHERE scheme_id=$1 AND action='import.project'`,[legacy!.scheme_id]);
    assert.deepEqual((await read()).rows,[]);
    assert.deepEqual((await client.query("SELECT principals FROM permission_rules WHERE action='import.project'")).rows,[]);
    await client.query("SET taskcup.import_permissions='on'");
    assert.deepEqual((await read()).rows,[{principals:[]}]);
  } finally {
    client.release(true);
  }
});
