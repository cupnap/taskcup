import { Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Post, Put, Req, UploadedFile, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { idSchema, siteRestoreRequestSchema, siteRestoreSchema, type Actor, type SiteRestore } from '@taskcup/shared';
import {
  siteBackupEncryptedMagic, siteRestoreUploadChunkBytes, siteRestoreUploadLargestBytes,
  siteRestoreUploadOffsetSchema, siteRestoreUploadSchema, siteRestoreUploadStartSchema,
} from '@taskcup/shared';
import { rm } from 'node:fs/promises';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AccessService, ApiError, Database, Require, SessionOnly, UnscopedParams, parse, type ActorRequest } from '../../core';
import { ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse, ApiUpload } from '../../core/api-schema';
import { resourceNotFound } from '../../core/errors';
import { accountSessionProof } from '../sessions';
import { restoreUploadDirectory, saveRestoreUploadChunk } from './restore-upload-storage';

const empty = z.object({}).strict();
const jobColumns = 'id,backup_id AS "backupId",state,error_code AS "errorCode"';
const uploadColumns = jobColumns+',uploaded_size_bytes::float8 AS size,upload_received_bytes::float8 AS received,upload_expires_at IS NOT NULL AS pending,upload_expires_at>now() AS live';
const encryptedMagic = Buffer.from(siteBackupEncryptedMagic);
export const restoreBusy = () => new ApiError(409,'SITE_RESTORE_BUSY','Wait for the active site restore to finish.');
const maintenanceRequired = () => new ApiError(409,'SITE_RESTORE_MAINTENANCE','Enable maintenance before restoring the site.');
const staleUpload = () => new ApiError(409,'SITE_RESTORE_UPLOAD_STALE','The restore upload changed. Use the current offset to resume.');
const invalidArchive = () => new ApiError(400,'SITE_RESTORE_INVALID_ARCHIVE','Select an encrypted Taskcup backup archive.');
const uploadUnavailable = () => new ApiError(503,'SITE_RESTORE_UPLOAD_UNAVAILABLE','Archive upload storage is unavailable.');
type UploadJob = SiteRestore & {size:number;received:number;pending:boolean;live:boolean|null};

function maxUploadBytes() {
  const configured = Number(process.env.SITE_RESTORE_UPLOAD_MAX_BYTES);
  return Number.isSafeInteger(configured) && configured>0 && configured<=siteRestoreUploadLargestBytes
    ? configured : 22*1024**3;
}

function uploadDirectory(id:string) {
  const root = process.env.SITE_RESTORE_UPLOAD_DIR;
  if (!root) throw uploadUnavailable();
  return restoreUploadDirectory(root,id);
}

@Injectable()
export class SiteRestores {
  constructor(@Inject(Database) private readonly db:Database,@Inject(AccessService) private readonly access:AccessService) {}

  queue(actor:Actor, backupId:string) {
    return this.db.transaction(async ({client})=>{
      await this.requireAuthority(client,actor);
      const maintenance = await this.maintenanceEnabled(client);
      const {rowCount} = await client.query("SELECT 1 FROM site_export_backups WHERE id=$1 AND state='ready'",[backupId]);
      if (!rowCount) throw resourceNotFound();
      if (!maintenance) throw maintenanceRequired();
      const {rows:[job]} = await client.query<SiteRestore>(`INSERT INTO site_export_restore_jobs(backup_id,actor_id,session_id)
        VALUES($1,$2,$3) ON CONFLICT ((true)) WHERE state IN ('queued','running') DO NOTHING RETURNING ${jobColumns}`,
      [backupId,actor.id,actor.sessionId]);
      if (!job) throw restoreBusy();
      return job;
    });
  }

