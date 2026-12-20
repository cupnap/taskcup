export {registerIssueCollaboration} from './collaboration';
import { VisitorWrite } from '../../core/routes';
import { VisitorWrites, visitorChallengeRequest } from './visitor-writes';
import { ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Controller, Delete, Get, Header, HttpCode, Inject, Module, Param, Patch, Post, Req,
} from '@nestjs/common';
import { taskcupNumber, captchaChallengeSchema, idSchema, issueConfigResolutionSchema, draftIssueMentionResolveSchema, draftIssueMentionSearchSchema, issueListSchema, issueMentionResolveSchema, issueMentionSearchSchema, issuePickerSearchSchema, issueKeySchema, issueTransitionSchema, nameSchema } from '@taskcup/shared';
import {z} from 'zod';
import {issueMentionPageSchema, issueMentionResolvedSchema, pageResultSchema} from '@taskcup/shared';
import { ApiError, parse, ReadOnly, registerProjectScope, Require, type ActorRequest } from '../../core';
import {IssueWriteBudget} from '../../core/api-admission';
import {restId} from '../../core/rest-ids';
import {restIssueRef} from '../../core/rest-api';
import { IssueActivity } from './activity';
import {IssueActivityController} from './activity-controller';
import {RestCommentPropertiesController, RestCommentsController} from './rest-comments';
import {SecretsModule} from '../secrets';
import {IssueAttachments, IssueAttachmentsController} from './attachments';
import {AttachmentCapabilitiesController, AttachmentSettings, AttachmentSettingsController} from './attachment-settings';
import { AttachmentKeyRotation, AttachmentMaintenanceController } from './attachment-key-rotation';
import {AttachmentStorage} from './attachment-storage';
import {AttachmentLegacyMigration} from './attachment-legacy';
import { AttachmentArchives, AttachmentArchivesController } from './attachment-archive';
import { AttachmentPreviewController } from './attachment-preview';
import { AttachmentThumbnails } from './attachment-preview-thumbnails';
import { AttachmentS3, AttachmentS3Controller } from './attachment-s3';
export { S3Object, type S3Credentials, type S3Store } from './attachment-s3-client';
export {
  attachmentKeyVersion, fileByteSource, streamAttachment, unsealAttachment,
} from './attachment-cipher';
import './attachment-query';
import { IssueChecklist, IssueChecklistController } from './checklist';
import { IssueHierarchy, IssueHierarchyController } from './hierarchy';
import { IssueLinks, IssueLinksController } from './links';
import { deleteIssueQuery, emptyIssueQuery, IssueScopeErrors } from './scope';
import { IssueReader, type IssueConnection } from './reader';
import { IssueViewRecording } from './view-recording';
import {RestIssueCreation} from './rest-bulk';
import {RestIssueMetadata} from './rest-metadata';
import {RestIssueController} from './rest-routes';
import { issueAlias, issueKeyParts, issueKeyScope } from './key-lookup';
import { IssueMentionPeople } from './mention-people';
import { ParentRemovalWorker } from './parent-removal';
import { Issues, IssueTransitions, issueUpdateBudgetActions } from './service';
import { commentResponseSchema, issueCreationResultSchema, issueListItemSchema, issueResponseSchema } from './issue-schema';
import { IssueStatusChanges, IssueTransitionPolicy } from './transition';
import {IssueScreensController, ProjectIssueScreensController} from './screens';
import { issueCreateRequestSchema, issueUpdateRequestSchema } from './extensions';

registerProjectScope('issueKey', (key, db) => issueKeyScope(key, db.pool, true), issueKeySchema);

const currentIssueScope = async (id: string, db: {pool: IssueConnection}, includeArchived = false, numeric = false) => {
  const {rows: [issue]} = await db.pool.query<{project_id: string; id:string}>(
    'SELECT project_id,id FROM issues WHERE ' + (numeric ? 'rest_id' : 'id') + '=$1 AND deleted_at IS NULL' + (includeArchived ? '' : ' AND archived_at IS NULL'), [id],
  );
  return issue ? {projectId:issue.project_id, issueId:issue.id} : null;
};
registerProjectScope('issueId', currentIssueScope);
registerProjectScope('issueIdOrKey', (ref, db) => idSchema.safeParse(ref).success
  ? currentIssueScope(ref, db, true) : restId.safeParse(ref).success
    ? currentIssueScope(ref,db,true,true) : issueKeyScope(ref,db.pool,true), restIssueRef);

