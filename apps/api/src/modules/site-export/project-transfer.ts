import { randomUUID } from 'node:crypto';
import {
  Controller, Get, Header, HttpCode, Inject, Injectable, Module, Post, Put, Req,
} from '@nestjs/common';
import {
  errorSchema, idSchema, siteProjectArchiveQuerySchema, siteProjectArchiveSchema,
  siteProjectConfigurationStatusSchema, siteProjectImportControlSchema, siteProjectImportInputSchema,
  siteProjectImportJobSchema, siteProjectImportPreviewSchema,
  siteProjectStreamEndSchema, siteProjectStreamImportSchema, siteProjectUploadBatchSchema,
  siteProjectUploadInputSchema, siteProjectUploadSchema,
  type Actor, type SiteProjectArchive, type SiteProjectImportInput,
  type SiteProjectImportJob, type SiteProjectStreamHeader, type SiteProjectUserMapping,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { AccessService, ApiError, Database, parse, ReadOnly, Require, UnscopedParams, wakeWorkOnCommit, type ActorRequest } from '../../core';
import { ManualReadQuota } from '../../core/api-admission';
import {siteProjectArchiveBytes} from '@taskcup/shared';
import { ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiAuthenticatedDocumentBody, ApiParam, ApiQuery, ApiResponse, ApiResponseMedia } from '../../core/api-schema';
import { resourceNotFound } from '../../core/errors';
import { lockIssueConfiguration, lockProjectIssueConfiguration } from '../../core/issue-configuration';
import { withScopedPermissionSnapshot } from '../../core/permission-snapshot';
import { currentQueuedActor, queueCredential } from '../../core/queued-actor';
import { Retention } from '../../core/retention';
import { positiveSetting, requireLiveMutationToken } from '../../core/token-admission';
import { closedFieldNames, closedFields } from '../customfields';
import { featureModule as IssuesModule } from '../issues';
import { featureModule as WorkflowModule } from '../workflow';
import {
  planProjectTransfer, projectTransferConflict, projectTransferContext, projectTransferHash, requireProjectImportCoverage,
} from './project-workflow';
import { projectImportColumns, ProjectTransferWorker, type ImportMove } from './project-worker';
import { closedValueConflicts } from './closed-fields';
import { archiveFieldContextConflicts } from './project-stream-fields';
import { checkProjectArchiveMappings, mayManageArchivePeople, projectArchivePeople } from './project-stream-people';
import { archiveOmissions } from './project-stream-preview';
import { maxProjectArchiveIssues, ProjectArchive, unsupportedProjectArchive } from './project-archive';
import { checkedProjectStreamRecordSchema, validProjectArchiveText } from './project-stream-records';

const empty = z.object({}).strict();
const legacyArchivePreparation = siteProjectArchiveQuerySchema.pick({mode:true});
const projectMatch = 'project_id=$1 AND actor_id=$2';
const oversized = () => new ApiError(413,'SITE_PROJECT_ARCHIVE_TOO_LARGE','Project archive exceeds the maximum allowed size');
const uploadConflict = () => new ApiError(409,'SITE_PROJECT_IMPORT_STALE','The upload changed. Retry with the current offset.');

type Upload = {id:string;record_count:number;payload_bytes:string;revision:string;header:SiteProjectStreamHeader;job_id:string|null};
const checkedUploadBatch = siteProjectUploadBatchSchema.extend({records:z.array(checkedProjectStreamRecordSchema).min(1).max(200)});

function archiveInput(input:unknown) {
  if (!validProjectArchiveText(input)) throw new ApiError(400,'INVALID_INPUT','Invalid archive text or nesting');
  return input;
}

@Injectable()
class ProjectTransfer {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  startUpload(actor:Actor, projectId:string, input:z.infer<typeof siteProjectUploadInputSchema>) {
    return this.db.transaction(async ({client})=>{
      await this.requireAccess(client,actor,projectId,input.header.mode,'write');
      if ((await projectTransferContext(client,projectId)).revision!==input.revision) throw uploadConflict();
      await client.query('SELECT id FROM projects WHERE id=$1 FOR NO KEY UPDATE',[projectId]);
      const {rows:[quota]} = await client.query<{remaining:boolean}>(`
        SELECT count(*)<4 AS remaining FROM site_export_project_uploads
        WHERE project_id=$1 AND actor_id=$2 AND job_id IS NULL AND updated_at>now()-interval '1 day'`,[projectId,actor.id]);
      if (!quota?.remaining) throw new ApiError(409,'SITE_PROJECT_IMPORT_CONFLICT','Finish an existing upload before starting another');
      const {rows:[upload]} = await client.query<{id:string;records:number}>(`
        INSERT INTO site_export_project_uploads(project_id,actor_id,revision,header) VALUES($1,$2,$3,$4)
        RETURNING id,record_count AS records`,[projectId,actor.id,input.revision,input.header]);
      return upload!;
    });
  }

  appendUpload(actor:Actor, projectId:string, id:string, input:z.infer<typeof checkedUploadBatch>) {
    return this.db.transaction(async ({client})=>{
      const upload = await this.getUpload(client,actor,projectId,id,'write');
      const {offset,records} = input;
      const end = offset+records.length;
      if (end>positiveSetting('SITE_PROJECT_IMPORT_MAX_RECORDS',2000000)) throw oversized();
      if (offset>upload.record_count || (upload.job_id && end>upload.record_count)) throw uploadConflict();
      if (upload.header.mode==='configuration' && records.some(({kind})=>!configurationKinds.has(kind))) throw unsupportedProjectArchive();
      const payload = JSON.stringify(records);
      if (offset<upload.record_count) {
        const {rows:[same]} = await client.query<{matched:boolean}>(`
          SELECT count(*)=$4 AS matched FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS incoming(record,ord)
          JOIN site_export_project_upload_records r ON r.upload_id=$1 AND r.position=$2+ord-1 AND r.record=incoming.record`,
        [id,offset,payload,records.length]);
        if (!same?.matched) throw uploadConflict();
        return {id,records:upload.record_count};
      }
      const bytes = Buffer.byteLength(payload);
      if (Number(upload.payload_bytes)+bytes>positiveSetting('SITE_PROJECT_IMPORT_MAX_MIB',20480)*1024*1024) throw oversized();
      await client.query(`
        INSERT INTO site_export_project_upload_records(upload_id,position,record)
        SELECT $1,$2+ord-1,record FROM jsonb_array_elements($3::jsonb) WITH ORDINALITY AS incoming(record,ord)`,[id,offset,payload]);
      await client.query(`
        UPDATE site_export_project_uploads SET record_count=$2,payload_bytes=payload_bytes+$3,updated_at=clock_timestamp()
        WHERE id=$1`,[id,end,bytes]);
      return {id,records:end};
    });
  }

  async finishUpload(actor:Actor,projectId:string,id:string,expected:number,enqueue:boolean,people?:SiteProjectUserMapping[]) {
    return this.db.transaction(async tx=>{
      const {client} = tx;
      if (enqueue) {
        await lockProjectIssueConfiguration(client,projectId,'write');
      }
      const upload = await this.getUpload(client,actor,projectId,id,enqueue ? 'write' : 'read',!enqueue);
      if (upload.record_count!==expected) throw uploadConflict();
      if (enqueue && upload.job_id) {
        const {rows:[existing]} = await client.query<SiteProjectImportJob>(`
          SELECT ${projectImportColumns} FROM site_export_project_imports WHERE id=$1
            AND (state<>'failed' OR installed_revision IS NOT NULL)`,[upload.job_id]);
        if (existing) return existing;
      }
      if (enqueue) await requireProjectImportCoverage(client,this.access,actor,projectId);
      const archive = parse(siteProjectArchiveSchema,{...upload.header,version:1,issues:[]});
      const {preview,workflow,mappings,closedFields} = await planProjectTransfer(client,this.access,projectId,upload.revision,archive);
      if (closedFields.length) await this.access.requireProject(actor,'customfields.manage',projectId,client,undefined,enqueue ? 'write' : 'read');
      preview.conflicts.push(...await archiveFieldContextConflicts(client,projectId,id,
        mappings.filter(({kind})=>kind==='typeId').map(({from})=>from)),...await closedValueConflicts(client,projectId,id));
      const {rows:counts} = await client.query<{kind:string;count:number}>(`
        SELECT record->>'kind' AS kind,count(*)::int AS count FROM site_export_project_upload_records
        WHERE upload_id=$1 GROUP BY record->>'kind'`,[id]);
      const issueCount = counts.find(({kind})=>kind==='issue')?.count ?? 0;
      if (!enqueue) return withScopedPermissionSnapshot(client,async ()=>{
        const mayManagePeople = await mayManageArchivePeople(client,this.access,actor);
        const sourcePeople = await projectArchivePeople(client,id,actor.id,mayManagePeople);
        return {...preview,issueCount,
          people:sourcePeople.map(({id:sourceId,name,suggested:suggestedUserId})=>({sourceId,name,suggestedUserId})),
          omissions:await archiveOmissions(client,this.access,actor,projectId,id,upload.header)};
      });
      if (preview.conflicts.length) throw projectTransferConflict();
      const requiresUserManagement = await withScopedPermissionSnapshot(client,async ()=>{
        const mayManagePeople = await mayManageArchivePeople(client,this.access,actor);
        const sourcePeople = mayManagePeople || people?.length
          ? await projectArchivePeople(client,id,actor.id,mayManagePeople) : [];
        return checkProjectArchiveMappings(client,sourcePeople,people ?? [],actor.id,mayManagePeople);
      });
      await client.query('INSERT INTO site_export_project_lanes(project_id) VALUES($1) ON CONFLICT DO NOTHING',[projectId]);
      const jobId = randomUUID();
      const event = {type:'site-export.project.imported',payload:{projectId,jobId,mode:archive.mode}} as const;
      const byLevel = new Map<number,string[]>();
      for (const type of archive.types) byLevel.set(type.level,[...(byLevel.get(type.level) ?? []),type.id]);
      const moves:ImportMove[] = [{projectId,stage:'initialize',uploadId:id,mappings,closedFields,people,requiresUserManagement}];
      if (issueCount) for (const [,typeIds] of [...byLevel].sort(([a],[b])=>b-a)) {
        moves.push({projectId,stage:'records',uploadId:id,kind:'issue',typeIds});
      }
      const total = counts.filter(({kind})=>!configurationKinds.has(kind) && kind!=='attachmentChunk')
        .reduce((sum,{count})=>sum+count,0);
      if (counts.some(({kind})=>!configurationKinds.has(kind) && !['issue','attachment','attachmentChunk'].includes(kind)))
        moves.push({projectId,stage:'records',uploadId:id,kind:'relations'});
      if (counts.some(({kind})=>kind==='attachment')) moves.push({projectId,stage:'records',uploadId:id,kind:'attachment'});
      const {rows:[job]} = await client.query<SiteProjectImportJob>(`
        INSERT INTO site_export_project_imports
          (id,project_id,actor_id,credential,fingerprint,revision,workflow,configuration_entry,event,moves,total)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${projectImportColumns}`,
      [jobId,projectId,actor.id,queueCredential(actor),projectTransferHash(jobId),upload.revision,workflow,archive.source,event,
        JSON.stringify(moves),total]);
      await client.query('UPDATE site_export_project_uploads SET job_id=$2 WHERE id=$1',[id,jobId]);
      wakeWorkOnCommit(client, 'site_export_project_imports');
      return job!;
    });
  }

  private async getUpload(client:PoolClient,actor:Actor,projectId:string,id:string,intent:'read'|'write',coverage=true) {
    const {rows:[upload]} = await client.query<Upload>(`
      SELECT id,record_count,payload_bytes,revision,header,job_id FROM site_export_project_uploads
      WHERE project_id=$1 AND actor_id=$2 AND id=$3 ${intent==='write' ? 'FOR UPDATE' : ''}`,[projectId,actor.id,id]);
    if (!upload) throw resourceNotFound();
    await this.requireAccess(client,actor,projectId,upload.header.mode,intent,coverage);
    return upload;
  }

  async state(actor:Actor, projectId:string) {
    const client = this.db.pool;
    const {revision} = await projectTransferContext(client,projectId);
    // Whoever may take the archive learns which fields are hidden: their values stay behind, and rules over them wait.
    return {revision,...(await this.access.can(actor,'workflow.manage',{projectId},client,'read') &&
      closedFieldNames(await closedFields(client,projectId)))};
  }

  preview(actor:Actor, projectId:string, input:SiteProjectImportInput) {
    return this.db.transaction(async ({client}) => {
      await this.requireAccess(client,actor,projectId,input.archive.mode,'read');
      if (input.archive.issues.length>maxProjectArchiveIssues) throw oversized();
      const {preview,closedFields} = await planProjectTransfer(client,this.access,projectId,input.revision,input.archive);
      if (closedFields.length) await this.access.requireProject(actor,'customfields.manage',projectId,client,undefined,'read');
      return input.archive.mode==='project' && preview.issueCount ? {...preview,
        omissions:[{code:'LEGACY_ISSUE_FIELDS_ONLY',reference:null,count:preview.issueCount}]} : preview;
    });
  }

  enqueue(actor:Actor, projectId:string, input:SiteProjectImportInput) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      const {archive,revision} = input;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,projectId,'write');
      await this.access.lockPermissionChanges(client,'shared');
      await requireLiveMutationToken(client,actor,projectId);
      await this.requireAccess(client,actor,projectId,archive.mode,'write',false);
      if (archive.issues.length>maxProjectArchiveIssues) throw oversized();
      const fingerprint = projectTransferHash(archive);
      const existing = await client.query<SiteProjectImportJob>(`SELECT ${projectImportColumns} FROM site_export_project_imports
        WHERE ${projectMatch} AND fingerprint=$3 AND revision=$4 AND (state<>'failed' OR installed_revision IS NOT NULL)`,
      [projectId,actor.id,fingerprint,revision]);
      if (existing.rows[0]) return existing.rows[0];
      await requireProjectImportCoverage(client,this.access,actor,projectId);
      const {preview,workflow,issues,closedFields} = await planProjectTransfer(client,this.access,projectId,revision,archive);
      if (closedFields.length) await this.access.requireProject(actor,'customfields.manage',projectId,client,undefined,'write');
      if (preview.conflicts.length) throw projectTransferConflict();
      await client.query(`DELETE FROM site_export_project_imports WHERE ${projectMatch}
        AND fingerprint=$3 AND revision=$4 AND state='failed' AND installed_revision IS NULL`,[projectId,actor.id,fingerprint,revision]);
      await client.query('INSERT INTO site_export_project_lanes(project_id) VALUES($1) ON CONFLICT DO NOTHING',[projectId]);
      const id = randomUUID();
      const event = {type:'site-export.project.imported',payload:{projectId,jobId:id,mode:archive.mode}} as const;
      const {rows:[job]} = await client.query<SiteProjectImportJob>(`
        INSERT INTO site_export_project_imports
          (id,project_id,actor_id,credential,fingerprint,revision,workflow,configuration_entry,event,moves,total)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING ${projectImportColumns}`,
      [id,projectId,actor.id,queueCredential(actor),fingerprint,revision,workflow,archive.source,event,
        JSON.stringify([{projectId,stage:'initialize',securityLevels:archive.securityLevels,closedFields},
          ...(issues.length ? [{projectId,stage:'legacy'}] : [])]),issues.length]);
      if (issues.length) await client.query(`
        INSERT INTO site_export_project_import_items(job_id,id,source_number,input)
        SELECT $1,lpad(position::text,32,'0')::uuid,(item->>'number')::int,item
        FROM jsonb_array_elements($2::jsonb) WITH ORDINALITY AS data(item,position)`,[id,JSON.stringify(issues)]);
      wakeWorkOnCommit(client, 'site_export_project_imports');
      return job!;
    });
  }

  async status(actor:Actor, projectId:string, importId:string) {
    const {rows:[job]} = await this.db.pool.query<SiteProjectImportJob>(
      `SELECT ${projectImportColumns} FROM site_export_project_imports WHERE ${projectMatch} AND id=$3`,
      [projectId,actor.id,importId],
    );
    if (!job) throw resourceNotFound();
    return job;
  }

  recover(actor:Actor,projectId:string,id:string,cancel:boolean) {
    return this.db.transaction(async ({client})=>{
      const {rows:[job]} = await client.query<{state:string;mode:SiteProjectArchive['mode'];stage:string|null}>(`
        SELECT state,event->'payload'->>'mode' AS mode,moves->step->>'stage' AS stage
        FROM site_export_project_imports WHERE ${projectMatch} AND id=$3 FOR UPDATE`,[projectId,actor.id,id]);
      if (!job) throw resourceNotFound();
      await this.requireAccess(client,actor,projectId,job.mode,'write',false);
      await requireLiveMutationToken(client,actor,projectId);
      if (job.state==='completed' || !cancel && (job.state!=='failed' || job.stage==='rollback')) throw projectTransferConflict();
      const rollback:ImportMove = {projectId,stage:'rollback',failure:'SITE_PROJECT_IMPORT_CANCELLED'};
      const {rows:[updated]} = await client.query<SiteProjectImportJob>(`
        UPDATE site_export_project_imports SET state='queued',attempts=0,error_code=NULL,ready_at=clock_timestamp(),
          credential=$2,moves=coalesce($3::jsonb,moves),
          step=CASE WHEN $3::jsonb IS NULL THEN step ELSE 0 END,
          cursor=CASE WHEN $3::jsonb IS NULL THEN cursor ELSE NULL END WHERE id=$1
        RETURNING ${projectImportColumns}`,[id,queueCredential(actor),cancel ? JSON.stringify([rollback]) : null]);
      wakeWorkOnCommit(client, 'site_export_project_imports');
      return updated!;
    });
  }

  private async requireAccess(client:PoolClient, actor:Actor, projectId:string, mode:SiteProjectArchive['mode'], intent:'read'|'write',coverage=true) {
    await this.access.requireProject(actor,'site-export.project.manage',projectId,client,undefined,intent);
    await this.access.requireProject(actor,'workflow.manage',projectId,client,undefined,intent);
    if (mode==='project') {
      await this.access.requireProject(actor,'issue.create',projectId,client,undefined,intent);
      await this.access.requireProject(actor,'issue.transition',projectId,client,undefined,intent);
    }
    if (coverage) await requireProjectImportCoverage(client,this.access,actor,projectId);
    if (intent==='write' && !await currentQueuedActor(client,actor.id,projectId,queueCredential(actor)))
      throw new ApiError(401,'UNAUTHENTICATED','Sign in required');
  }
}

