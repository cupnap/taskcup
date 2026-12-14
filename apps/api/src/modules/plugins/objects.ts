import {Controller,Delete,Get,Header,HttpCode,Inject,Put,Req,Res,UploadedFile,UseInterceptors} from '@nestjs/common';
import {FileInterceptor} from '@nestjs/platform-express';
import {
  idSchema, pageResultSchema, pageSchema, pluginObjectChecksumSchema, pluginObjectETagSchema,
  pluginObjectKeySchema, pluginObjectMetadataSchema, type Actor,
} from '@taskcup/shared';
import type {Response} from 'express';
import type {PoolClient} from 'pg';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {ApiError,Database,notFound,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse,ApiMediaType,ApiParam,ApiQuery,ApiRequestHeaders,ApiResponse,ApiUpload} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {requireLiveMutationToken} from '../../core/token-admission';
import {checkStorageQuota,storageCharge,storageInstallation} from './storage';

const objectLimit=1024*1024;
const fields='key,revision,sha256,size,updated_at AS "updatedAt"';
const stale=()=>new ApiError(409,'PLUGIN_OBJECT_CHANGED','The stored object changed');
const createOnly=z.literal('*').describe('Requires an unused object key');
type Metadata={key:string;revision:string;sha256:string;size:number;updatedAt:Date};
const etag=(revision:string)=>'"'+revision+'"';

function expected(req:ActorRequest,createAllowed:boolean) {
  const match=req.get('if-match');
  const create=req.get('if-none-match');
  if (createAllowed && match===undefined && create==='*') return null;
  if (create!==undefined)
    throw new ApiError(400,'INVALID_INPUT','Provide one matching object revision');
  return parse(idSchema,parse(pluginObjectETagSchema,match).slice(1,-1)).toLowerCase();
}

@Controller('plugins/objects')
export class PluginObjects {
  constructor(@Inject(Database) private readonly db:Database) {}

  private async installation(client:PoolClient,actor:Actor,write=false) {
    const app=await storageInstallation(client,actor,write);
    if (app.manifest.kind!=='remote' || !app.manifest.objectStore) throw notFound();
    if (write) await requireLiveMutationToken(client,actor);
    return app;
  }

  @Get() @Require('plugins.storage.read') @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(pluginObjectMetadataSchema))
  list(@Req() req:ActorRequest,@ApiQuery(pageSchema) input:unknown) {
    const page=parse(pageSchema,input);
    return this.db.transaction(async ({client})=>{
      const app=await this.installation(client,req.actor);
      return queryPage<Metadata>(this.db,{
        sql:`SELECT ${fields} FROM plugin_objects WHERE installation_id=$1`,
        values:[app.id],cursorContext:app.id,tupleCursor:true,
      },page,{keys:[],id:{column:'key'}},client);
    });
  }

  @Get(':objectKey') @UnscopedParams('objectKey') @Require('plugins.storage.read')
  @FixedReadQuota('One stored object')
  @ApiMediaType('application/octet-stream')
  async download(@Req() req:ActorRequest,@ApiParam('objectKey',pluginObjectKeySchema) raw:string,@Res() res:Response) {
    const key=parse(pluginObjectKeySchema,raw);
    const item=await this.db.transaction(async ({client})=>{
      const app=await this.installation(client,req.actor);
      const {rows:[row]}=await client.query<{content:Buffer;revision:string}>(
        'SELECT content,revision FROM plugin_objects WHERE installation_id=$1 AND key=$2',[app.id,key]);
      if (!row) throw notFound();
      return row;
    });
    res.set({
      'Content-Type':'application/octet-stream','Content-Disposition':`attachment; filename="${key}"`,
      'Cache-Control':'no-store','X-Content-Type-Options':'nosniff',ETag:etag(item.revision),
    }).send(item.content);
  }

  @Put(':objectKey') @UnscopedParams('objectKey') @Require('plugins.storage.write') @Header('Cache-Control','no-store')
  @ApiUpload('file') @ApiResponse(pluginObjectMetadataSchema) @ApiAdditionalResponse(409,413)
  @ApiRequestHeaders({'If-Match':pluginObjectETagSchema.optional(),'If-None-Match':createOnly.optional(),
    'X-Taskcup-SHA256':pluginObjectChecksumSchema.optional()})
  @UseInterceptors(FileInterceptor('file',{limits:{fileSize:objectLimit+1,files:1,fields:0,parts:2}}))
  async upload(@Req() req:ActorRequest,@ApiParam('objectKey',pluginObjectKeySchema) raw:string,
    @Res({passthrough:true}) res:Response,@UploadedFile() file?:{buffer:Buffer}) {
    const key=parse(pluginObjectKeySchema,raw);
    const priorRevision=expected(req,true);
    const bytes=file?.buffer;
    if (!bytes) throw new ApiError(400,'INVALID_INPUT','Provide a file');
    if (bytes.length>objectLimit) throw new ApiError(413,'PLUGIN_STORAGE_SIZE','Object exceeds 1 MiB');
    const sha256=createHash('sha256').update(bytes).digest('hex');
    const checksum=parse(pluginObjectChecksumSchema.optional(),req.get('x-taskcup-sha256'));
    if (checksum!==undefined && checksum!==sha256)
      throw new ApiError(400,'PLUGIN_OBJECT_CHECKSUM','The uploaded bytes do not match the SHA-256 checksum');
    const item=await this.db.transaction(async ({client})=>{
      const app=await this.installation(client,req.actor,true);
      const {rows:[prior]}=await client.query<{bytes:number;revision:string}>(
        'SELECT bytes,revision FROM plugin_objects WHERE installation_id=$1 AND key=$2',[app.id,key]);
      if (priorRevision && !prior) throw notFound();
      if ((prior?.revision??null)!==priorRevision) throw stale();
      const used=app.storage_bytes+storageCharge(key,bytes.length)-(prior?.bytes??0);
      await checkStorageQuota(client,app,used);
      const {rows:[row]}=await client.query<Metadata>(`
        INSERT INTO plugin_objects (installation_id,key,content,sha256) VALUES($1,$2,$3,$4)
        ON CONFLICT (installation_id,key) DO UPDATE
        SET content=excluded.content,sha256=excluded.sha256,revision=excluded.revision,updated_at=excluded.updated_at
        RETURNING ${fields}`,[app.id,key,bytes,sha256]);
      await client.query('UPDATE plugin_installations SET storage_bytes=$2 WHERE id=$1',[app.id,used]);
      return row!;
    });
    res.setHeader('ETag',etag(item.revision));
    return item;
  }

  @Delete(':objectKey') @UnscopedParams('objectKey') @Require('plugins.storage.write') @HttpCode(204)
  @ApiRequestHeaders({'If-Match':pluginObjectETagSchema}) @ApiAdditionalResponse(409)
  remove(@Req() req:ActorRequest,@ApiParam('objectKey',pluginObjectKeySchema) raw:string) {
    const key=parse(pluginObjectKeySchema,raw);
    const revision=expected(req,false);
    return this.db.transaction(async ({client})=>{
      const app=await this.installation(client,req.actor,true);
      const {rows:[row]}=await client.query<{bytes:number;revision:string}>(
        'SELECT bytes,revision FROM plugin_objects WHERE installation_id=$1 AND key=$2',[app.id,key]);
      if (!row) throw notFound();
      if (row.revision!==revision) throw stale();
      await client.query('DELETE FROM plugin_objects WHERE installation_id=$1 AND key=$2',[app.id,key]);
      await client.query('UPDATE plugin_installations SET storage_bytes=storage_bytes-$2 WHERE id=$1',[app.id,row.bytes]);
    });
  }
}
