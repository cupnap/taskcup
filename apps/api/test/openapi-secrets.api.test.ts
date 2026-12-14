import assert from 'node:assert/strict';
import { execFile } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { DiscoveryService, MetadataScanner } from '@nestjs/core';
import { RequestMethod } from '@nestjs/common';
import { tokenAllows, tokenScopeSchema, type TokenScope } from '@taskcup/shared';
import { isReadOnlyRoute, isSessionOnly, routeAccess } from '../src/core/routes';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { issueFixture, response } from './issues-fixture';
import { createApp } from '../src/bootstrap';

test('OpenAPI publishes each registered operation, its access policy, Zod inputs and executable example', async t => {
  const f = await issueFixture(t);
  const spec = await response<any>(await fetch(f.base+'/openapi.json'),200);
  assert.equal(spec.openapi, '3.1.0');
  const operations = Object.values(spec.paths).flatMap(path => Object.values(path as object));
  const scanner = new MetadataScanner();
  const byHandler = new Map(operations.map(op=>[op.operationId,op]));
  let registered = 0;
  for (const {instance,metatype} of f.app.get(DiscoveryService).getControllers()) {
    if (!instance || !metatype) continue;
    for (const name of scanner.getAllMethodNames(Object.getPrototypeOf(instance))) {
      const handler = instance[name];
      const method:RequestMethod|undefined = Reflect.getMetadata(METHOD_METADATA,handler);
      if (method === undefined) continue;
      const variants = (target: Function) => [Reflect.getMetadata(PATH_METADATA,target) ?? ''].flat().length;
      registered += variants(metatype) * variants(handler);
      const policy = routeAccess(handler,metatype);
      assert.ok(policy);
      const operation = byHandler.get(metatype.name+'.'+name);
      assert.ok(operation,metatype.name+'.'+name);
      assert.equal(operation['x-permission'],'public' in policy ? 'public' : policy.action);
      const read = [RequestMethod.GET,RequestMethod.HEAD,RequestMethod.OPTIONS].includes(method) || isReadOnlyRoute(handler);
      const scopes: TokenScope[] = 'public' in policy || isSessionOnly(handler,metatype) ? [] :
        tokenScopeSchema.options.filter(scope=>[false,true].some(serviceAccount=>tokenAllows({
          id:f.member.id,sysadmin:false,sessionId:'',token:{id:f.member.id,scopes:[scope],serviceAccount},
        },policy.action,!read)));
      assert.deepEqual(operation['x-token-scopes'],scopes);
    }
  }
  assert.equal(operations.filter(op=>!op.operationId.endsWith(':v3')).length,registered);
  assert.equal(byHandler.size,operations.length,'operation IDs are unique across path variants and extensions');
  const schemas = spec.paths['/profile/tokens'].post.requestBody.content['application/json'].schema;
  assert.equal(schemas.properties.days.maximum,365);
  const model = (path:string, method:string, status:number) => spec.paths[path][method].responses[status].content['application/json'].schema;
  assert.match(model('/profile/tokens','post',201).properties.secret.pattern,/trk_/);
  assert.ok(!('secret' in model('/profile/tokens','get',200).properties.items.items.properties));
  assert.equal(model('/projects','get',200).properties.items.items.properties.key.type,'string');
  assert.equal(model('/service-accounts','get',200).properties.items.items.properties.serviceAccount.const,true);
  assert.equal(model('/admin/audit','get',200).properties.items.items.properties.id.format,'uuid');
  assert.equal(spec.paths['/issues/{issueKey}'].patch.requestBody.content['application/json'].schema.properties.descriptionVersion.minimum,1);
  for (const [path, method] of [['/projects/{projectId}/issues', 'post'], ['/issues/{issueKey}', 'patch']] as const) {
    const field = spec.paths[path][method].requestBody.content['application/json'].schema.properties.extensions.properties.components;
    assert.equal(field.type, 'array');
    assert.equal(field.items.format, 'uuid');
    assert.equal(field.maxItems, 100);
  }
  assert.deepEqual(spec.paths['/profile/password'].post['x-token-scopes'],[]);
  assert.deepEqual(spec.paths['/admin/security/users/{id}/reset-mfa'].post['x-token-scopes'],[]);
  assert.deepEqual(spec.paths['/admin/security/users/{id}/reset-mfa'].post.parameters.map((p: {name:string}) => p.name),['id']);
  assert.ok(spec.paths['/admin/security/users/{id}/reset-mfa'].post.responses[204]);
  const [path, methods] = Object.entries<any>(spec.paths).find(([,value]) => value.get?.['x-example-request'])!;
  const example = methods.get['x-example-request'];
  const {secret} = await response<{secret:string}>(await f.request(f.member,'/profile/tokens','POST',{
    name:'Чтение открытых проектов',scopes:[example.scope],
  }),201);
  const url = new URL(f.base + path);
  url.search = new URLSearchParams(example.query).toString();
  const projects = await response<{items:{id:string}[]}>(await fetch(url,{headers:{authorization:'Bearer '+secret}}),200);
  assert.deepEqual(projects.items.map(p=>p.id),[f.main.id]);
});

