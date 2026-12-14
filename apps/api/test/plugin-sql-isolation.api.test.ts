import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import pg from 'pg';
import {tokenHash} from '../src/core';
import {deploy,pluginFixture,remoteManifest,settled} from './fixtures/plugin-app';
import {assertCleanConnections,delivery,insert,occupyRoles,poolRoles,schema,select,sqlClient,sqlFixture as fixture,store} from './fixtures/plugin-sql';
import {createTestServer} from './harness';
import {rejected,response} from './issues-fixture';

type Statement={text:string;role:string;path:string};
function watchStatements(t:TestContext,marker:string) {
  const seen:Statement[]=[];
  const proto=pg.Client.prototype as unknown as {query:(...args:unknown[])=>unknown};
  const original=proto.query;
  proto.query=function(this:pg.Client,...args:unknown[]) {
    const text=args[0];
    if (typeof text!=='string' || !text.includes(marker) || !/^\s*(SELECT|INSERT|UPDATE|DELETE)/.test(text)) return original.apply(this,args);
    return (async()=>{
      const {rows:[row]}=await (original.call(this,
        "SELECT current_user AS role,current_setting('search_path') AS path") as Promise<pg.QueryResult<{role:string;path:string}>>);
      seen.push({text,...row!});
      return original.apply(this,args);
    })();
  };
  t.after(()=>{proto.query=original;});
  return seen;
}

test('every statement of an app runs as its own pool role and no connection keeps that role',async t=>{
  const f=await fixture(t,{DATABASE_POOL_SIZE:'2'});
  const north=await f.install('warehouse-north'),south=await f.install('warehouse-south');
  const first=await schema(f.db.pool,'warehouse-north'),second=await schema(f.db.pool,'warehouse-south');
  const roles=await poolRoles(f.db.pool);
  assert.ok(first?.role && roles.includes(first.role),'an installation holds a pool role');
  assert.ok(second?.role && roles.includes(second.role));
  assert.notEqual(first.role,second.role);
  const statements=watchStatements(t,first.name);
  await response(await f.sql(north,insert('Паллет №642')),200);
  await response(await f.sql(north,{operation:'update',table:'delivery',key:'Паллет №642',row:{weight:3}} as {operation:string}),200);
  const page=await response<{rows:unknown[]}>(await f.sql(north,select),200);
  assert.deepEqual(page.rows,[{ref:'Паллет №642',weight:3}]);
  await rejected(await f.sql(north,insert('Паллет №642')),409,'PLUGIN_SQL_CONFLICT');
  await assertCleanConnections(f);
  await response(await f.sql(north,{operation:'delete',table:'delivery',key:'Паллет №642'} as {operation:string}),200);
  await response(await f.sql(north,{operation:'delete',table:'delivery',key:'Паллет №642'} as {operation:string}),404);
  assert.equal(statements.length,6);
  for (const {role,path} of statements) assert.deepEqual({role,path},{role:first.role,path:'pg_catalog'});
  await assertCleanConnections(f);
  assert.deepEqual((await response<{rows:unknown[]}>(await f.sql(south,select),200)).rows,[]);
});

