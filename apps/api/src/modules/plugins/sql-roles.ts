import {Inject, Injectable, Logger, type OnApplicationBootstrap} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {ApiError, Database} from '../../core';

export type SqlNamespace={name:string;role:string|null};
class SqlRoleUnavailable extends ApiError {
  constructor() {
    super(409,'PLUGIN_SQL_ROLE_UNAVAILABLE',
      'No isolated database role is available for app SQL storage. After restoring the database, ask the server '+
      'administrator to rerun make plugin-sql-roles. If the role pool is exhausted, ask them to extend it.');
  }
}
export const sqlRoleUnavailable=()=>new SqlRoleUnavailable();
export const isSqlRoleUnavailable=(error:unknown)=>error instanceof SqlRoleUnavailable;

// The role is null while the installation waits for one, or while its role cannot use the schema (or the table
// asked for): this server no longer lets the application switch to it, or a restore left its privileges out.
export async function sqlNamespace(client:PoolClient,id:string,table?:string) {
  const {rows:[row]}=await client.query<SqlNamespace>(`
    SELECT n.name,CASE WHEN plugin_sql_role_ready(n.name,n.role_name,$2) THEN n.role_name END AS role
    FROM plugin_sql_namespaces n WHERE n.installation_id=$1`,[id,table??null]);
  return row;
}

export async function requireFreeSqlRole(client:PoolClient) {
  const {rowCount}=await client.query('SELECT FROM plugin_sql_free_roles LIMIT 1');
  if (!rowCount) throw sqlRoleUnavailable();
}

// Null when the installation has no SQL namespace yet or no role is left for it.
export async function ensureSqlRole(client:PoolClient,id:string) {
  const {rows:[row]}=await client.query<{role:string|null}>('SELECT plugin_sql_ensure_role($1) AS role',[id]);
  return row?.role??null;
}

export async function claimSqlRole(client:PoolClient,id:string) {
  const role=await ensureSqlRole(client,id);
  if (!role) throw sqlRoleUnavailable();
  return role;
}

export async function grantSqlTables(client:PoolClient,{name,role}:{name:string;role:string}) {
  await client.query('SELECT plugin_sql_grant($1,$2)',[name,role]);
}

// A dump restored without privileges, or onto a server whose pool lacks a role, comes back usable on start.
@Injectable()
export class PluginSqlRoleRepair implements OnApplicationBootstrap {
  constructor(@Inject(Database) private readonly db:Database) {}
  async onApplicationBootstrap() {
    try {
      const {rows:[row]}=await this.db.pool.query<{waiting:number}>('SELECT plugin_sql_assign_roles() AS waiting');
      if (row!.waiting) Logger.warn(row!.waiting+' app SQL storages wait for a database role: run make plugin-sql-roles','Plugins');
    } catch {
      Logger.warn('App SQL storage roles were not checked at startup','Plugins');
    }
  }
}

const privilegeError=(error:unknown)=>!!error && typeof error==='object' && 'code' in error && error.code==='42501';

// Runs one app's statements as its own role. SET LOCAL ends with the transaction even if the reset below cannot run,
// and an unqualified name resolves to nothing but the system catalog. Every statement must bind its values: the
// extended protocol then refuses a second statement that could reset the role.
export async function asSqlRole<T>(client:PoolClient,role:string,work:()=>Promise<T>):Promise<T> {
  const {rows:[previous]}=await client.query<{role:string;path:string}>(`
    WITH previous AS MATERIALIZED (SELECT current_setting('role') AS role,current_setting('search_path') AS path)
    SELECT role,path,set_config('search_path','pg_catalog',true),set_config('role',$1,true) FROM previous`,[role]);
  const reset=async ()=>{
    const {rows:[current]}=await client.query<{role:string}>(`
      WITH current AS MATERIALIZED (SELECT current_setting('role') AS role)
      SELECT role,set_config('role',$1,true),set_config('search_path',$2,true) FROM current`,[previous!.role,previous!.path]);
    return current!.role;
  };
  let result:T;
  try {result=await work();}
  catch (error) {
    // A failed statement has already aborted the transaction; its rollback restores the settings.
    await reset().catch(()=>undefined);
    // Privileges taken from the role since the readiness check: the role step gives them back.
    if (privilegeError(error)) throw sqlRoleUnavailable();
    throw error;
  }
  if (await reset()!==role) throw Error('App SQL left its database role');
  return result;
}