  startUpload(actor:Actor,{id,size}:z.infer<typeof siteRestoreUploadStartSchema>) {
    if (size>maxUploadBytes()) throw new ApiError(413,'SITE_RESTORE_UPLOAD_TOO_LARGE','The archive exceeds the site restore upload limit.');
    if (size<=encryptedMagic.length) throw invalidArchive();
    uploadDirectory(id);
    return this.db.transaction(async ({client})=>{
      await this.requireAuthority(client,actor);
      if (!await this.maintenanceEnabled(client)) throw maintenanceRequired();
      const current = await this.ownedUpload(client,actor,id);
      if (current) {
        if (!current.live || current.size!==size) throw staleUpload();
        return {id:current.id,received:current.received};
      }
      const {rows:[started]} = await client.query<{id:string;received:number}>(`INSERT INTO site_export_restore_jobs
        (id,backup_id,actor_id,session_id,uploaded_size_bytes,upload_expires_at)
        VALUES($1,$1,$2,$3,$4,clock_timestamp()+interval '1 hour')
        ON CONFLICT DO NOTHING RETURNING id,0 AS received`,[id,actor.id,actor.sessionId,size]);
      if (!started) throw restoreBusy();
      return started;
    });
  }

  appendUpload(actor:Actor,id:string,offset:number,bytes:Buffer|undefined) {
    if (!bytes?.length) throw new ApiError(400,'INVALID_INPUT','Attach one archive chunk using the file field.');
    return this.db.transaction(async ({client})=>{
      await this.requireAuthority(client,actor);
      const upload = await this.ownedUpload(client,actor,id);
      if (!upload) throw resourceNotFound();
      const chunkLength = Math.min(siteRestoreUploadChunkBytes,upload.size-offset);
      if (!upload.live || offset>upload.received || offset%siteRestoreUploadChunkBytes!==0 || bytes.length!==chunkLength)
        throw staleUpload();
      if (offset===0 && !bytes.subarray(0,encryptedMagic.length).equals(encryptedMagic)) throw invalidArchive();
      const same = await saveRestoreUploadChunk(uploadDirectory(upload.id),offset,bytes).catch(()=>{throw uploadUnavailable();});
      if (!same) throw staleUpload();
      const received = Math.max(upload.received,offset+bytes.length);
      await client.query(`UPDATE site_export_restore_jobs SET upload_received_bytes=$2,
        upload_expires_at=clock_timestamp()+interval '1 hour' WHERE id=$1`,[id,received]);
      return {id:upload.id,received};
    });
  }

  finishUpload(actor:Actor,id:string) {
    return this.db.transaction(async ({client})=>{
      await this.requireAuthority(client,actor);
      if (!await this.maintenanceEnabled(client)) throw maintenanceRequired();
      const upload = await this.ownedUpload(client,actor,id);
      if (!upload) throw resourceNotFound();
      if (upload.pending && (!upload.live || upload.received!==upload.size)) throw staleUpload();
      if (upload.pending) await client.query(
        'UPDATE site_export_restore_jobs SET session_id=$2,upload_expires_at=NULL WHERE id=$1',[id,actor.sessionId]);
      return {id:upload.id,backupId:upload.backupId,state:upload.state,errorCode:upload.errorCode};
    });
  }

  async cancelUpload(actor:Actor,id:string) {
    const uploadId = await this.db.transaction(async ({client})=>{
      await this.requireAuthority(client,actor);
      const upload = await this.ownedUpload(client,actor,id);
      if (!upload || !upload.pending) throw resourceNotFound();
      await client.query(`UPDATE site_export_restore_jobs SET state='failed',finished_at=clock_timestamp(),
        session_id=NULL,error_code='SITE_RESTORE_INTERRUPTED',upload_expires_at=NULL WHERE id=$1`,[id]);
      return upload.id;
    });
    const root = process.env.SITE_RESTORE_UPLOAD_DIR;
    if (root) await rm(restoreUploadDirectory(root,uploadId),{force:true,recursive:true}).catch(()=>undefined);
  }

  private async ownedUpload(client:PoolClient,actor:Actor,id:string) {
    const {rows:[job]} = await client.query<UploadJob>(`SELECT ${uploadColumns} FROM site_export_restore_jobs
      WHERE id=$1 AND actor_id=$2 AND uploaded_size_bytes IS NOT NULL FOR UPDATE`,[id,actor.id]);
    return job;
  }

