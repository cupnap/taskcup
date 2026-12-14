import assert from 'node:assert/strict';
import {test} from 'node:test';
import {issueFixture,response} from './issues-fixture';

const connection = {
  provider:'crowd',name:'Корпоративный каталог',enabled:false,intervalMinutes:15,maxDeactivationPercent:10,
  config:{url:'https://crowd.example.test',application:'taskcup',nested:true},
  secret:'private-connector-secret',
};

test('directory configuration rejects invalid endpoints, hides credentials and queues one active run per source',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const endpoint = '/directory-sync/sources';
  await response(await f.request(f.member,endpoint,'GET'),403);
  await response(await f.request(f.admin,endpoint,'POST',{...connection,config:{...connection.config,url:'мусор'}}),400);
  const created = await response<{id:string;credentialConfigured:boolean}>(await f.request(f.admin,endpoint,'POST',connection),201);
  assert.equal(created.credentialConfigured,true);
  assert.ok(!JSON.stringify(created).includes(connection.secret));
  const encrypted = await f.db.pool.query<{ciphertext:Buffer}>(`SELECT ciphertext FROM integration_secrets
    WHERE namespace='directory-sync' AND reference=$1`,[created.id]);
  assert.equal(encrypted.rowCount,1);
  assert.notEqual(encrypted.rows[0]!.ciphertext.toString(),connection.secret);

  const source = endpoint+'/'+created.id;
  await response(await f.request(f.admin,source+'/sync','POST'),409);
  const {secret:_secret,...newSettings} = connection;
  await response(await f.request(f.admin,source,'PUT',{...newSettings,config:{...connection.config,url:'https://new.example.test'}}),400);
  const updated = await response<{credentialConfigured:boolean}>(await f.request(f.admin,source,'PUT',{...newSettings,enabled:true}),200);
  assert.equal(updated.credentialConfigured,true);
  const runs = await Promise.all([f.request(f.admin,source+'/sync','POST'),f.request(f.admin,source+'/sync','POST')]);
  for (const run of runs) assert.equal(run.status,202);
  const ids = await Promise.all(runs.map(run=>run.json().then(body=>body.id as string)));
  assert.equal(ids[0],ids[1]);
  const history = await response<{items:{id:string}[]}>(await f.request(f.admin,source+'/runs'),200);
  assert.equal(history.items[0]?.id,ids[0]);
  const listed = await response<{items:unknown[]}>(await f.request(f.admin,endpoint),200);
  assert.equal(listed.items.length,1);
  assert.ok(!JSON.stringify(listed).includes(connection.secret));
  const audit = await f.db.pool.query<{object_id:string}>(`SELECT object_id FROM audit_entries
    WHERE action='directory-sync.manage' AND method='POST'`);
  assert.ok(audit.rows.some(row=>row.object_id===created.id));
});

