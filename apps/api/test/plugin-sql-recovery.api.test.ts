import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test,type TestContext} from 'node:test';
import pg,{type Pool} from 'pg';
import type {Issue} from '@taskcup/shared';
import {databaseUrl} from './database-templates';
import {deploy,settled} from './fixtures/plugin-app';
import {assertCleanConnections,holdRoles,insert,ownGrants,pgDump,pgRestore,poolRoles,roleScript,schemaGrants,select,
  sqlClient,sqlFixture} from './fixtures/plugin-sql';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

type Answer={status:number;code?:string;rows?:unknown[]};
async function answer(res:Response):Promise<Answer> {
  const body=await res.json() as {rows?:unknown[];error?:{code:string}};
  return {status:res.status,...(body.error?{code:body.error.code}:{}),...(body.rows?{rows:body.rows}:{})};
}
const unavailable={status:409,code:'PLUGIN_SQL_ROLE_UNAVAILABLE'};

async function heldRole(pool:Pool,key:string) {
  const {rows:[row]}=await pool.query<{role:string|null}>(`SELECT s.role_name AS role FROM plugin_sql_namespaces s
    JOIN plugin_installations p ON p.id=s.installation_id WHERE p.key=$1`,[key]);
  return row?.role??null;
}

const clusterUrl=process.env.DATABASE_URL!;

// A new database on the same server, filled by pg_restore before the application starts on it.
async function restoredServer(file:string,flags:string[],prepare?:(pool:Pool)=>Promise<unknown>) {
  let restore={code:-1,output:''};
  const running=process.env.DATABASE_URL;
  process.env.DATABASE_URL=clusterUrl;
  try {
    const server=await createTestServer(undefined,undefined,'0000',async pool=>{
      await pool.query('DROP TABLE taskcup_migrations');
      restore=await pgRestore(pool,file,flags);
      await prepare?.(pool);
    });
    const close=async()=>{
      try {await server.close();}
      finally {process.env.DATABASE_URL=running;}
    };
    return {...server,close,restore,sql:sqlClient(server.base)};
  } catch (error) {
    process.env.DATABASE_URL=running;
    throw error;
  }
}

async function change(f:Awaited<ReturnType<typeof sqlFixture>>,key:string,enabled:boolean) {
  const {id}=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/'+key,'PATCH',{enabled}),202);
  assert.equal((await settled(f,id)).status,'done');
}

// The pool is shared by the whole test cluster: put back a role a scenario dropped, even when it fails half way.
function keepPool(t:TestContext,size:number) {
  const url=databaseUrl(clusterUrl,'postgres');
  t.after(async()=>{
    const admin=new pg.Pool({connectionString:url,max:1});
    try {await roleScript(admin,size);}
    finally {await admin.end();}
  });
}

test('a dump restored without privileges serves app SQL storage again once the server starts',async t=>{
  const f=await sqlFixture(t);
  const token=await f.install('warehouse-north');
  const refs=['Паллет №1','Паллет «Север» '+'с длинным описанием груза '.repeat(20)];
  for (const ref of refs) await response(await f.sql(token,insert(ref)),200);
  const source=(await answer(await f.sql(token,select))).rows;
  const full=await pgDump(t,f.db.pool),bare=await pgDump(t,f.db.pool,['-x']);
  const outcome:Record<string,unknown>={},expected:Record<string,unknown>={};
  for (const [label,file,flags] of [['pg_restore --no-acl',full,['--no-acl']],['pg_dump -x',bare,[]],['with privileges',full,[]]] as const) {
    const server=await restoredServer(file,[...flags]);
    try {
      const role=await heldRole(server.db.pool,'warehouse-north');
      outcome[label]={restore:server.restore.code,read:await answer(await server.sql(token,select)),
        write:(await server.sql(token,insert('После восстановления'))).status,grants:await schemaGrants(server.db.pool,'warehouse-north')};
      expected[label]={restore:0,read:{status:200,rows:source},write:200,grants:ownGrants(role!)};
    } finally {await server.close();}
  }
  assert.deepEqual(outcome,expected);
});