test('startup requires an active AES key and never includes key material in diagnostics', async () => {
  const old = process.env.TASKCUP_SECRET_KEYS;
  delete process.env.TASKCUP_SECRET_KEYS;
  try {
    await assert.rejects(async () => { const app = await createApp(); await app.close(); },/TASKCUP_SECRET_KEYS/);
  } finally { if (old !== undefined) process.env.TASKCUP_SECRET_KEYS = old; }
});

test('secret ciphertext authenticates its owner, rotates without exposing plaintext and survives an interrupted rotation', async t => {
  const f = await issueFixture(t);
  const schema = await f.db.pool.query("SELECT to_regclass('integration_secrets') AS present");
  assert.ok(schema.rows[0].present,'integration credentials require an encrypted store');
  const {loginProofSecret, SecretStore, SecretKeys, rotateSecrets} = await import('../src/modules/secrets');
  const a = randomBytes(32).toString('base64'), b = randomBytes(32).toString('base64');
  const old = new SecretStore(new SecretKeys('a','a:'+a));
  const next = new SecretStore(new SecretKeys('b',process.env.TASKCUP_SECRET_KEYS+',a:'+a+',b:'+b));
  const proofKey=await next.read(f.db.pool,loginProofSecret);
  assert.ok(proofKey);
  const key = {namespace:'git', reference:'warehouse-репозиторий'};
  const sentinel = 'Внутренний ключ '+randomBytes(32).toString('hex');
  await old.put(f.db.pool,key,sentinel);
  const secondary = {namespace:'git',reference:'warehouse-архив'};
  await old.put(f.db.pool,secondary,sentinel);
  await old.remove(f.db.pool,secondary);
  assert.deepEqual(await old.metadata(f.db.pool,secondary),{configured:false});
  assert.equal(await old.read(f.db.pool,secondary),null);
  assert.deepEqual(await old.metadata(f.db.pool,key),{configured:true});
  assert.equal(await next.read(f.db.pool,key),sentinel);
  const snapshot = async () => (await f.db.pool.query("SELECT * FROM integration_secrets WHERE namespace='git'")).rows[0];
  const before = await snapshot();
  assert.ok(!JSON.stringify(before).includes(sentinel));
  assert.ok(!before.ciphertext.includes(Buffer.from(sentinel)));
  const conn = await f.db.pool.connect();
  try {
    await conn.query('BEGIN');
    await next.put(conn,key,'не зафиксировано');
    await conn.query('ROLLBACK');
  } finally { conn.release(); }
  assert.equal(await rotateSecrets(f.db.pool,next),2);
  assert.equal(await rotateSecrets(f.db.pool,next),0);
  const after = await snapshot();
  assert.equal(after.key_id,'b');
  assert.notDeepEqual(after.ciphertext,before.ciphertext);
  const rotated = new SecretStore(new SecretKeys('b','b:'+b));
  assert.equal(await rotated.read(f.db.pool,key),sentinel);
  assert.equal(await rotated.read(f.db.pool,loginProofSecret),proofKey);
  await f.db.pool.query("UPDATE integration_secrets SET reference='other' WHERE namespace='git'");
  await assert.rejects(rotated.read(f.db.pool,{...key,reference:'other'}),/could not be decrypted/i);
  // One complete batch is committed before an unreadable version stops the next batch.
  await f.db.pool.query("DELETE FROM integration_secrets WHERE namespace='git'");
  for (let i=0; i<=100; i++)
    await old.put(f.db.pool,{namespace:'test',reference:String(i).padStart(3,'0')},sentinel);
  await f.db.pool.query("UPDATE integration_secrets SET key_id='unavailable' WHERE reference='100'");
  await assert.rejects(rotateSecrets(f.db.pool,next),/could not be decrypted/i);
  const completed = await f.db.pool.query("SELECT 1 FROM integration_secrets WHERE namespace='test' AND key_id='b'");
  assert.equal(completed.rowCount,100);
  await f.db.pool.query("UPDATE integration_secrets SET key_id='a' WHERE reference='100'");
  assert.equal(await rotateSecrets(f.db.pool,next),1);
  assert.equal(await rotated.read(f.db.pool,{namespace:'test',reference:'100'}),sentinel);
});