const configurationKinds = new Set(['securityLevel','component','version','sprint','fieldDefinition','fieldContext',
  'permissionScheme','notificationScheme','principal','user','resolution','projectReference']);

@Injectable()
class ProjectImportRetention extends Retention {
  private readonly days = positiveSetting('SITE_PROJECT_IMPORT_RETENTION_DAYS',30);
  private readonly uploadDays = positiveSetting('SITE_PROJECT_IMPORT_UPLOAD_RETENTION_DAYS',1);
  constructor(@Inject(Database) private readonly db:Database) {super();}

  async purge() {
    await this.db.pool.query(`
      WITH expired AS (
        SELECT u.id FROM site_export_project_uploads u LEFT JOIN site_export_project_imports j ON j.id=u.job_id
        WHERE u.updated_at<clock_timestamp()-$1*interval '1 day'
          AND (j.id IS NULL OR j.state IN ('completed','failed'))
          AND NOT EXISTS (SELECT FROM site_export_project_import_workspace w WHERE w.job_id=j.id)
        ORDER BY u.updated_at,u.id LIMIT 20 FOR UPDATE OF u SKIP LOCKED
      )
      DELETE FROM site_export_project_uploads u USING expired x WHERE u.id=x.id`,[this.uploadDays]);
    const deleted = await this.db.pool.query(`
      WITH expired AS (
        SELECT j.id FROM site_export_project_imports j WHERE state IN ('completed','failed')
        AND NOT EXISTS (SELECT FROM site_export_project_import_workspace w WHERE w.job_id=j.id)
        AND created_at<clock_timestamp()-$1*interval '1 day' ORDER BY created_at,j.id LIMIT 20 FOR UPDATE SKIP LOCKED
      )
      DELETE FROM site_export_project_imports j USING expired x WHERE j.id=x.id`,[this.days]);
    return deleted.rowCount;
  }
}