const selectableIssueValue = z.object({
  id: idSchema, name: z.string(), position: taskcupNumber().int(), isDefault: z.boolean(),
});
const catalogueMetadata = {
  icon: z.string().nullable(), description: z.string(),
};
export const issueOptionsResponse = z.object({
  types: z.array(selectableIssueValue.extend({...catalogueMetadata, catalogueId: idSchema, epic: z.boolean(), subtask: z.boolean(), hierarchyLevel: taskcupNumber().int()})),
  statuses: z.array(selectableIssueValue.extend({category: z.enum(['todo','in_progress','done']), color: z.string()})),
  priorities: z.array(selectableIssueValue.extend({...catalogueMetadata, color: z.string().nullable()})),
  resolutions: z.array(issueConfigResolutionSchema),
  topHierarchyLevel: taskcupNumber().int(),
});

@Controller('projects/:projectId')
class ProjectIssuesController {
  constructor(
    @Inject(VisitorWrites) private readonly visitors: VisitorWrites,
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueMentionPeople) private readonly mentionPeople: IssueMentionPeople,
  ) {}

  @Get('issues')
  @Require('issue.view', 'projectId')
  @ApiResponse(pageResultSchema(issueListItemSchema))
  list(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(issueListSchema) query: unknown) {
    return this.reader.list(req.actor, id, query);
  }

  @Get('issue-options')
  @ApiResponse(issueOptionsResponse)
  @Require('issue.view', 'projectId')
  options(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.reader.options(id, req.actor.language);
  }

  @Get('issue-mentions')
  @Require('issue.create', 'projectId')
  @ApiResponse(issueMentionPageSchema)
  draftMentions(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(draftIssueMentionSearchSchema) query: unknown) {
    return this.mentionPeople.searchDraft(req.actor, id, query);
  }

  @Post('issue-mentions/resolve')
  @ReadOnly()
  @Require('issue.create', 'projectId')
  @HttpCode(200)
  @ApiResponse(issueMentionResolvedSchema)
  resolveDraftMentions(
    @Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(emptyIssueQuery) query: unknown, @ApiBody(draftIssueMentionResolveSchema) body: unknown,
  ) {
    parse(emptyIssueQuery, query);
    return this.mentionPeople.resolveDraft(req.actor, id, body);
  }

  @Post('issues/captcha')
  @VisitorWrite()
  @Header('Cache-Control','no-store')
  @Require('issue.create', 'projectId')
  @ApiResponse(captchaChallengeSchema)
  challenge(@Req() req: ActorRequest, @ApiBody(visitorChallengeRequest) body: unknown) {
    return this.visitors.challenge(req, body);
  }

  @Post('issues')
  @VisitorWrite()
  @ApiAdditionalResponse(400,409,422,429)
  @ApiResponse(issueCreationResultSchema)
  @Require('issue.create', 'projectId')
  async create(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiDocumentBody(issueCreateRequestSchema) body: unknown) {
    await this.visitors.admit(req, body);
    return this.issues.create(req.actor, id, body);
  }
}

const namedTransitionSchema = z.object({name: nameSchema.regex(/^[^\p{Cc}\p{Cs}]+$/u)}).strict();