test('SQL that reaches past an app is refused by the database and leaves neither rows nor a role on the connection',async t=>{
  const f=await fixture(t,{DATABASE_POOL_SIZE:'2'});
  const north=await f.install('warehouse-north'),south=await f.install('warehouse-south');
  const own=(await schema(f.db.pool,'warehouse-north'))!,foreign=(await schema(f.db.pool,'warehouse-south'))!;
  await response(await f.sql(south,insert('Чужой паллет')),200);
  await f.db.pool.query('CREATE SCHEMA hijack; CREATE TABLE hijack.delivery(ref text,weight double precision)');
  // A trigger runs with the rights of the statement, like SQL that an app managed to smuggle in.
  const smuggle=async (body:string)=>{
    await f.db.pool.query(`CREATE OR REPLACE FUNCTION public.smuggled() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN ${body} RETURN NEW; END $$`);
    await f.db.pool.query(`CREATE TRIGGER smuggled BEFORE INSERT ON ${own.name}.delivery FOR EACH ROW EXECUTE FUNCTION public.smuggled()`);
    const result=await f.sql(north,insert(randomUUID()));
    await f.db.pool.query(`DROP TRIGGER smuggled ON ${own.name}.delivery`);
    return result.status;
  };
  const attempts={
    'reading accounts':'PERFORM 1 FROM public.users;',
    'reading issues':'PERFORM 1 FROM public.issues;',
    'writing a core table':'UPDATE public.projects SET name=name;',
    'reading password hashes':'PERFORM 1 FROM pg_catalog.pg_authid;',
    'writing the system catalog':'DELETE FROM pg_catalog.pg_class WHERE false;',
    'reading the table of another app':`PERFORM 1 FROM ${foreign.name}.delivery;`,
    'writing the table of another app':`DELETE FROM ${foreign.name}.delivery;`,
    'creating a table in its schema':`CREATE TABLE ${own.name}.extra(id integer);`,
    'dropping its table':`DROP TABLE ${own.name}.delivery;`,
    'creating a schema':'CREATE SCHEMA smuggled;',
    'creating a role':'CREATE ROLE smuggled;',
    'RESET ROLE':'RESET ROLE;',
    'RESET ROLE and a read':'RESET ROLE; PERFORM 1 FROM public.users;',
    'SET ROLE of another app':foreign.role ? `SET LOCAL ROLE ${foreign.role};` : 'RESET ROLE;',
    'set_config of the role':"PERFORM set_config('role','none',true);",
    'an unqualified core table':'PERFORM 1 FROM users;',
  };
  for (const [label,body] of Object.entries(attempts)) {
    const status=await smuggle(body);
    assert.ok(status>=400,label+' answered '+status);
    await assertCleanConnections(f);
    assert.deepEqual((await response<{rows:unknown[]}>(await f.sql(north,select),200)).rows,[],label);
  }
  assert.equal(await smuggle('SET LOCAL search_path=hijack;'),200);
  await assertCleanConnections(f);
  assert.equal((await response<{rows:unknown[]}>(await f.sql(north,select),200)).rows.length,1);
  assert.equal((await f.db.pool.query('SELECT FROM hijack.delivery')).rowCount,0);
  assert.equal(await smuggle("RAISE EXCEPTION 'сбой посреди транзакции';"),500);
  await assertCleanConnections(f);
  assert.equal((await response<{rows:unknown[]}>(await f.sql(north,select),200)).rows.length,1);
  assert.deepEqual((await response<{rows:{ref:string}[]}>(await f.sql(south,select),200)).rows.map(row=>row.ref),['Чужой паллет']);
});