@Controller('projects/:projectId/site-export')
@Require('site-export.project.view','projectId')
class ProjectTransferController {
  constructor(@Inject(ProjectTransfer) private readonly service:ProjectTransfer,
    @Inject(ProjectArchive) private readonly archives:ProjectArchive) {}

  @Get('archive') @Header('Cache-Control','private, no-store')
  @ManualReadQuota()
  @ApiResponse(siteProjectArchiveSchema.describe('Legacy JSON with workflow and optional basic issue fields. Request stream=true for the complete archive.'))
  @ApiAdditionalResponse(409,413,416)
  @ApiResponseMedia({'application/x-ndjson':z.string().describe(
    'Full JSON Lines archive, the default for projects. A successful export ends with {end:true,records}. An interrupted export ends with an error record instead of the completion marker.',
  )})
  archive(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(siteProjectArchiveQuerySchema) query:unknown) {
    const {mode,stream} = parse(siteProjectArchiveQuerySchema,query);
    return this.archives.archive(req,parse(idSchema,projectId),mode,stream===undefined ? mode==='project' : stream==='true');
  }

  @Post('archive-downloads') @ReadOnly() @HttpCode(409) @Header('Cache-Control','private, no-store')
  @ApiResponse(errorSchema.describe('This export endpoint has been retired. Refresh the browser tab and try again.'))
  rejectLegacyPreparation(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiBody(legacyArchivePreparation) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    parse(legacyArchivePreparation,body);
    return this.archives.rejectLegacyPreparation(req,parse(idSchema,projectId));
  }

