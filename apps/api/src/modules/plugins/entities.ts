import { Controller, Delete, Get, Header, HttpCode, Inject, Post, Put, Req } from '@nestjs/common';
import {
  pageResultSchema, pluginEntityNameSchema, pluginEntityPutSchema, pluginEntityQuerySchema, pluginEntityRecordSchema,
  pluginEntityRemoveSchema, pluginStorageKeySchema, type PluginEntityDefinition, type PluginManifest,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { ApiError, Database, notFound, parse, ReadOnly, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiBody, ApiParam, ApiResponse } from '../../core/api-schema';
import { queryPage } from '../../core/pagination';
import { requireLiveMutationToken } from '../../core/token-admission';
import { checkStorageQuota, itemLimit, storageInstallation } from './storage';
import { entityIndexBounds, insertEntityIndexes, invalidEntityValue, validEntityValue } from './entity-index';
import { isDeepStrictEqual } from 'node:util';

const stale=()=>new ApiError(409,'PLUGIN_ENTITY_CHANGED','Entity record changed');
type Row={key:string;encoded_value:string;revision:string;bytes:number};
const present=(row:Row)=>({key:row.key,revision:row.revision,value:JSON.parse(row.encoded_value) as unknown});
const columns='key,encoded_value,revision,bytes';

function definition(manifest:PluginManifest,key:string) {
  const item=manifest.entities?.find(entity=>entity.key===key);
  if (!item) throw notFound();
  return item;
}

async function entityMigrations(client:PoolClient,id:string,current:PluginManifest,next:PluginManifest) {
  const declarations=current.entities??[];
  const {rows}=await client.query<{key:string}>(`
    SELECT declaration.key FROM unnest($2::text[]) AS declaration(key)
    WHERE EXISTS (SELECT FROM plugin_entities WHERE installation_id=$1 AND entity=declaration.key)`,
    [id,declarations.map(item=>item.key)]);
  const present=new Set(rows.map(item=>item.key));
  const plans:{schema:PluginEntityDefinition;remove:string[];reindex:boolean}[]=[];
  for (const old of declarations) {
    if (!present.has(old.key)) continue;
    const schema=next.entities?.find(item=>item.key===old.key);
    const incompatible=()=>new ApiError(409,'PLUGIN_ENTITY_SCHEMA_BUSY','Keep stored entities and types, or declare an attribute removal migration');
    if (!schema) throw incompatible();
    const remove=Object.keys(old.attributes).filter(key=>!Object.hasOwn(schema.attributes,key)).sort();
    if (Object.entries(old.attributes).some(([key,type])=>Object.hasOwn(schema.attributes,key) && schema.attributes[key]!==type))
      throw incompatible();
    if (remove.length && (schema.migration?.fromVersion!==current.version ||
      !isDeepStrictEqual([...schema.migration.removeAttributes].sort(),remove))) throw incompatible();
    const reindex=!isDeepStrictEqual(old.indexes,schema.indexes);
    if (reindex || remove.length) plans.push({schema,remove,reindex});
  }
  if (next.kind==='remote' && !next.objectStore) {
    const objects=await client.query('SELECT FROM plugin_objects WHERE installation_id=$1 LIMIT 1',[id]);
    if (objects.rowCount) throw new ApiError(409,'PLUGIN_OBJECT_STORE_BUSY','Keep the declared object store while it contains objects');
  }
  return plans;
}

export async function validateEntityCompatibility(client:PoolClient,id:string,next:PluginManifest) {
  const {rows:[current]}=await client.query<{manifest:PluginManifest}>('SELECT manifest FROM plugin_installations WHERE id=$1',[id]);
  if (current) await entityMigrations(client,id,current.manifest,next);
}

export async function migratePluginEntities(client:PoolClient,id:string,current:PluginManifest,next:PluginManifest) {
  for (const {schema,remove,reindex} of await entityMigrations(client,id,current,next)) {
    let after='';
    let recovered=0;
    for (;;) {
      const {rows}=await client.query<Row>(`SELECT ${columns} FROM plugin_entities
        WHERE installation_id=$1 AND entity=$2 AND key>$3 ORDER BY key LIMIT 250`,[id,schema.key,after]);
      if (!rows.length) break;
      const rewritten:{key:string;encoded:string}[]=[];
      const records:{key:string;value:Record<string,unknown>}[]=[];
      for (const row of rows) {
        const value=JSON.parse(row.encoded_value) as Record<string,unknown>;
        if (remove.some(field=>Object.hasOwn(value,field))) {
          for (const field of remove) delete value[field];
          const encoded=JSON.stringify(value);
          rewritten.push({key:row.key,encoded});
          recovered+=row.bytes-Buffer.byteLength(encoded);
        }
        if (reindex) records.push({key:row.key,value});
      }
      if (rewritten.length) {
        await client.query(`UPDATE plugin_entities e SET encoded_value=changes.encoded,revision=gen_random_uuid()
          FROM unnest($3::text[],$4::text[]) AS changes(key,encoded)
          WHERE e.installation_id=$1 AND e.entity=$2 AND e.key=changes.key`,
        [id,schema.key,rewritten.map(record=>record.key),rewritten.map(record=>record.encoded)]);
      }
      if (reindex) {
        await client.query('DELETE FROM plugin_entity_indexes WHERE installation_id=$1 AND entity=$2 AND key=ANY($3::text[])',
          [id,schema.key,records.map(record=>record.key)]);
        await insertEntityIndexes(client,id,schema,records);
      }
      after=rows.at(-1)!.key;
    }
    if (recovered) await client.query('UPDATE plugin_installations SET storage_bytes=storage_bytes-$2 WHERE id=$1',[id,recovered]);
  }
}

@Controller('plugins/entities')
export class PluginEntities {
  constructor(@Inject(Database) private readonly db:Database) {}

  @Get(':entityName/:recordKey') @UnscopedParams('entityName','recordKey') @Require('plugins.storage.read')
  @Header('Cache-Control','no-store') @ApiResponse(pluginEntityRecordSchema)
  read(@Req() req:ActorRequest,@ApiParam('entityName',pluginEntityNameSchema) rawEntity:string,
    @ApiParam('recordKey',pluginStorageKeySchema) rawKey:string) {
    const entity=parse(pluginEntityNameSchema,rawEntity), key=parse(pluginStorageKeySchema,rawKey);
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,false);
      definition(app.manifest,entity);
      const {rows:[row]}=await client.query<Row>(`SELECT ${columns} FROM plugin_entities WHERE installation_id=$1 AND entity=$2 AND key=$3`,
        [app.id,entity,key]);
      if (!row) throw notFound();
      return present(row);
    });
  }

  @Put(':entityName/:recordKey') @UnscopedParams('entityName','recordKey') @Require('plugins.storage.write')
  @ApiResponse(pluginEntityRecordSchema)
  put(@Req() req:ActorRequest,@ApiParam('entityName',pluginEntityNameSchema) rawEntity:string,
    @ApiParam('recordKey',pluginStorageKeySchema) rawKey:string,@ApiBody(pluginEntityPutSchema) body:unknown) {
    const entity=parse(pluginEntityNameSchema,rawEntity), key=parse(pluginStorageKeySchema,rawKey);
    const {value,revision}=parse(pluginEntityPutSchema,body);
    let encoded:string;
    try {encoded=JSON.stringify(value);}
    catch {throw invalidEntityValue();}
    const size=Buffer.byteLength(encoded);
    if (size>itemLimit) throw new ApiError(413,'PLUGIN_STORAGE_SIZE','Storage value exceeds 64 KiB');
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,true);
      await requireLiveMutationToken(client,req.actor);
      const schema=definition(app.manifest,entity);
      if (Object.entries(value).some(([key,entry])=>!Object.hasOwn(schema.attributes,key) || !validEntityValue(entry,schema.attributes[key]!)))
        throw invalidEntityValue();
      const {rows:[prior]}=await client.query<Row>(`SELECT ${columns} FROM plugin_entities WHERE installation_id=$1 AND entity=$2 AND key=$3`,
        [app.id,entity,key]);
      if (prior?.revision!==revision) throw stale();
      const used=app.storage_bytes+size-(prior?.bytes??0);
      await checkStorageQuota(client,app,used);
      const {rows:[row]}=await client.query<Row>(`INSERT INTO plugin_entities(installation_id,entity,key,encoded_value)
        VALUES($1,$2,$3,$4) ON CONFLICT (installation_id,entity,key) DO UPDATE
        SET encoded_value=excluded.encoded_value,revision=gen_random_uuid() RETURNING ${columns}`,[app.id,entity,key,encoded]);
      await client.query('DELETE FROM plugin_entity_indexes WHERE installation_id=$1 AND entity=$2 AND key=$3',[app.id,entity,key]);
      await insertEntityIndexes(client,app.id,schema,[{key,value}]);
      await client.query('UPDATE plugin_installations SET storage_bytes=$2 WHERE id=$1',[app.id,used]);
      return present(row!);
    });
  }

  @Delete(':entityName/:recordKey') @UnscopedParams('entityName','recordKey') @Require('plugins.storage.write') @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('entityName',pluginEntityNameSchema) rawEntity:string,
    @ApiParam('recordKey',pluginStorageKeySchema) rawKey:string,@ApiBody(pluginEntityRemoveSchema) body:unknown) {
    const entity=parse(pluginEntityNameSchema,rawEntity), key=parse(pluginStorageKeySchema,rawKey);
    const {revision}=parse(pluginEntityRemoveSchema,body);
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,true);
      await requireLiveMutationToken(client,req.actor);
      definition(app.manifest,entity);
      const {rows:[row]}=await client.query<Row>(`SELECT ${columns} FROM plugin_entities WHERE installation_id=$1 AND entity=$2 AND key=$3`,
        [app.id,entity,key]);
      if (!row) throw notFound();
      if (row.revision!==revision) throw stale();
      await client.query('DELETE FROM plugin_entities WHERE installation_id=$1 AND entity=$2 AND key=$3',[app.id,entity,key]);
      await client.query('UPDATE plugin_installations SET storage_bytes=storage_bytes-$2 WHERE id=$1',[app.id,row.bytes]);
    });
  }

  @Post(':entityName/query') @UnscopedParams('entityName') @Require('plugins.storage.read') @ReadOnly() @HttpCode(200)
  @ApiResponse(pageResultSchema(pluginEntityRecordSchema))
  async query(@Req() req:ActorRequest,@ApiParam('entityName',pluginEntityNameSchema) raw:string,@ApiBody(pluginEntityQuerySchema) body:unknown) {
    const entity=parse(pluginEntityNameSchema,raw);
    const {index,matches,where,direction,...page}=parse(pluginEntityQuerySchema,body);
    return this.db.transaction(async ({client})=>{
      const app=await storageInstallation(client,req.actor,false);
      const schema=definition(app.manifest,entity);
      const by=schema.indexes.find(item=>item.key===index);
      if (!by) throw notFound();
      const bounds=entityIndexBounds(by,schema,{matches,where});
      const values:unknown[]=[app.id,entity,index];
      const filters=['installation_id=$1','entity=$2','index_name=$3','sort_values IS NOT NULL'];
      if (bounds.exact) filters.push(`sort_values=$${values.push(bounds.exact)}::bytea[]`);
      if (bounds.lower) filters.push(`sort_values>=$${values.push(bounds.lower)}::bytea[]`);
      if (bounds.upper) filters.push(`sort_values<$${values.push(bounds.upper)}::bytea[]`);
      const found=await queryPage<Row & {sort_values:Buffer[]}>(this.db,{
        sql:`SELECT sort_values,key FROM plugin_entity_indexes WHERE ${filters.join(' AND ')}`,
        expand:`SELECT e.key,e.revision,e.encoded_value,e.bytes FROM plugin_entities e
          WHERE e.installation_id=$1 AND e.entity=$2 AND e.key=q.key`,
        values,cursorContext:JSON.stringify([app.id,entity,index,matches,where,direction,by.fields]),tupleCursor:true,
        constantSortColumns:bounds.exact?['sort_values']:undefined,
      },page,{keys:[{column:'sort_values',direction}],id:{column:'key',direction}},client);
      return {items:found.items.map(present),nextCursor:found.nextCursor};
    });
  }
}