test('two installs race for the last role: one wins, the other is refused and compensated, a third is refused at once',async t=>{
  const f=await fixture(t);
  await occupyRoles(f.db.pool,1);
  const submitted=await Promise.all(['warehouse-north','warehouse-south'].map(async key=>
    ({key,...await response<{id:string}>(await f.submit(key),202)})));
  const outcomes=await Promise.all(submitted.map(async ({key,id})=>({key,...await settled(f,id)})));
  assert.deepEqual(outcomes.map(({status})=>status).sort(),['done','failed']);
  const winner=outcomes.find(({status})=>status==='done')!,loser=outcomes.find(({status})=>status==='failed')!;
  assert.equal(loser.errorCode,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  assert.equal(await schema(f.db.pool,loser.key),undefined);
  assert.equal((await f.db.pool.query('SELECT FROM plugin_installations WHERE key=$1',[loser.key])).rowCount,0);
  assert.equal((await f.db.pool.query("SELECT FROM pg_namespace WHERE nspname LIKE 'trk\\_sql\\_%'")).rowCount,1);
  assert.ok(f.state.lifecycle.some(({path,body})=>path==='/lifecycle/uninstalled' && body.key===loser.key));
  const role=(await schema(f.db.pool,winner.key))!.role;
  await rejected(await f.submit('warehouse-west'),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  assert.equal((await f.db.pool.query("SELECT FROM plugin_operations WHERE key='warehouse-west'")).rowCount,0);

  const token=f.state.lifecycle.find(({path,body})=>path==='/lifecycle/installed' && body.key===winner.key)!.body.apiToken as string;
  await response(await f.sql(token,insert('Паллет победителя')),200);
  const removed=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/'+winner.key,'DELETE',{confirm:true}),202);
  assert.equal((await settled(f,removed.id)).status,'done');
  const reused=await f.install('warehouse-west');
  assert.equal((await schema(f.db.pool,'warehouse-west'))!.role,role);
  assert.deepEqual((await response<{rows:unknown[]}>(await f.sql(reused,select),200)).rows,[]);
  await response(await f.sql(token,select),401);
});

test('a removed app returns its role to the pool only when the role holds no privilege any more',async t=>{
  const f=await fixture(t);
  await occupyRoles(f.db.pool,1);
  await f.install('warehouse-north');
  const {name,role}=(await schema(f.db.pool,'warehouse-north'))!;
  assert.ok(role);
  await f.db.pool.query(`GRANT SELECT ON projects TO ${role}`);
  const removed=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/warehouse-north','DELETE',{confirm:true}),202);
  assert.equal((await settled(f,removed.id)).status,'done');
  assert.equal((await f.db.pool.query('SELECT FROM pg_namespace WHERE nspname=$1',[name])).rowCount,0);
  await rejected(await f.submit('warehouse-south'),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  await f.db.pool.query(`REVOKE SELECT ON projects FROM ${role}`);
  await f.db.pool.query(`GRANT pg_read_all_data TO ${role}`);
  try {await rejected(await f.submit('warehouse-south'),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');}
  finally {await f.db.pool.query(`REVOKE pg_read_all_data FROM ${role}`);}
  await f.install('warehouse-south');
  assert.equal((await schema(f.db.pool,'warehouse-south'))!.role,role);
});

test('an update that starts using SQL storage needs a free role and changes nothing without one',async t=>{
  const f=await fixture(t);
  await deploy(f,f.manifest('warehouse-north',{sqlStore:undefined}));
  const release=await occupyRoles(f.db.pool,0);
  const update={manifest:f.manifest('warehouse-north',{version:'1.1.0'}),expectedVersion:'1.0.0'};
  await rejected(await f.submit('warehouse-north',update),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  const {rows:[app]}=await f.db.pool.query<{version:string;enabled:boolean}>(
    "SELECT manifest->>'version' AS version,enabled FROM plugin_installations WHERE key='warehouse-north'");
  assert.deepEqual(app,{version:'1.0.0',enabled:true});
  await release();
  await deploy(f,update.manifest,{expectedVersion:'1.0.0'});
  await response(await f.sql(f.state.credentials.apiToken!,insert('Паллет №1')),200);
});

test('the upgrade gives existing installations a role and refuses SQL and activation to those that get none',async t=>{
  const apps=['warehouse-a','warehouse-b'].map(key=>({key,id:randomUUID(),secret:'trk_'+randomBytes(32).toString('base64url')}));
  let release:Awaited<ReturnType<typeof occupyRoles>>|undefined;
  const server=await createTestServer(undefined,undefined,'4147',async pool=>{
    release=await occupyRoles(pool,1);
    for (const {key,id,secret} of apps) {
      const {rows:[account]}=await pool.query<{id:string}>(
        "INSERT INTO users(name,email,service_account) VALUES('Учёт отгрузок',$1,true) RETURNING id",[key+'@service.invalid']);
      const {rows:[token]}=await pool.query<{id:string}>(`INSERT INTO api_tokens(owner_id,name,scopes,expires_at,token_hash)
        VALUES($1,$2,ARRAY['read'],now()+interval '1 day',$3) RETURNING id`,[account!.id,key,tokenHash(secret)]);
      await pool.query(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id) VALUES($1,$2,$3,true,$4,$5)`,
        [id,key,remoteManifest('https://ledger.example.test',key,store),account!.id,token!.id]);
      const name='trk_sql_'+randomBytes(16).toString('hex');
      await pool.query(`CREATE SCHEMA ${name}; CREATE TABLE ${name}.delivery(ref text PRIMARY KEY,weight double precision);
        INSERT INTO ${name}.delivery VALUES('Паллет до обновления',1)`);
      await pool.query('INSERT INTO plugin_sql_namespaces(installation_id,name) VALUES($1,$2)',[id,name]);
      await pool.query('INSERT INTO plugin_sql_migrations(installation_id,version,steps) VALUES($1,1,$2)',[id,JSON.stringify(delivery.steps)]);
    }
  });
  t.after(()=>server.close());
  const {pool}=server.db;
  const sql=sqlClient(server.base);
  const assigned=[];
  for (const app of apps) assigned.push({...app,...(await schema(pool,app.key))!});
  const held=assigned.find(({role})=>role),waiting=assigned.find(({role})=>!role);
  assert.ok(held && waiting,'one role for two installations');
  assert.deepEqual((await response<{rows:unknown[]}>(await sql(held.secret,select),200)).rows,[{ref:'Паллет до обновления',weight:1}]);
  await response(await sql(held.secret,insert('Паллет №2')),200);
  await rejected(await sql(waiting.secret,select),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  await rejected(await sql(waiting.secret,insert('Паллет №2')),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');

  const session=randomBytes(32).toString('hex');
  const {rows:[admin]}=await pool.query<{id:string}>("INSERT INTO users(name,email,sysadmin) VALUES('Анна','anna@example.test',true) RETURNING id");
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",[admin!.id,tokenHash(session)]);
  const enable=()=>fetch(server.base+'/admin/plugins/'+waiting.key,{method:'PATCH',body:'{"enabled":true}',headers:{
    cookie:'taskcup_session='+session,origin:'http://taskcup.test','x-taskcup-request':'1','content-type':'application/json'}});
  await pool.query('UPDATE plugin_installations SET enabled=false WHERE id=$1',[waiting.id]);
  const {SecretStore}=await import('../src/modules/secrets');
  await server.app.get(SecretStore).put(pool,{namespace:'plugin-signing',reference:waiting.id},'shared test signing secret');
  await rejected(await enable(),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  await release!(pool);
  await response(await enable(),202);
  assert.ok((await schema(pool,waiting.key))!.role);
  assert.deepEqual((await response<{rows:unknown[]}>(await sql(waiting.secret,select),200)).rows,[{ref:'Паллет до обновления',weight:1}]);

  await pool.query('UPDATE plugin_sql_namespaces SET role_name=$2 WHERE installation_id=$1',[waiting.id,'trk_plugin_sql_absent']);
  await rejected(await sql(waiting.secret,select),409,'PLUGIN_SQL_ROLE_UNAVAILABLE');
});

test('an application role without CREATEROLE claims, uses and returns a pool role over its own login',async t=>{
  const f=await pluginFixture(t);
  const login='trk_app_'+randomBytes(8).toString('hex'),password=randomBytes(16).toString('hex');
  const [granted]=await poolRoles(f.db.pool);
  assert.ok(granted);
  const {rows:[database]}=await f.db.pool.query<{name:string}>('SELECT current_database() AS name');
  await f.db.pool.query(`CREATE ROLE ${login} LOGIN PASSWORD '${password}' NOSUPERUSER NOCREATEROLE NOCREATEDB`);
  const url=new URL(process.env.DATABASE_URL!);
  url.username=login; url.password=password;
  const app=new pg.Pool({connectionString:url.toString(),max:1});
  try {
    await f.db.pool.query(`GRANT CREATE ON DATABASE "${database!.name}" TO ${login}`);
    await f.db.pool.query(`GRANT SELECT,INSERT,UPDATE,DELETE ON plugin_sql_namespaces,plugin_sql_migrations TO ${login}`);
    await f.db.pool.query(`GRANT SELECT ON plugin_storage_quotas TO ${login}`);
    await f.db.pool.query(`DO $$ BEGIN IF to_regclass('plugin_sql_free_roles') IS NOT NULL THEN GRANT SELECT ON plugin_sql_free_roles TO ${login}; END IF; END $$`);
    const {rows:[account]}=await f.db.pool.query<{id:string}>(
      "INSERT INTO users(name,email,service_account) VALUES('Учёт отгрузок',$1,true) RETURNING id",[login+'@service.invalid']);
    const manifest=remoteManifest('https://ledger.example.test','warehouse-ledger',store);
    const {rows:[row]}=await f.db.pool.query<{id:string}>(`INSERT INTO plugin_installations(id,key,manifest,enabled,account_id)
      VALUES($1,'warehouse-ledger',$2,true,$3) RETURNING id`,[randomUUID(),manifest,account!.id]);
    const roles=await poolRoles(f.db.pool);
    const {migratePluginSqlStorage,dropPluginSqlStorage}=await import('../src/modules/plugins/sql-store');
    const transaction=async (work:(client:pg.PoolClient)=>Promise<unknown>)=>{
      const client=await app.connect();
      try {
        await client.query('BEGIN');
        await work(client);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {client.release();}
    };
    await assert.rejects(transaction(client=>migratePluginSqlStorage(client,row!.id,manifest as never)),
      (error:{getResponse?:()=>{error:{code:string}}})=>error.getResponse?.().error.code==='PLUGIN_SQL_ROLE_UNAVAILABLE');
    assert.equal((await f.db.pool.query("SELECT FROM pg_namespace WHERE nspname LIKE 'trk\\_sql\\_%'")).rowCount,0);

    await f.db.pool.query(`GRANT ${granted} TO ${login} WITH INHERIT FALSE, SET TRUE`);
    await transaction(client=>migratePluginSqlStorage(client,row!.id,manifest as never));
    const own=(await schema(f.db.pool,'warehouse-ledger'))!;
    assert.equal(own.role,granted);
    await transaction(async client=>{
      await client.query(`SET LOCAL ROLE ${granted}`);
      await client.query(`INSERT INTO ${own.name}.delivery(ref,weight) VALUES($1,$2)`,['Паллет №1',1]);
      await client.query('SAVEPOINT core');
      await assert.rejects(client.query('SELECT FROM plugin_sql_namespaces'),{code:'42501'});
      await client.query('ROLLBACK TO SAVEPOINT core');
      await assert.rejects(client.query(`DROP TABLE ${own.name}.delivery`),{code:'42501'});
      await client.query('ROLLBACK TO SAVEPOINT core');
    });
    await transaction(client=>dropPluginSqlStorage(client,row!.id));
    assert.equal((await f.db.pool.query('SELECT FROM pg_namespace WHERE nspname=$1',[own.name])).rowCount,0);
    await f.db.pool.query('DELETE FROM plugin_installations WHERE id=$1',[row!.id]);
    assert.deepEqual((await app.query('SELECT name FROM plugin_sql_free_roles')).rows,[{name:granted}]);
    assert.deepEqual(await poolRoles(f.db.pool),roles);
  } finally {
    await app.end();
    await f.db.pool.query(`REVOKE ${granted} FROM ${login}`);
    await f.db.pool.query(`REASSIGN OWNED BY ${login} TO CURRENT_USER`);
    await f.db.pool.query(`DROP OWNED BY ${login}`);
    await f.db.pool.query(`DROP ROLE ${login}`);
  }
});