test('a restore onto a server without the app role: a smaller pool hands over a free role, an exhausted one waits for the role step',async t=>{
  const f=await sqlFixture(t);
  const roles=await poolRoles(f.db.pool);
  const [last,others]=[roles.at(-1)!,roles.slice(0,-1)];
  keepPool(t,roles.length);
  const release=await holdRoles(f.db.pool,others);
  const token=await f.install('warehouse-north');
  assert.equal(await heldRole(f.db.pool,'warehouse-north'),last);
  await response(await f.sql(token,insert('Паллет до переезда')),200);
  await release();
  const file=await pgDump(t,f.db.pool);
  const removed=await response<{id:string}>(await f.request(f.admin,'/admin/plugins/warehouse-north','DELETE',{confirm:true}),202);
  assert.equal((await settled(f,removed.id)).status,'done');
  await f.db.pool.query(`DROP ROLE ${last}`);
  const rows=[{ref:'Паллет до переезда',weight:12.5}];

  const smaller=await restoredServer(file,[]);
  try {
    assert.match(smaller.restore.output,new RegExp(`role "${last}" does not exist`));
    assert.deepEqual(await answer(await smaller.sql(token,select)),{status:200,rows});
    const role=await heldRole(smaller.db.pool,'warehouse-north');
    assert.equal(role,others[0]);
    assert.deepEqual(await schemaGrants(smaller.db.pool,'warehouse-north'),ownGrants(role!));
  } finally {await smaller.close();}

  const exhausted=await restoredServer(file,['--no-acl'],pool=>holdRoles(pool,others));
  try {
    const {pool}=exhausted.db;
    assert.deepEqual(await answer(await exhausted.sql(token,select)),unavailable);
    assert.deepEqual(await answer(await exhausted.sql(token,insert('Паллет №2'))),unavailable);
    assert.match(await roleScript(pool,roles.length-1),/: 0 free, 0 assigned, 1 installations waiting for a role$/);
    assert.deepEqual(await answer(await exhausted.sql(token,select)),unavailable);
    assert.match(await roleScript(pool,roles.length),/: 0 free, 1 assigned, 0 installations waiting for a role$/);
    assert.deepEqual(await answer(await exhausted.sql(token,select)),{status:200,rows});
    assert.equal((await exhausted.sql(token,insert('Паллет №2'))).status,200);
    assert.equal(await heldRole(pool,'warehouse-north'),last);
    assert.deepEqual(await schemaGrants(pool,'warehouse-north'),ownGrants(last));
  } finally {await exhausted.close();}
});

test('privileges lost on a running server answer 409 and come back with the role step, re-enabling and an update',async t=>{
  const f=await sqlFixture(t);
  let token=await f.install('warehouse-north');
  await response(await f.sql(token,insert('Паллет №1')),200);
  const role=(await heldRole(f.db.pool,'warehouse-north'))!;
  const {rows:[{name}={name:''}]}=await f.db.pool.query<{name:string}>('SELECT name FROM plugin_sql_namespaces');
  assert.ok(name);
  const size=(await poolRoles(f.db.pool)).length;
  const probe=async()=>[await answer(await f.sql(token,select)),await answer(await f.sql(token,insert(randomUUID())))]
    .map(({status,code})=>({status,...(code?{code}:{})}));
  const repairs:Record<string,()=>Promise<unknown>>={
    'plugin_sql_assign_roles()':()=>f.db.pool.query('SELECT plugin_sql_assign_roles()'),
    'role script':()=>roleScript(f.db.pool,size),
    'disable and enable':async()=>{await change(f,'warehouse-north',false);await change(f,'warehouse-north',true);},
    'update without new migrations':async()=>{
      await deploy(f,f.manifest('warehouse-north',{version:'1.0.1'}),{expectedVersion:'1.0.0'});
      token=f.state.credentials.apiToken!;
    },
  };
  const outcome:Record<string,unknown>={},expected:Record<string,unknown>={};
  for (const [label,repair] of Object.entries(repairs)) {
    await f.db.pool.query(`REVOKE ALL ON ALL TABLES IN SCHEMA ${name} FROM ${role}; REVOKE ALL ON SCHEMA ${name} FROM ${role}`);
    const lost=await probe();
    await repair();
    outcome[label]={lost,repaired:await probe(),grants:await schemaGrants(f.db.pool,'warehouse-north')};
    expected[label]={lost:[unavailable,unavailable],repaired:[{status:200},{status:200}],grants:ownGrants(role)};
  }
  assert.deepEqual(outcome,expected);
  await assertCleanConnections(f);
});