  private async requireAuthority(client:PoolClient,actor:Actor) {
    if (actor.token) throw new ApiError(403,'SITE_RESTORE_AUTH','A live administrator session is required.');
    if (!await accountSessionProof(client,actor)) throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
    if (!await this.access.can(actor,'site-export.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    await this.access.requireAdminVerification(actor,{client,activity:false});
  }

  private async maintenanceEnabled(client:PoolClient) {
    const {rows:[maintenance]} = await client.query<{enabled:boolean}>(
      'SELECT enabled FROM site_export_maintenance WHERE singleton FOR UPDATE',
    );
    return maintenance?.enabled ?? false;
  }

  async status(id:string) {
    const {rows:[job]} = await this.db.pool.query<SiteRestore>(
      `SELECT ${jobColumns} FROM site_export_restore_jobs WHERE id=$1`,[id],
    );
    if (!job) throw resourceNotFound();
    return job;
  }
}

@Controller('admin/site-export')
@Require('site-export.manage')
export class SiteRestoreController {
  constructor(@Inject(SiteRestores) private readonly restores:SiteRestores) {}

  @Post('backups/:backupId/restore') @HttpCode(202) @UnscopedParams('backupId')
  @ApiResponse(siteRestoreSchema) @ApiAdditionalResponse(409)
  queue(@Req() req:ActorRequest,@ApiParam('backupId',idSchema) backupId:string,
    @ApiBody(siteRestoreRequestSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    parse(siteRestoreRequestSchema,body);
    return this.restores.queue(req.actor,parse(idSchema,backupId));
  }

  @Post('restores/uploads') @SessionOnly()
  @ApiResponse(siteRestoreUploadSchema) @ApiAdditionalResponse(409,413)
  start(@Req() req:ActorRequest,@ApiBody(siteRestoreUploadStartSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.restores.startUpload(req.actor,parse(siteRestoreUploadStartSchema,body));
  }

  @Put('restores/uploads/:uploadId') @SessionOnly() @UnscopedParams('uploadId')
  @ApiResponse(siteRestoreUploadSchema) @ApiAdditionalResponse(404,409,413) @ApiUpload('file')
  @UseInterceptors(FileInterceptor('file',{limits:{fileSize:siteRestoreUploadChunkBytes+1,files:1,fields:0,parts:2}}))
  append(@Req() req:ActorRequest,@ApiParam('uploadId',idSchema) id:string,
    @ApiQuery(siteRestoreUploadOffsetSchema) query:unknown,@UploadedFile() file?:{buffer:Buffer}) {
    return this.restores.appendUpload(req.actor,parse(idSchema,id),parse(siteRestoreUploadOffsetSchema,query).offset,file?.buffer);
  }

  @Post('restores/uploads/:uploadId/finish') @HttpCode(202) @SessionOnly() @UnscopedParams('uploadId')
  @ApiResponse(siteRestoreSchema) @ApiAdditionalResponse(404,409)
  finish(@Req() req:ActorRequest,@ApiParam('uploadId',idSchema) id:string,
    @ApiBody(siteRestoreRequestSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    parse(siteRestoreRequestSchema,body);
    return this.restores.finishUpload(req.actor,parse(idSchema,id));
  }

  @Delete('restores/uploads/:uploadId') @HttpCode(204) @SessionOnly() @UnscopedParams('uploadId') @ApiAdditionalResponse(404)
  cancel(@Req() req:ActorRequest,@ApiParam('uploadId',idSchema) id:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.restores.cancelUpload(req.actor,parse(idSchema,id));
  }

  @Get('restores/:restoreId') @Header('Cache-Control','no-store') @UnscopedParams('restoreId') @ApiResponse(siteRestoreSchema)
  status(@ApiParam('restoreId',idSchema) restoreId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.restores.status(parse(idSchema,restoreId));
  }
}