  @Post('uploads') @Require('site-export.project.manage','projectId') @ApiResponse(siteProjectUploadSchema)
  startUpload(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiDocumentBody(siteProjectUploadInputSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.startUpload(req.actor,parse(idSchema,projectId),parse(siteProjectUploadInputSchema,archiveInput(body)));
  }

  @Put('uploads/:uploadId') @Require('site-export.project.manage','projectId') @UnscopedParams('uploadId')
  @ApiResponse(siteProjectUploadSchema) @ApiAdditionalResponse(409,413)
  appendUpload(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('uploadId',idSchema) id:string,
    @ApiDocumentBody(siteProjectUploadBatchSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.appendUpload(req.actor,parse(idSchema,projectId),parse(idSchema,id),parse(checkedUploadBatch,body));
  }

  @Post('uploads/:uploadId/preview') @HttpCode(200) @ReadOnly() @Require('site-export.project.manage','projectId')
  @UnscopedParams('uploadId') @ApiResponse(siteProjectImportPreviewSchema)
  previewUpload(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('uploadId',idSchema) id:string,
    @ApiBody(siteProjectStreamEndSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.finishUpload(req.actor,parse(idSchema,projectId),parse(idSchema,id),parse(siteProjectStreamEndSchema,body).records,false);
  }

  @Post('uploads/:uploadId/import') @HttpCode(202) @Require('site-export.project.manage','projectId')
  @UnscopedParams('uploadId') @ApiResponse(siteProjectImportJobSchema)
  importUpload(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('uploadId',idSchema) id:string,
    @ApiDocumentBody(siteProjectStreamImportSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {records,userMappings} = parse(siteProjectStreamImportSchema,body);
    return this.service.finishUpload(req.actor,parse(idSchema,projectId),parse(idSchema,id),records,true,userMappings);
  }

  @Get('configuration-state') @Header('Cache-Control','private, no-store') @ApiResponse(siteProjectConfigurationStatusSchema)
  state(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.state(req.actor,parse(idSchema,projectId));
  }

  @Post('preview') @HttpCode(200) @ReadOnly() @Require('site-export.project.manage','projectId') @ApiResponse(siteProjectImportPreviewSchema)
  preview(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiAuthenticatedDocumentBody(siteProjectImportInputSchema,siteProjectArchiveBytes) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.preview(req.actor,parse(idSchema,projectId),parse(siteProjectImportInputSchema,archiveInput(body)));
  }

  @Post('import') @HttpCode(202) @Require('site-export.project.manage','projectId')
  @ApiResponse(siteProjectImportJobSchema) @ApiAdditionalResponse(409,413)
  enqueue(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiAuthenticatedDocumentBody(siteProjectImportInputSchema,siteProjectArchiveBytes) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.enqueue(req.actor,parse(idSchema,projectId),parse(siteProjectImportInputSchema,archiveInput(body)));
  }

  @Get('imports/:importId') @Header('Cache-Control','private, no-store') @UnscopedParams('importId') @ApiResponse(siteProjectImportJobSchema)
  status(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,
    @ApiParam('importId',idSchema) importId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.service.status(req.actor,parse(idSchema,projectId),parse(idSchema,importId));
  }

  @Post('imports/:importId/retry') @HttpCode(202) @Require('site-export.project.manage','projectId')
  @UnscopedParams('importId') @ApiResponse(siteProjectImportJobSchema) @ApiAdditionalResponse(409)
  retry(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('importId',idSchema) importId:string,
    @ApiBody(siteProjectImportControlSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(siteProjectImportControlSchema,body);
    parse(empty,query);
    return this.service.recover(req.actor,parse(idSchema,projectId),parse(idSchema,importId),false);
  }

  @Post('imports/:importId/cancel') @HttpCode(202) @Require('site-export.project.manage','projectId')
  @UnscopedParams('importId') @ApiResponse(siteProjectImportJobSchema) @ApiAdditionalResponse(409)
  cancel(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('importId',idSchema) importId:string,
    @ApiBody(siteProjectImportControlSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(siteProjectImportControlSchema,body);
    parse(empty,query);
    return this.service.recover(req.actor,parse(idSchema,projectId),parse(idSchema,importId),true);
  }
}

@Module({
  imports:[IssuesModule,WorkflowModule],controllers:[ProjectTransferController],
  providers:[ProjectArchive,ProjectTransfer,ProjectTransferWorker,ProjectImportRetention],
})
export class ProjectTransferModule {}
