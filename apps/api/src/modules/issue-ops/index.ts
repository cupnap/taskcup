import {requireLiveMutationToken} from '../../core/token-admission';
import {Controller, Get, HttpCode, Inject, Module, Post, Put, Req, StreamableFile} from '@nestjs/common';
import {
  idSchema, issueKeySchema, issueOpsStateItemSchema, issueOpsStatePageSchema,
  issueOpsArchiveJobSchema, issueOpsBulkArchiveSchema, issueOpsBulkCreateSchema, issueOpsTemplateInputSchema, issueOpsTemplateSchema, pageResultSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {Database, parse, registerProjectScope, Require, UnscopedParams, type ActorRequest} from '../../core';
import {chargeRead, ManualReadQuota} from '../../core/api-admission';
import {ApiBody, ApiMediaType, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {clientFamily} from '../../core/audit';
import {clientAddress} from '../../core/client-address';
import {featureModule as IssuesModule, issueAlias, issueCreationResultSchema, issueKeyParts, Issues, IssueScopeErrors, registerIssueExtension} from '../issues';
import {ClientSignal, featureModule as QueryModule} from '../query';
import {featureModule as MailModule} from '../mail';
import {IssueArchiveJobs, IssueArchiveWorker} from './archive-jobs';
import {IssueMoveController, IssueMoves, IssuePlacementController} from './move';
import {ProjectManagementBatch} from './management-batch';
import {ProjectManagementMigrationController, ProjectManagementMigrations, ProjectManagementMigrationWorker} from './management-migration';
import {IssueCreation, IssueCreationController} from './creation';
import {IssueShare, IssueShareController} from './share';
import {IssueLifecycle} from './lifecycle';
import {IssueTrashRetention} from './trash-retention';
import {ProjectTrashCleanup} from './project-trash';
export {ProjectTrashCleanup} from './project-trash';
export {purgeIssueRows} from './trash-retention';
import {IssueDescriptionTemplates} from './templates';

const empty = z.object({}).strict();
const purgeConfirmation = z.object({confirm:z.literal(true)}).strict();

registerProjectScope('inactiveIssueKey', async (key, db) => {
  const {rows:[row]} = await db.pool.query<{projectId:string; issueId:string}>(
    `SELECT i.project_id AS "projectId",i.id AS "issueId" FROM issues i JOIN projects p ON p.id=i.project_id
       WHERE p.key=$1 AND i.number=$2 AND (i.archived_at IS NOT NULL OR i.deleted_at IS NOT NULL)`, issueKeyParts(key),
  );
  if (row) return {...row,inactive:true};
  const alias = await issueAlias(key,db.pool);
  if (!alias) return null;
  const {rows:[current]} = await db.pool.query<{projectId:string; issueId:string}>(
    `SELECT project_id AS "projectId",id AS "issueId" FROM issues WHERE id=$1
      AND (archived_at IS NOT NULL OR deleted_at IS NOT NULL)`, [alias],
  );
  return current ? {...current,inactive:true} : null;
}, issueKeySchema);

registerIssueExtension({key:'archivedAt',history:{labelKey:'issue-ops.history.archivedAt'}});
registerIssueExtension({key:'deletedAt',history:{labelKey:'issue-ops.history.deletedAt'}});
registerIssueExtension({key:'key',history:{labelKey:'issue-ops.history.issueKey'}});

@Controller('issues')
@IssueScopeErrors()
class IssueLifecycleController {
  constructor(
    @Inject(IssueLifecycle) private readonly lifecycle: IssueLifecycle,
    @Inject(IssueTrashRetention) private readonly trash: IssueTrashRetention,
  ) {}

  @Post(':issueKey/archive')
  @HttpCode(204)
  @Require('issue-ops.archive','issueKey')
  archive(@Req() req: ActorRequest, @ApiParam('issueKey',issueKeySchema) key: string, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty, query);
    parse(empty.optional(), body);
    return this.lifecycle.archive(req.actor,key);
  }

  @Post(':inactiveIssueKey/restore-archive')
  @HttpCode(204)
  @Require('issue-ops.restore','inactiveIssueKey')
  restoreArchive(@Req() req: ActorRequest, @ApiParam('inactiveIssueKey',issueKeySchema) key: string, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty, query);
    parse(empty.optional(), body);
    return this.lifecycle.restore(req.actor, req.scope!.projectId!, key, 'archive');
  }

  @Post(':inactiveIssueKey/restore-trash')
  @HttpCode(204)
  @Require('issue.delete','inactiveIssueKey')
  restoreTrash(@Req() req: ActorRequest, @ApiParam('inactiveIssueKey',issueKeySchema) key: string, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty, query);
    parse(empty.optional(), body);
    return this.lifecycle.restore(req.actor, req.scope!.projectId!, key, 'trash');
  }

  @Post(':inactiveIssueKey/purge-trash')
  @HttpCode(204)
  @Require('issue-ops.trash.purge','inactiveIssueKey')
  purgeTrash(@Req() req: ActorRequest, @ApiParam('inactiveIssueKey',issueKeySchema) key: string,
    @ApiQuery(empty) query: unknown, @ApiBody(purgeConfirmation) body: unknown) {
    parse(empty,query);
    parse(purgeConfirmation,body);
    return this.trash.purgeNow(req.actor, req.scope!.projectId!,key);
  }
}