test('after the role step a pool role creates neither temporary tables nor large objects, and the application still can',async t=>{
  const f=await sqlFixture(t);
  await f.install('warehouse-north');
  const role=(await heldRole(f.db.pool,'warehouse-north'))!;
  await roleScript(f.db.pool,(await poolRoles(f.db.pool)).length);
  const {rows:[object]}=await f.db.pool.query<{oid:number}>("SELECT lo_from_bytea(0,convert_to('Накладная №7','UTF8')) AS oid");
  const refused:Record<string,string>={};
  const client=await f.db.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT set_config('role',$1,true)`,[role]);
    for (const [label,text] of Object.entries({
      'temporary table':'CREATE TEMP TABLE smuggled(a integer)',
      'lo_create':'SELECT lo_create(0)',
      'lo_creat':'SELECT lo_creat(-1)',
      'lo_from_bytea':"SELECT lo_from_bytea(0,'\\x00'::bytea)",
      'lo_get of an object of the application':`SELECT lo_get(${object!.oid})`,
      'lo_open of an object of the application':`SELECT lo_open(${object!.oid},262144)`,
    })) {
      await client.query('SAVEPOINT probe');
      refused[label]=await client.query(text).then(()=>'allowed',(error:{code?:string})=>error.code??'error');
      await client.query('ROLLBACK TO SAVEPOINT probe');
    }
    await client.query('ROLLBACK');
  } finally {client.release();}
  assert.deepEqual(refused,Object.fromEntries(Object.keys(refused).map(label=>[label,'42501'])));
  await f.db.transaction(async ({client:app})=>{
    await app.query('CREATE TEMP TABLE app_scratch(a integer) ON COMMIT DROP');
    assert.deepEqual((await app.query<{text:string}>('SELECT convert_from(lo_get($1),\'UTF8\') AS text',[object!.oid])).rows,[{text:'Накладная №7'}]);
  });
});

test('two apps, core traffic, failures and an uninstall in flight share a pool of three connections',async t=>{
  const f=await sqlFixture(t,{DATABASE_POOL_SIZE:'3'});
  const north=await f.install('warehouse-north'),south=await f.install('warehouse-south');
  const issue=await response<Issue>(await f.request(f.admin,f.list,'POST',{title:'Груз'}),201);
  const statuses:Record<string,Set<number>>={};
  const note=(label:string,status:number)=>{(statuses[label]??=new Set()).add(status);};
  const stored:string[]=[];
  const ops:Promise<void>[]=[];
  for (let i=0;i<40;i++) {
    ops.push(f.sql(north,insert('С-'+i)).then(r=>note('north insert',r.status)));
    ops.push(f.sql(north,insert('С-0')).then(r=>note('north duplicate',r.status)));
    ops.push(f.sql(south,insert('Ю-'+i)).then(r=>{
      note('south insert',r.status);
      if (r.status===200) stored.push('Ю-'+i);
    }));
    ops.push(f.sql(south,{operation:'select',table:'delivery',where:{weight:{operator:'gte',value:i%5}},limit:3} as {operation:string})
      .then(r=>note('south select',r.status)));
    ops.push(f.sql(north,{operation:'update',table:'delivery',key:'нет-'+i,row:{weight:2}} as {operation:string}).then(r=>note('north update missing',r.status)));
    ops.push(f.sql(north,{operation:'select',table:'nope'} as {operation:string}).then(r=>note('north unknown table',r.status)));
    ops.push(f.request(f.member,'/issues/'+issue.key).then(r=>note('core issue read',r.status)));
    if (i===20) ops.push(f.request(f.admin,'/admin/plugins/warehouse-north','DELETE',{confirm:true}).then(async r=>{
      note('uninstall',r.status);
      note('uninstall done',(await settled(f,(await r.json() as {id:string}).id)).status==='done'?1:0);
    }));
  }
  await Promise.all(ops);
  const seen=Object.fromEntries(Object.entries(statuses).map(([label,set])=>[label,[...set].sort()]));
  assert.ok(Object.values(seen).flat().every(status=>status<500),JSON.stringify(seen));
  assert.deepEqual([seen['uninstall'],seen['uninstall done'],seen['core issue read']],[[202],[1],[200]]);
  for (const label of ['south insert','south select']) assert.ok(seen[label]!.every(status=>status===200 || status===429),label);
  assert.ok(stored.length>0);
  await assertCleanConnections(f);
  const southRows=await response<{rows:{ref:string}[]}>(await f.sql(south,{operation:'select',table:'delivery',limit:100} as {operation:string}),200);
  assert.deepEqual(southRows.rows.map(row=>row.ref).sort(),stored.sort());
  assert.equal((await f.sql(north,select)).status,401);
  assert.equal(await heldRole(f.db.pool,'warehouse-north'),null);
});
