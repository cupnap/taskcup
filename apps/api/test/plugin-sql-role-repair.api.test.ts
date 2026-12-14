import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {escapeIdentifier,type Pool} from 'pg';
import {insert,poolRoles,roleScript,select,serverDatabase,serverShell,sqlFixture} from './fixtures/plugin-sql';
import {response} from './issues-fixture';

test('role repair skips a missing namespace and restores the neighboring app',async t=>{
  const f=await sqlFixture(t);
  const tokens=new Map([
    ['warehouse-north',await f.install('warehouse-north')],
    ['warehouse-south',await f.install('warehouse-south')],
  ]);
  const {pool}=f.db;
  const {rows:[broken,healthy]}=await pool.query<{id:string;key:string;name:string;role:string}>(`
    SELECT n.installation_id AS id,p.key,n.name,n.role_name AS role FROM plugin_sql_namespaces n
    JOIN plugin_installations p ON p.id=n.installation_id ORDER BY n.installation_id`);
  assert.ok(broken && healthy);
  const brokenToken=tokens.get(broken.key)!;
  const healthyToken=tokens.get(healthy.key)!;
  await response(await f.sql(healthyToken,insert('Паллет «Север»')),200);
  await pool.query('DROP SCHEMA '+escapeIdentifier(broken.name)+' CASCADE');
  const revoke=()=>pool.query('REVOKE USAGE ON SCHEMA '+escapeIdentifier(healthy.name)+' FROM '+escapeIdentifier(healthy.role));
  await revoke();
  assert.equal((await f.sql(healthyToken,select)).status,409);

  const {rows}=await pool.query('SELECT plugin_sql_assign_roles() AS waiting');
  assert.deepEqual(rows,[{waiting:1}]);
  assert.deepEqual((await response<{rows:unknown[]}>(await f.sql(healthyToken,select),200)).rows,
    [{ref:'Паллет «Север»',weight:12.5}]);
  const unavailable=await f.sql(brokenToken,select);
  assert.equal(unavailable.status,409);
  assert.equal((await unavailable.json()).error.code,'PLUGIN_SQL_ROLE_UNAVAILABLE');

  await revoke();
  const output=await roleScript(pool,(await poolRoles(pool)).length);
  assert.ok(output.includes(broken.id),output);
  assert.match(output,/1 assigned, 1 installations waiting for a role$/);
  assert.equal((await f.sql(healthyToken,select)).status,200);
  assert.equal((await f.sql(brokenToken,select)).status,409);
});

test('the role script requires the API role and preserves its TEMP without administrative privileges',async t=>{
  const {db:{pool}}=await sqlFixture(t);
  const app='test_sql_api_'+randomUUID().replaceAll('-','');
  await pool.query(`CREATE ROLE ${app} LOGIN NOSUPERUSER NOCREATEROLE`);
  try {
    await checkAppTemp(pool,app);
  } finally {
    await pool.query(`DROP OWNED BY ${app}`);
    await pool.query(`DROP ROLE ${app}`);
  }
});

async function checkAppTemp(pool:Pool,app:string) {
  const db=await serverDatabase(pool);
  await pool.query('GRANT TEMP ON DATABASE '+escapeIdentifier(db.name)+' TO PUBLIC');
  const probeTemp=()=>serverShell(pool,`psql -X -qAt -v ON_ERROR_STOP=1 -h ${db.socket} -p ${db.port} -U ${app} -d ${db.name} -c "`+
    "CREATE TEMP TABLE api_snapshot(value text); INSERT INTO api_snapshot VALUES ('Снимок каталога'); SELECT value FROM api_snapshot\"");
  const command=`PGHOST=${db.socket} PGPORT=${db.port} PGUSER=${db.user} PGDATABASE=${db.name} PLUGIN_SQL_ROLES=8 taskcup-plugin-sql-roles`;
  const before=await probeTemp();
  const missing=await serverShell(pool,'PLUGIN_SQL_APP_ROLE= '+command);
  const afterMissingRole=await probeTemp();
  const snapshot={code:0,output:'Снимок каталога'};
  assert.deepEqual({before,exit:missing.code,afterMissingRole},{before:snapshot,exit:2,afterMissingRole:snapshot});
  assert.match(missing.output,/PLUGIN_SQL_APP_ROLE.*API/);

  const explicit=await serverShell(pool,`PLUGIN_SQL_APP_ROLE=${app} `+command);
  assert.equal(explicit.code,0,explicit.output);
  assert.deepEqual(await probeTemp(),snapshot);
  const [role]=await poolRoles(pool);
  const {rows}=await pool.query("SELECT has_database_privilege($1,current_database(),'TEMP') AS temp",[role]);
  assert.deepEqual(rows,[{temp:false}]);
}

test('SQL role 409 tells the administrator to rerun make plugin-sql-roles after restoring the database',async t=>{
  const f=await sqlFixture(t);
  const token=await f.install('warehouse-north');
  const {pool}=f.db;
  const {rows:[ns]}=await pool.query<{name:string;role:string}>('SELECT name,role_name AS role FROM plugin_sql_namespaces');
  assert.ok(ns);
  await pool.query('REVOKE USAGE ON SCHEMA '+escapeIdentifier(ns.name)+' FROM '+escapeIdentifier(ns.role));
  const res=await f.sql(token,select);
  assert.equal(res.status,409);
  const {error}=await res.json();
  assert.equal(error.code,'PLUGIN_SQL_ROLE_UNAVAILABLE');
  assert.match(error.message,/after restoring the database.*make plugin-sql-roles/i);
});