test('pull runs retry, block destructive snapshots and discard an in-flight result after the source is disabled',async t=>{
  const {createApp} = await import('../src/bootstrap');
  const {DirectoryTransport} = await import('../src/modules/directory-sync/worker');
  const {setTimeout:wait} = await import('node:timers/promises');
  type Snapshot = Awaited<ReturnType<InstanceType<typeof DirectoryTransport>['read']>>;
  const anna = {externalId:'usr-104368330651873874633',email:'anna@example.test',name:'Анна Дмитриева',active:true};
  const boris = {externalId:'usr-104368330651873874635',email:'boris@example.test',name:'Борис Зиновьев',active:true};
  let effect:()=>Snapshot|Promise<Snapshot> = ()=>{throw Error('Provider is unavailable');};
  const f = await issueFixture(t,async()=>{
    const app = await createApp();
    app.get(DirectoryTransport).read = async()=>effect();
    return app;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const {id} = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',
    {...connection,enabled:true}),201);
  const source = '/directory-sync/sources/'+id;
  const enqueue = ()=>f.request(f.admin,source+'/sync','POST').then(result=>response<{id:string}>(result,202));
  async function until(runId:string,expected:string,reason?:string) {
    let last:unknown;
    for (let attempt=0;attempt<100;attempt++) {
      const {rows:[row]} = await f.db.pool.query<{status:string;reason:string|null;deactivated:number}>(`
        SELECT status,reason,deactivated,ready_at,lease_until,attempt FROM directory_sync_runs WHERE id=$1`,[runId]);
      last = row;
      if (row?.status===expected && (!reason || row.reason===reason)) return row;
      await wait(50);
    }
    assert.fail('Run '+runId+' should become '+expected+(reason?' ('+reason+')':'')+'; last state '+JSON.stringify(last));
  }

  const retry = await enqueue();
  await until(retry.id,'queued','provider-unavailable');
  assert.equal((await f.db.pool.query('SELECT FROM directory_sync_users WHERE source_id=$1',[id])).rowCount,0);
  effect = ()=>({users:[anna,boris],groups:[{externalId:'grp-18421',name:'Платформа',members:[{externalId:anna.externalId,type:'User'}]}]});
  await f.db.pool.query(`UPDATE directory_sync_runs SET ready_at=statement_timestamp(),status='running',
    lease_until=statement_timestamp()-interval '1 second',lease=gen_random_uuid() WHERE id=$1`,[retry.id]);
  await until(retry.id,'succeeded');
  const users = await response<{items:{name:string}[]}>(await f.request(f.admin,source+'/resources/users'),200);
  assert.equal(users.items.length,2);

  effect = ()=>({users:[{...anna,name:'Анна — НОВОЕ ИМЯ'}],groups:[]});
  const risk = await enqueue();
  const blocked = await until(risk.id,'blocked','deactivation-threshold');
  assert.equal(blocked.deactivated,1);
  const prior = await f.db.pool.query<{name:string;active:boolean}>('SELECT name,active FROM users WHERE email=ANY($1::text[]) ORDER BY email',
    [[anna.email,boris.email]]);
  assert.deepEqual(prior.rows,[{name:anna.name,active:true},{name:boris.name,active:true}]);

  let start!:()=>void;
  let complete!:(snapshot:Snapshot)=>void;
  const started = new Promise<void>(resolve=>{ start=resolve; });
  const release = new Promise<Snapshot>(resolve=>{ complete=resolve; });
  effect = ()=>{start();return release;};
  try {
    const running = await enqueue();
    await Promise.race([started,wait(5000,undefined,{ref:false}).then(()=>assert.fail('Provider was not called'))]);
    const {secret:_secret,...settings} = connection;
    await response(await f.request(f.admin,source,'PUT',{...settings,enabled:false}),200);
    complete({users:[anna,boris,{externalId:'late-user',email:'late@example.test',name:'Юлия Попова',active:true}],groups:[]});
    await until(running.id,'cancelled','configuration-changed');
    await wait(600);
    assert.equal((await f.db.pool.query("SELECT FROM users WHERE email='late@example.test'")).rowCount,0);
  } finally {
    complete({users:[],groups:[]});
  }
});

