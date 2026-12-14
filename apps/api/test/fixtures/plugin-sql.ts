import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import type {TestContext} from 'node:test';
import type {Pool} from 'pg';
import {deploy,pluginFixture,remote,remoteManifest,type Fixture} from './plugin-app';

export const delivery={version:1,steps:[{operation:'createTable',table:'delivery',primaryKey:'ref',columns:{ref:'text',weight:'number'}}]};
export const store={sqlStore:{migrations:[delivery]}};
export const select={operation:'select',table:'delivery'};
export const insert=(ref:string)=>({operation:'insert',table:'delivery',row:{ref,weight:12.5}});

export async function sqlFixture(t:TestContext,env:Record<string,string>={}) {
  const f=await pluginFixture(t,env);
  const {state,base}=await remote(t);
  const manifest=(key:string,extra:Record<string,unknown>={})=>remoteManifest(base,key,{...store,...extra});
  async function install(key:string) {
    await deploy(f,manifest(key));
    return state.credentials.apiToken!;
  }
  const submit=(key:string,extra:Record<string,unknown>={})=>
    f.request(f.admin,'/admin/plugins','POST',{manifest:manifest(key),consent:true,...extra});
  return {...f,state,manifest,install,submit,sql:sqlClient(f.base)};
}

export const sqlClient=(base:string)=>(token:string,input:{operation:string})=>
  fetch(base+'/plugins/sql/'+(input.operation==='select'?'query':'mutations'),
    {method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(input)});

export type Schema={name:string;role:string|null};
export async function schema(pool:Pool,key:string) {
  const {rows:[row]}=await pool.query<Schema>(`
    SELECT n.nspname AS name,(SELECT pg_get_userbyid(a.grantee) FROM aclexplode(n.nspacl) a
      WHERE a.grantee<>n.nspowner AND a.privilege_type='USAGE') AS role
    FROM plugin_installations p JOIN plugin_sql_namespaces s ON s.installation_id=p.id JOIN pg_namespace n ON n.nspname=s.name
    WHERE p.key=$1`,[key]);
  return row;
}

// Every privilege granted inside the schema of an installation, by grantee: the pool role must hold its own and nothing else.
export async function schemaGrants(pool:Pool,key:string) {
  const {rows}=await pool.query<{grantee:string;object:string;privileges:string}>(`
    WITH target AS (SELECT n.oid,n.nspowner FROM plugin_installations p JOIN plugin_sql_namespaces s ON s.installation_id=p.id
      JOIN pg_namespace n ON n.nspname=s.name WHERE p.key=$1),
    grants AS (
      SELECT a.grantee,'schema' AS object,a.privilege_type FROM target,aclexplode((SELECT nspacl FROM pg_namespace WHERE oid=target.oid)) a
      WHERE a.grantee<>target.nspowner
      UNION ALL
      SELECT a.grantee,c.relname::text,a.privilege_type FROM target JOIN pg_class c ON c.relnamespace=target.oid,aclexplode(c.relacl) a
      WHERE a.grantee<>target.nspowner)
    SELECT pg_get_userbyid(grantee) AS grantee,object,string_agg(privilege_type,',' ORDER BY privilege_type) AS privileges
    FROM grants GROUP BY 1,2 ORDER BY 2`,[key]);
  return rows;
}

export const ownGrants=(role:string)=>[
  {grantee:role,object:'delivery',privileges:'DELETE,INSERT,SELECT,UPDATE'},
  {grantee:role,object:'schema',privileges:'USAGE'},
];

export const poolRoles=async (pool:Pool)=>(await pool.query<{name:string}>(
  "SELECT rolname AS name FROM pg_roles WHERE rolname ~ '^trk_plugin_sql_[0-9]{4}$' ORDER BY 1")).rows.map(row=>row.name);

// A role that holds any privilege in this database is not free.
export async function holdRoles(pool:Pool,roles:string[]) {
  if (roles.length) await pool.query('GRANT USAGE ON SCHEMA public TO '+roles.join(','));
  return async (connection=pool)=>{
    if (roles.length) await connection.query('REVOKE USAGE ON SCHEMA public FROM '+roles.join(','));
  };
}

export async function occupyRoles(pool:Pool,free:number) {
  const roles=await poolRoles(pool);
  assert.ok(roles.length>free,'the cluster has a pool of plugin SQL roles');
  return holdRoles(pool,roles.slice(free));
}

export async function assertCleanConnections(f:Fixture) {
  const seen=await Promise.all([1,2].map(async()=>(await f.db.pool.query<{role:string;current:string;path:string}>(
    "SELECT current_setting('role') AS role,current_user=session_user AS current,current_setting('search_path') AS path")).rows[0]));
  for (const state of seen) assert.deepEqual(state,{role:'none',current:true,path:'"$user", public'});
}

// Runs a command on the PostgreSQL server of the test cluster, whose client tools match the server: pg_dump,
// pg_restore and the role script (docker/plugin-sql-roles.sh) as an administrator runs them.
export async function serverShell(pool:Pool,command:string) {
  const client=await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('CREATE TEMP TABLE server_shell(line text) ON COMMIT DROP');
    await client.query(`COPY server_shell FROM PROGRAM ${client.escapeLiteral(command+' 2>&1; echo "exit $?"')} WITH (DELIMITER E'\\x1f')`);
    const {rows}=await client.query<{line:string}>('SELECT line FROM server_shell');
    await client.query('COMMIT');
    const lines=rows.map(row=>row.line);
    return {code:Number(lines.pop()!.slice(5)),output:lines.join('\n')};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {client.release();}
}

export async function serverDatabase(pool:Pool) {
  const {rows:[row]}=await pool.query<{name:string;port:string;socket:string;user:string}>(`SELECT current_database() AS name,
    current_setting('port') AS port,split_part(current_setting('unix_socket_directories'),',',1) AS socket,current_user AS user`);
  return {...row!,connect:`-h ${row!.socket} -p ${row!.port} -U ${row!.user}`};
}

export async function pgDump(t:TestContext,pool:Pool,flags:string[]=[]) {
  const db=await serverDatabase(pool);
  const file='/tmp/taskcup-'+randomUUID()+'.dump';
  t.after(()=>serverShell(pool,'rm -f '+file).catch(()=>undefined));
  const result=await serverShell(pool,`pg_dump ${db.connect} -Fc ${flags.join(' ')} -f ${file} ${db.name}`);
  assert.equal(result.code,0,result.output);
  return file;
}

export async function pgRestore(pool:Pool,file:string,flags:string[]=[]) {
  const db=await serverDatabase(pool);
  return serverShell(pool,`pg_restore ${db.connect} ${flags.join(' ')} -d ${db.name} ${file}`);
}

// The documented step after a restore: make plugin-sql-roles, which runs docker/plugin-sql-roles.sh as the administrator.
export async function roleScript(pool:Pool,size:number) {
  const db=await serverDatabase(pool);
  const result=await serverShell(pool,`PGHOST=${db.socket} PGPORT=${db.port} PGUSER=${db.user} PGDATABASE=${db.name} `+
    `PLUGIN_SQL_APP_ROLE=${db.user} PLUGIN_SQL_ROLES=${size} taskcup-plugin-sql-roles`);
  assert.equal(result.code,0,result.output);
  return result.output;
}
