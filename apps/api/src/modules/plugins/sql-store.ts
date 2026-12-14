import {Controller,Header,HttpCode,Inject,Post,Req} from '@nestjs/common';
import {createHash,randomBytes} from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {describePluginSqlTables,pluginSqlPageSchema,pluginSqlSelectSchema,pluginSqlWriteResultSchema,pluginSqlWriteSchema,
  type PluginManifest,type PluginSqlMigration,type PluginSqlStep,type PluginSqlTable} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError,Database,notFound,parse,ReadOnly,Require,type ActorRequest} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiResponse} from '../../core/api-schema';
import {clusterSigningKey,queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {asSqlRole,claimSqlRole,ensureSqlRole,grantSqlTables,requireFreeSqlRole,sqlNamespace,sqlRoleUnavailable} from './sql-roles';
import {storageInstallation} from './storage';
import {readStorageQuota} from './storage-quota';

const columnTypes={text:'text',number:'double precision',integer:'integer',boolean:'boolean'} as const;
const comparator={eq:'=',ne:'<>',lt:'<',lte:'<=',gt:'>',gte:'>='} as const;
const quote=(name:string)=>'"'+name.replaceAll('"','""')+'"';
const sqlQuota=()=>new ApiError(413,'PLUGIN_SQL_QUOTA','Installation SQL storage quota exceeded');
const sqlSchema=()=>new ApiError(409,'PLUGIN_SQL_SCHEMA_CHANGED','SQL migrations already applied to this installation cannot change');
const invalidValue=()=>new ApiError(400,'PLUGIN_SQL_COLUMN','A column or value does not match the SQL schema');

function declaration(manifest:PluginManifest) {
  return manifest.kind==='remote'?manifest.sqlStore:undefined;
}

async function appliedMigrations(client:PoolClient,id:string) {
  return (await client.query<PluginSqlMigration>(`
    SELECT version,steps FROM plugin_sql_migrations WHERE installation_id=$1 ORDER BY version`,[id])).rows;
}

export async function validatePluginSqlStorage(client:PoolClient,id:string,next:PluginManifest) {
  const applied=await appliedMigrations(client,id);
  const desired=declaration(next)?.migrations;
  // A release can stop using SQL while its namespace remains available for rollback.
  if (!desired) return [];
  if (applied.slice(0,desired.length).some((entry,i)=>!isDeepStrictEqual(entry,desired[i]))) throw sqlSchema();
  if (desired.length<applied.length) {
    const current=describePluginSqlTables(applied)!;
    for (const [name,old] of describePluginSqlTables(desired)!) {
      const table=current.get(name);
      if (table?.primaryKey!==old.primaryKey || [...old.columns].some(([key,type])=>table.columns.get(key)!==type)) throw sqlSchema();
    }
  }
  return desired.slice(applied.length);
}

function migrationSql(namespace:string,step:PluginSqlStep) {
  const table=quote(namespace)+'.'+quote(step.table);
  switch (step.operation) {
    case 'createTable': {
      const columns=Object.entries(step.columns).map(([name,type])=>quote(name)+' '+columnTypes[type]);
      const constraint=quote('trk_pk_'+createHash('sha256').update(step.table).digest('hex').slice(0,40));
      return `CREATE TABLE ${table} (${columns.join(',')}, CONSTRAINT ${constraint} PRIMARY KEY (${quote(step.primaryKey)}))`;
    }
    case 'addColumn': return `ALTER TABLE ${table} ADD COLUMN ${quote(step.column)} ${columnTypes[step.type]}`;
    case 'dropColumn': return `ALTER TABLE ${table} DROP COLUMN ${quote(step.column)}`;
    case 'dropTable': return `DROP TABLE ${table}`;
  }
}

async function sqlBytes(client:PoolClient,namespace:string) {
  const {rows:[usage]}=await client.query<{bytes:number}>(`
    SELECT coalesce(sum(pg_catalog.pg_total_relation_size(c.oid)),0)::double precision AS bytes
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
    WHERE n.nspname=$1 AND c.relkind='r'`,[namespace]);
  return usage!.bytes;
}

// Rejects a release up front when the role its storage needs is not there to claim. An existing storage gets its
// role (and the role its privileges) back here when it can.
export async function checkPluginSqlRole(client:PoolClient,id:string|undefined,next:PluginManifest) {
  if (!declaration(next)) return;
  if (!id || !await ensureSqlRole(client,id)) await requireFreeSqlRole(client);
}

export async function hasPluginSqlRole(client:PoolClient,id:string,manifest:PluginManifest) {
  return !declaration(manifest) || !!(await sqlNamespace(client,id))?.role;
}

export async function ensurePluginSqlRole(client:PoolClient,id:string,manifest:PluginManifest) {
  if (declaration(manifest)) await claimSqlRole(client,id);
}

export async function migratePluginSqlStorage(client:PoolClient,id:string,next:PluginManifest) {
  if (!declaration(next)) return;
  const migrations=await validatePluginSqlStorage(client,id,next);
  let namespace=await sqlNamespace(client,id);
  if (!namespace) {
    // The application owns the schema and its tables and runs the declared migrations. The app's own statements
    // run as a pool role that may only read and write rows there.
    namespace={name:'trk_sql_'+randomBytes(16).toString('hex'),role:null};
    await client.query(`CREATE SCHEMA ${quote(namespace.name)}`);
    await client.query('INSERT INTO plugin_sql_namespaces(installation_id,name) VALUES($1,$2)',[id,namespace.name]);
  }
  const {name}=namespace;
  const role=await claimSqlRole(client,id);
  if (!migrations.length) return;
  const quota=(await readStorageQuota(client,id)).sqlBytes;
  for (const migration of migrations)
    for (const step of migration.steps)
      await client.query(migrationSql(name,step));
  await grantSqlTables(client,{name,role});
  if (await sqlBytes(client,name)>quota) throw sqlQuota();
  for (const {version,steps} of migrations)
    await client.query('INSERT INTO plugin_sql_migrations(installation_id,version,steps) VALUES($1,$2,$3)',
      [id,version,JSON.stringify(steps)]);
}

// Dropping the schema drops every privilege the role held on it. The pool hands a role out again only
// when nothing else in this database still refers to it.
export async function dropPluginSqlStorage(client:PoolClient,id:string) {
  const namespace=await sqlNamespace(client,id);
  if (namespace) await client.query(`DROP SCHEMA IF EXISTS ${quote(namespace.name)} CASCADE`);
}

function validateColumn(table:PluginSqlTable,field:string,value:unknown) {
  const type=table.columns.get(field);
  if (!type) throw invalidValue();
  const key=field===table.primaryKey;
  if (value===null && !key) return;
  if (type==='text' && typeof value==='string' && (!key || Buffer.byteLength(value)<=1024)) return;
  if (type==='number' && typeof value==='number') return;
  if (type==='integer' && typeof value==='number' && Number.isInteger(value) && value>=-2147483648 && value<=2147483647) return;
  if (type==='boolean' && typeof value==='boolean') return;
  throw invalidValue();
}

async function requireTable(client:PoolClient,id:string,manifest:PluginManifest,name:string) {
  const store=declaration(manifest);
  const table=store && describePluginSqlTables(store.migrations)?.get(name);
  if (!table) throw notFound();
  const namespace=await sqlNamespace(client,id,name);
  if (!namespace) throw notFound();
  if (!namespace.role) throw sqlRoleUnavailable();
  return {namespace:namespace.name,role:namespace.role,table,relation:quote(namespace.name)+'.'+quote(name)};
}

@Controller('plugins/sql')
export class PluginSqlStorage {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Post('query') @HttpCode(200) @ReadOnly() @Require('plugins.storage.read') @Header('Cache-Control','no-store')
  @ApiResponse(pluginSqlPageSchema) @ApiAdditionalResponse(404,409)
  select(@Req() req:ActorRequest,@ApiBody(pluginSqlSelectSchema) input:unknown) {
    const {table:name,where,direction,limit,cursor}=parse(pluginSqlSelectSchema,input);
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,false);
      const {table,role,relation}=await requireTable(client,app.id,app.manifest,name);
      const values:unknown[]=[];
      const filters=Object.entries(where??{}).map(([field,{operator,value}])=>{
        validateColumn(table,field,value);
        const column=quote(field);
        if (value===null) return `${column} IS ${operator==='eq'?'':'NOT '}NULL`;
        return `${column}${comparator[operator]}$${values.push(value)}`;
      });
      const sql=`SELECT ${[...table.columns.keys()].map(quote).join(',')} FROM ${relation}
        ${filters.length?'WHERE '+filters.join(' AND '):''}`;
      // The app's role cannot read the cursor key.
      await clusterSigningKey(this.db,client);
      const page=await asSqlRole(client,role,()=>queryPage(this.db,{
        sql,values,cursorContext:JSON.stringify([app.id,app.manifest.version,name,where]),tupleCursor:true,
      },{limit,cursor},{keys:[],id:{column:table.primaryKey,direction}},client));
      return {rows:page.items,nextCursor:page.nextCursor};
    });
  }

  @Post('mutations') @HttpCode(200) @Require('plugins.storage.write') @Header('Cache-Control','no-store')
  @ApiResponse(pluginSqlWriteResultSchema) @ApiAdditionalResponse(404,409,413)
  write(@Req() req:ActorRequest,@ApiBody(pluginSqlWriteSchema) input:unknown) {
    const data=parse(pluginSqlWriteSchema,input);
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,true);
      await requireLiveMutationToken(client,req.actor);
      const {namespace,role,table,relation}=await requireTable(client,app.id,app.manifest,data.table);
      const key=table.primaryKey;
      const fields=[...table.columns.keys()].map(quote).join(',');
      const entries='row' in data ? Object.entries(data.row) : [];
      for (const [field,value] of entries) validateColumn(table,field,value);
      if (data.operation==='insert' && !Object.hasOwn(data.row,key) ||
        data.operation==='update' && Object.hasOwn(data.row,key)) throw invalidValue();
      if ('key' in data) validateColumn(table,key,data.key);

      let statement:string;
      const values:unknown[]=entries.map(([,value])=>value);
      if (data.operation==='insert') {
        statement=`INSERT INTO ${relation}(${entries.map(([field])=>quote(field))}) VALUES(${entries.map((_,i)=>'$'+(i+1))})`;
      } else {
        const match=`${quote(key)}=$${values.push(data.key)}`;
        statement=data.operation==='update'
          ? `UPDATE ${relation} SET ${entries.map(([field],i)=>quote(field)+'=$'+(i+1))} WHERE ${match}`
          : `DELETE FROM ${relation} WHERE ${match}`;
      }
      const quota=(await readStorageQuota(client,app.id)).sqlBytes;
      const growing=data.operation!=='delete';
      if (growing && (!quota || await sqlBytes(client,namespace)>quota)) throw sqlQuota();
      const result=await asSqlRole(client,role,()=>client.query(`${statement} RETURNING ${fields}`,values)).catch((error:unknown)=>{
        if (error && typeof error==='object' && 'code' in error && error.code==='23505')
          throw new ApiError(409,'PLUGIN_SQL_CONFLICT','A SQL row with this key already exists');
        throw error;
      });
      if (growing && await sqlBytes(client,namespace)>quota) throw sqlQuota();
      if (!result.rowCount) throw notFound();
      return {rows:result.rows};
    });
  }
}