test('LDAP write mode encrypts the queued password, fences configuration changes and erases the secret on completion',async t=>{
  const {createApp} = await import('../src/bootstrap');
  const {DirectoryTransport} = await import('../src/modules/directory-sync/worker');
  const {setTimeout:wait} = await import('node:timers/promises');
  let start!:(password:string)=>void;
  let complete!:()=>void;
  const started = new Promise<string>(resolve=>{ start=resolve; });
  const release = new Promise<void>(resolve=>{ complete=resolve; });
  const f = await issueFixture(t,async()=>{
    const app = await createApp();
    const transport = app.get(DirectoryTransport);
    transport.reset = async(_db,_source,_secret,_id,password)=>{
      start(password);
      await release;
    };
    transport.read = async()=>({users:[],groups:[]});
    return app;
  });
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const ldap = {name:'Каталог паролей',provider:'ldap',enabled:true,config:{
    url:'ldaps://directory-fixture:9636',baseDn:'dc=example,dc=test',bindDn:'cn=taskcup,dc=example,dc=test',mode:'read-only',
  }};
  const {id} = await response<{id:string}>(await f.request(f.admin,'/directory-sync/sources','POST',{
    ...ldap,secret:'local-fixture-bind-password',
  }),201);
  await f.db.pool.query(`INSERT INTO directory_sync_users(source_id,user_id,external_id) VALUES($1,$2,'id-provided-by-ldap')`,
    [id,f.outsider.id]);
  const source = '/directory-sync/sources/'+id;
  const password = 'Длинная фраза для теста-8447!';
  const command = {operation:'password-reset',id:f.outsider.id,password};
  await response(await f.request(f.admin,source+'/ldap-write','POST',command),409);
  await response(await f.request(f.admin,source,'PUT',{...ldap,config:{...ldap.config,mode:'read-write'}}),200);
  await response(await f.request(f.admin,source+'/ldap-write','POST',{...command,password:'короткий'}),400);
  try {
    const queued = await response<{id:string;kind:string}>(await f.request(f.admin,source+'/ldap-write','POST',command),202);
    assert.equal(queued.kind,'ldap-write');
    assert.ok(!JSON.stringify(queued).includes(password));
    const storage = await f.db.pool.query<{ldap_change:{operation:string};ciphertext:Buffer}>(`
      SELECT r.ldap_change,k.ciphertext FROM directory_sync_runs r JOIN integration_secrets k
        ON k.reference=r.id::text AND k.namespace='directory-sync-password' WHERE r.id=$1`,[queued.id]);
    assert.equal(storage.rowCount,1);
    assert.ok(!JSON.stringify(storage.rows[0]!.ldap_change).includes(password));
    assert.notEqual(storage.rows[0]!.ciphertext.toString(),password);
    assert.equal(await Promise.race([started,wait(5000,undefined,{ref:false}).then(()=>assert.fail('LDAP write was not claimed'))]),password);
    await response(await f.request(f.admin,source,'PUT',{...ldap,enabled:false}),409);
    complete();
    for (let attempt=0;attempt<100;attempt++) {
      const {rows:[run]} = await f.db.pool.query<{status:string;ldap_change:unknown}>(`SELECT status,ldap_change FROM directory_sync_runs
        WHERE id=$1`,[queued.id]);
      if (run?.status==='succeeded') {
        assert.equal(run.ldap_change,null);
        assert.equal((await f.db.pool.query('SELECT FROM integration_secrets WHERE reference=$1',[queued.id])).rowCount,0);
        return;
      }
      await wait(50);
    }
    assert.fail('LDAP operation did not complete');
  } finally {
    complete();
  }
});

test('LDAP local-groups mode admits a directory user to a local group, while read-only mode keeps membership under LDAP',async t=>{
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1',[f.admin.id]);
  const base = '/directory-sync/sources';
  const options = {name:'Штатный каталог',provider:'ldap',enabled:false,config:{
    url:'ldaps://directory-fixture:9636',baseDn:'dc=example,dc=test',bindDn:'cn=taskcup,dc=example,dc=test',mode:'read-only',
  }};
  const {id} = await response<{id:string}>(await f.request(f.admin,base,'POST',options),201);
  await f.db.pool.query("INSERT INTO directory_sync_users(source_id,user_id,external_id) VALUES($1,$2,'employee-428')",[id,f.outsider.id]);
  const {id:group} = await response<{id:string}>(await f.request(f.admin,'/permissions/directory/groups','POST',{
    name:'Локальная команда проекта',
  }),201);
  const member = '/permissions/directory/groups/'+group+'/members/'+f.outsider.id;
  await response(await f.request(f.admin,member,'PUT'),409);
  await response(await f.request(f.admin,base+'/'+id,'PUT',{...options,config:{...options.config,mode:'local-groups'}}),200);
  await response(await f.request(f.admin,member,'PUT'),204);
  await response(await f.request(f.admin,member,'DELETE'),204);
});