@Controller('issues')
@IssueScopeErrors()
class IssuesController {
  constructor(
    @Inject(Issues) private readonly issues: Issues,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueMentionPeople) private readonly mentionPeople: IssueMentionPeople,
    @Inject(IssueTransitions) private readonly transitions: IssueTransitions,
  ) {}

  @Get('search')
  @Require('project.list')
  search(@Req() req: ActorRequest, @ApiQuery(issuePickerSearchSchema) query: unknown) {
    return this.reader.search(req.actor, query);
  }

  @Get(':issueKey')
  @Require('issue.view', 'issueKey')
  detail(@Req() req: ActorRequest, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.reader.view(req.actor, {id:req.scope!.issueId!}, req.method === 'GET' && req.get('x-taskcup-background') !== '1');
  }

  @Get(':issueKey/mentions')
  @Require('issue.view', 'issueKey')
  @ApiResponse(issueMentionPageSchema)
  async mentions(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(issueMentionSearchSchema) query: unknown) {
    const {id: issueId, projectId} = await this.reader.find(req.actor, {key});
    return this.mentionPeople.searchIssue(req.actor, {issueId, projectId}, query);
  }

  @Post(':issueKey/mentions/resolve')
  @ReadOnly()
  @Require('issue.view', 'issueKey')
  @HttpCode(200)
  @ApiResponse(issueMentionResolvedSchema)
  async resolveMentions(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(emptyIssueQuery) query: unknown, @ApiBody(issueMentionResolveSchema) body: unknown,
  ) {
    parse(emptyIssueQuery, query);
    const {id: issueId, projectId} = await this.reader.find(req.actor, {key});
    return this.mentionPeople.resolveIssue(req.actor, {issueId, projectId}, body);
  }

  @Get(':issueKey/transitions')
  @ApiResponse(issueTransitionSchema.array())
  @Require('issue.view', 'issueKey')
  availableTransitions(@Req() req: ActorRequest, @Param('issueKey') _key: string, @ApiQuery(emptyIssueQuery) query: unknown) {
    parse(emptyIssueQuery, query);
    return this.transitions.forScope(req.actor, {projectId: req.scope!.projectId!, issueId: req.scope!.issueId!});
  }

  @Post(':issueKey/transitions')
  @Require('issue.transition', 'issueKey')
  @ApiAdditionalResponse(400,409,422)
  @HttpCode(204)
  async namedTransition(@Req() req: ActorRequest, @ApiQuery(emptyIssueQuery) query: unknown,
    @ApiBody(namedTransitionSchema) body: unknown) {
    parse(emptyIssueQuery, query);
    const {name} = parse(namedTransitionSchema, body);
    const result = await this.transitions.transitionNamed({id: req.scope!.issueId!, projectId: req.scope!.projectId!}, name, req.actor);
    if (result === 'required_fields')
      throw new ApiError(422, 'WORKFLOW_REQUIRED_FIELD', 'Complete the required transition field');
    if (result === 'unavailable') throw await this.transitions.namedRefusal({id: req.scope!.issueId!}, name, req.actor)
      ?? new ApiError(409, 'ISSUE_TRANSITION_UNAVAILABLE', 'This issue cannot transition to that status');
  }

  @Patch(':issueKey')
  @ApiAdditionalResponse(400,409,422)
  @ApiResponse(issueResponseSchema)
  @Require('issue.view', 'issueKey')
  @IssueWriteBudget(({request})=>issueUpdateBudgetActions(request.body))
  update(@Req() req: ActorRequest, @ApiDocumentBody(issueUpdateRequestSchema) body: unknown) {
    return this.issues.update(req.actor, {id: req.scope!.issueId!}, body);
  }

  @Delete(':issueKey')
  @Require('issue.delete', 'issueKey')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(deleteIssueQuery) query: unknown) {
    return this.issues.remove(req.actor,key,parse(deleteIssueQuery,query));
  }
}