test('integration secrets and issued credentials stay out of module responses, logs and audit details', async t => {
  const f = await issueFixture(t);
  const {SecretKeys,SecretStore} = await import('../src/modules/secrets');
  const sentinel = 'private-' + randomBytes(32).toString('hex');
  const sensitive = [sentinel];
  const logs: string[] = [];
  const capture = (...args:unknown[]) => { logs.push(args.map(a=>a instanceof Error ? a.message : JSON.stringify(a)).join(' ')); };
  f.app.useLogger({log:capture,warn:capture,error:capture,debug:capture,verbose:capture});
  await new SecretStore(new SecretKeys()).put(f.db.pool,{namespace:'mail',reference:'inbox'},sentinel);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  async function inspect(path:string, method='GET', body?:unknown, issued = false) {
    const res = await fetch(f.base + path,{
      method,headers:{cookie:f.admin.cookie,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json','user-agent':sentinel},
      body:body===undefined ? undefined : JSON.stringify(body),
    });
    const raw = await res.text();
    const output = raw ? JSON.parse(raw) as {id?:string;secret?:string} : {};
    assert.ok(!sensitive.some(secret=>raw.includes(secret)),'Unexpected secret in module response');
    if (issued) {
      assert.equal(res.status,201);
      assert.ok(output.secret && output.secret.startsWith('trk_'));
      sensitive.push(output.secret);
    }
    return {id:output.id, status:res.status};
  }
  const config = {name:'Тестовое подключение',scopes:['read']};
  const mine = await inspect('/profile/tokens','POST',config,true);
  assert.equal((await inspect('/profile/tokens')).status,200);
  assert.equal((await inspect('/profile/tokens','POST',{...config,unknown:sentinel})).status,400);
  const account = await inspect('/service-accounts','POST',{name:'Тестовый робот'});
  assert.ok(account.id);
  const bot = await inspect('/service-accounts/'+account.id+'/tokens','POST',config,true);
  assert.equal((await inspect('/service-accounts')).status,200);
  assert.equal((await inspect('/admin/tokens')).status,200);
  assert.equal((await inspect('/admin/tokens/'+bot.id,'DELETE')).status,204);
  assert.equal((await inspect('/profile/tokens/'+mine.id,'DELETE')).status,204);
  assert.equal((await inspect('/service-accounts/'+account.id,'PATCH',{active:false})).status,200);
  assert.equal((await inspect('/admin/audit')).status,200);
  assert.equal((await inspect('/openapi.json')).status,200);
  // An integration or driver can attach request data to its exception message.
  // A failed transaction still returns and logs only the server's own diagnostics.
  await f.db.pool.query(`CREATE FUNCTION fail_token_audit() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'rejected token name: %', NEW.name; END $$;
    CREATE TRIGGER reject_token BEFORE INSERT ON api_tokens FOR EACH ROW EXECUTE FUNCTION fail_token_audit()`);
  assert.equal((await inspect('/profile/tokens','POST',{...config,name:sentinel})).status,500);
  assert.equal((await inspect('/profile/tokens/unknown?credential='+sentinel)).status,404);
  assert.ok(logs.some(line=>line.includes('/api/profile/tokens')));
  const {rows} = await f.db.pool.query('SELECT * FROM audit_entries');
  assert.ok(rows.length>0);
  assert.ok(!sensitive.some(secret=>logs.some(line=>line.includes(secret)) || JSON.stringify(rows).includes(secret)));
});

test('rotate-secrets CLI waits for an in-flight first write and preserves concurrent updates', async t => {
  const f = await issueFixture(t);
  const {SecretStore,SecretKeys} = await import('../src/modules/secrets');
  const a = randomBytes(32).toString('base64');
  const b = randomBytes(32).toString('base64');
  const ring = process.env.TASKCUP_SECRET_KEYS+',a:'+a+',b:'+b;
  const original = new SecretStore(new SecretKeys('a',ring));
  const updated = new SecretStore(new SecretKeys('b',ring));
  const first = {namespace:'git',reference:'новый репозиторий'};
  const existing = {namespace:'mail',reference:'почта склада'};
  const newValue = 'Входящий ключ '+randomBytes(24).toString('hex');
  const updatedValue = 'Обновлённый ключ '+randomBytes(24).toString('hex');
  await original.put(f.db.pool,existing,'Старый ключ');
  const writer = await f.db.pool.connect();
  let rotation: Promise<Awaited<ReturnType<typeof execRotation>>> | undefined;
  function execRotation() {
    return promisify(execFile)(process.execPath,['--import','tsx','src/modules/secrets/rotate.ts'],{
      cwd:join(__dirname,'..'),timeout:10000,
      env:{...process.env,PGAPPNAME:'test-secret-rotation',TASKCUP_SECRET_ACTIVE_KEY:'b',TASKCUP_SECRET_KEYS:ring},
    });
  }
  try {
    await writer.query('BEGIN');
    await original.put(writer,first,newValue);
    let completed = false;
    rotation = execRotation().finally(() => { completed = true; });
    void rotation.catch(() => {});
    const deadline = performance.now()+4000;
    let waiting = false;
    while (!completed && !waiting && performance.now()<deadline) {
      const {rowCount} = await f.db.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND application_name='test-secret-rotation' AND wait_event_type='Lock'",
      );
      waiting = !!rowCount;
      if (!waiting) await delay(20);
    }
    await updated.put(writer,existing,updatedValue);
    await writer.query('COMMIT');
    const {stdout} = await rotation;
    assert.match(stdout,/Rotated integration secrets:/);
    const rows = await f.db.pool.query<{key_id:string}>('SELECT key_id FROM integration_secrets');
    assert.deepEqual(rows.rows.map(row=>row.key_id),['b','b','b'],'a committed write cannot be missed by the rotation');
    const rotated = new SecretStore(new SecretKeys('b','b:'+b));
    assert.equal(await rotated.read(f.db.pool,first),newValue);
    assert.equal(await rotated.read(f.db.pool,existing),updatedValue);
    assert.ok(waiting,'the CLI reached its database lock before the writer committed');
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
    await rotation?.catch(() => {});
  }
});