@Controller('projects/:projectId/issue-ops')
class ProjectIssueLifecycleController {
  constructor(
    @Inject(IssueLifecycle) private readonly lifecycle: IssueLifecycle,
    @Inject(IssueDescriptionTemplates) private readonly templates: IssueDescriptionTemplates,
    @Inject(IssueArchiveJobs) private readonly archiveJobs: IssueArchiveJobs,
    @Inject(Database) private readonly db: Database,
    @Inject(Issues) private readonly issues: Issues,
  ) {}

  @Post('bulk-create')
  @Require('issue.create','projectId')
  @ApiResponse(z.object({items:z.array(issueCreationResultSchema)}))
  bulkCreate(@Req() req: ActorRequest, @ApiBody(issueOpsBulkCreateSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    const {titles,...fields} = parse(issueOpsBulkCreateSchema,body);
    const projectId = req.scope!.projectId!;
    return this.db.transaction(async tx => {
      await requireLiveMutationToken(tx.client,req.actor,projectId);
      const items = [];
      const issueIds = [];
      const mentions: Record<string,string[]> = {};
      const approvals: Record<string,string> = {};
      for (const {id,result,mentionIds,initialApprovalId} of await this.issues.createBatch(tx,req.actor,projectId,fields,titles)) {
        issueIds.push(id);
        if (mentionIds.length) mentions[id] = mentionIds;
        if (initialApprovalId) approvals[id] = initialApprovalId;
        items.push(result);
      }
      tx.publish({type:'issue-ops.bulk.created',payload:{projectId,actorId:req.actor.id,issueIds,
        ...(Object.keys(mentions).length && {mentions}), ...(Object.keys(approvals).length && {approvals})}});
      return {items};
    });
  }

  @Get('archive')
  @Require('issue.view','projectId')
  @ApiResponse(pageResultSchema(issueOpsStateItemSchema))
  archive(@Req() req: ActorRequest, @ApiQuery(issueOpsStatePageSchema) query: unknown) {
    return this.lifecycle.list(req.actor,req.scope!.projectId!,'archive',parse(issueOpsStatePageSchema,query));
  }

  @Get('archive/export')
  @Require('issue.view','projectId')
  @ApiMediaType('text/csv')
  @ManualReadQuota()
  async exportArchive(@Req() req: ActorRequest, @ApiQuery(issueOpsStatePageSchema.pick({q:true})) query: unknown) {
    const {q} = parse(issueOpsStatePageSchema.pick({q:true}),query);
    const download = req.method==='GET' ? {ip:await clientAddress(req),userAgent:clientFamily(req.get('user-agent'))} : undefined;
    const snapshot = await chargeRead(req,()=>this.lifecycle.exportArchive(req.actor,req.scope!.projectId!,q), {
      rows:value=>value.rows,
    });
    if (download) await this.lifecycle.recordArchiveExport(req.actor,req.scope!.projectId!,snapshot.rows,q,download);
    return new StreamableFile(snapshot.data,{
      type:'text/csv; charset=utf-8', disposition:'attachment; filename="archived-issues.csv"',
    });
  }

  @Post('archive/bulk')
  @HttpCode(202)
  @Require('issue-ops.archive','projectId')
  @ApiResponse(issueOpsArchiveJobSchema)
  bulkArchive(@Req() req: ActorRequest, @ApiBody(issueOpsBulkArchiveSchema) body: unknown,
    @ApiQuery(empty) query: unknown, @ClientSignal() signal: AbortSignal) {
    parse(empty,query);
    return this.archiveJobs.enqueue(req.actor,req.scope!.projectId!,parse(issueOpsBulkArchiveSchema,body),signal);
  }

  @Get('archive/jobs/:archiveJobId')
  @UnscopedParams('archiveJobId')
  @Require('issue-ops.archive','projectId')
  @ApiResponse(issueOpsArchiveJobSchema)
  getJob(@Req() req: ActorRequest, @ApiParam('archiveJobId',idSchema) id: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.archiveJobs.status(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Post('archive/jobs/:archiveJobId/cancel')
  @HttpCode(200)
  @UnscopedParams('archiveJobId')
  @Require('issue-ops.archive','projectId')
  @ApiResponse(issueOpsArchiveJobSchema)
  cancelJob(@Req() req: ActorRequest, @ApiParam('archiveJobId',idSchema) id: unknown, @ApiQuery(empty) query: unknown,
    @ApiBody(empty.optional()) body: unknown) {
    parse(empty,query);
    parse(empty.optional(),body);
    return this.archiveJobs.cancel(req.actor,req.scope!.projectId!,parse(idSchema,id));
  }

  @Get('trash')
  @Require('issue-ops.trash.view','projectId')
  @ApiResponse(pageResultSchema(issueOpsStateItemSchema))
  trash(@Req() req: ActorRequest, @ApiQuery(issueOpsStatePageSchema) query: unknown) {
    return this.lifecycle.list(req.actor,req.scope!.projectId!,'trash',parse(issueOpsStatePageSchema,query));
  }

  @Get('templates')
  @Require('issue.view','projectId')
  @ApiResponse(z.array(issueOpsTemplateSchema))
  listTemplates(@Req() req: ActorRequest, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.templates.list(req.actor,req.scope!.projectId!);
  }

  @Put('templates/:templateTypeId')
  @UnscopedParams('templateTypeId')
  @Require('issue-ops.templates.manage','projectId')
  @ApiResponse(issueOpsTemplateSchema)
  template(@Req() req: ActorRequest, @ApiParam('templateTypeId',idSchema) id: unknown,
    @ApiBody(issueOpsTemplateInputSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.templates.set(req.actor,req.scope!.projectId!,parse(idSchema,id),parse(issueOpsTemplateInputSchema,body).description);
  }
}

@Module({
  imports:[IssuesModule,QueryModule,MailModule],
  controllers:[IssueLifecycleController,ProjectIssueLifecycleController,IssueMoveController,IssuePlacementController,IssueCreationController,IssueShareController,ProjectManagementMigrationController],
  providers:[IssueLifecycle,IssueTrashRetention,ProjectTrashCleanup,IssueDescriptionTemplates,IssueArchiveJobs,IssueArchiveWorker,IssueMoves,IssueCreation,IssueShare,ProjectManagementMigrations,ProjectManagementMigrationWorker,ProjectManagementBatch],
  exports:[IssueCreation,IssueLifecycle,IssueMoves],
})
export class featureModule {}

export {IssueCreation,IssueLifecycle,IssueMoves};