@Module({
  imports: [SecretsModule],
  controllers: [
    RestIssueController, RestCommentsController, RestCommentPropertiesController,
    ProjectIssuesController, IssueChecklistController, IssuesController, IssueScreensController, ProjectIssueScreensController, IssueActivityController, AttachmentArchivesController, IssueAttachmentsController,
    IssueHierarchyController, IssueLinksController, AttachmentSettingsController, AttachmentCapabilitiesController,
    AttachmentPreviewController, AttachmentS3Controller, AttachmentMaintenanceController,
  ],
  providers: [
    RestIssueCreation, RestIssueMetadata,
    VisitorWrites, Issues, IssueReader, IssueViewRecording, IssueStatusChanges, IssueTransitionPolicy, IssueTransitions, IssueActivity, IssueAttachments, AttachmentStorage, AttachmentSettings, AttachmentArchives,
    IssueHierarchy, IssueLinks, IssueMentionPeople, IssueChecklist, AttachmentLegacyMigration, AttachmentThumbnails, AttachmentS3, AttachmentKeyRotation, ParentRemovalWorker,
  ],
  exports: [RestIssueCreation, RestIssueMetadata, Issues, IssueHierarchy, IssueReader, IssueTransitionPolicy, IssueTransitions, IssueActivity, IssueAttachments, AttachmentSettings, IssueLinks, IssueStatusChanges],
})
export class featureModule {}
export { issueAlias, issueKeyParts };
export {restIssueSchema,selectionFields,publicIssueIds} from './rest-fields';
export {commentWriteBudget} from './comment-quota';
export { Issues, IssueHierarchy, IssueReader, IssueTransitionPolicy, IssueTransitions, IssueActivity, IssueAttachments, IssueLinks, IssueStatusChanges };
export {parseIssueCreation} from './extensions';
export { defaultIssueVisibility, registerIssueVisibility, visibleIssues } from './reader';
export type { FoundIssue, IssueConnection } from './reader';
export type { ProjectStatusPlacement, TransitionOptions, TransitionStatus, TransitionSubject } from './transition';
export { registerIssueTransitionPolicy, writeWorkflowResolution, type TransitionAuthorization, type TransitionPolicy, type TransitionPostFunction } from './transition';
export {presentIssueExtensions, readRegisteredIssueFields, issueExtensionHistoryFilter, issueRuleFields, registerIssueExtension, type IssueExtension } from './extensions';
export {IssueScopeErrors} from './scope';
export {issueVersionSql, staleIssueEdit} from './version';
export {requireFieldsOnScreen, requireScreenValues} from './screen-validation';
export { addIssueWatchers, recordIssueChanges, recordIssueChangesFrom, recordImportedIssueHistory,
  retainIssueHistoryProject, type IssueChange } from './changes';
export {blankSourceValues,mergeImportedHistory,withdrawImportedHistory} from './imported-history';
export { rewriteIssueLinks, type LinkTypeRow } from './links';
export {customFieldHistorySnapshot} from './customfield-snapshot';
export { presentText, storedText, storedDocument } from './documents';
export { issueMentionNames, presentIssueMentions, type MentionNames, type MentionText } from './mention-people';
export { availableDraftMentions, redactUnavailableMentions } from './mention-people';
export { migrateIssueStatuses, type StatusPlacement } from './transition';

export {attachmentContentVisible, type OmittedMailUpload, type SelectMailUploads} from './attachments';
export {selectedAttachmentCount} from './attachment-count';
export {rasterPreviewType} from './attachment-preview-content';
export type { StagedAttachmentBatch } from './attachments';
export { attachmentDisposition, attachmentStream } from './attachments';
export { boundedEncryptedUploadStaging, type StagedUpload } from './attachment-upload-stage';
export { attachmentKeyStatus, requestAttachmentRotation } from './attachment-key-status';
export {registerInternalCommentSource,registerWorklogActivity} from './activity';
export { commentResponseSchema, issueCreationResultSchema, issueResponseSchema };
export {issueCreateRequestSchema,issueUpdateRequestSchema};
export {maxUploadBytes} from './attachment-settings';
export {lockIssueBackfillBatch} from './derived-backfill';

export {commentAudienceSql, commentHistoryAudienceSql, commentEventAudienceSql, commentEventSnapshotSql, readableCommentEvent} from './comment-access';
export {RestIssueCreation,restBulkCreateBody,restBulkCreateResponse,restBulkFetchResponse} from './rest-bulk';
export {RestIssueMetadata} from './rest-metadata';
export {restIssueCreateBody,restBulkFetchBody,restIssueExtensionKeys} from './rest-fields';
export {withdrawnCommentProof} from './comment-withdrawals';

export {AttachmentUploadInterceptor,IssueAttachmentAccess} from './attachment-upload-guards';

export {applyImportedSecurityLevels,ParentLevelMismatch} from './hierarchy';
