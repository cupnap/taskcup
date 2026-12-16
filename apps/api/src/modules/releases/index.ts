import { Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Put, Req, Res } from '@nestjs/common';
import {
  createVersionSchema, deleteVersionSchema, idSchema, mergeVersionSchema, pageResultSchema, pageSchema,
  releaseApprovalSchema, releaseApproverCandidateSchema, releaseApproverPatchSchema, releaseApproverSchema,
  releaseApproversSchema, releaseIssueSchema, releaseNotesQuerySchema, releaseNotesSchema, releaseVersionSchema,
  searchPageSchema, updateVersionSchema, versionListSchema, versionOptionListSchema, versionOptionSchema,
  versionPositionSchema, versionSchema, versionTransferSchema,
} from '@taskcup/shared';
import { z } from 'zod';
import type { Response } from 'express';
import { AccessService, Database, parse, Require, UnscopedParams, type ActorRequest } from '../../core';
import { ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import { featureModule as QueryModule, SavedFilters } from '../query';
import { ReleaseApprovals } from './approvers';
import { ReleaseDetails } from './details';
import { registerVersionIssueExtensions } from './issue-versions';
import { ReleaseRead } from './read';
import { Releases } from './service';
import { retryVersionTransfer, versionTransferStatus, VersionTransferWorker } from './transfer';

import './query';

registerVersionIssueExtensions();

const empty = z.object({}).strict();
const emptyBody = empty.optional();
const releaseBody = releaseVersionSchema.optional();
const deletion = deleteVersionSchema.optional();

@Controller('projects/:projectId/versions')
class ReleasesController {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(Releases) private readonly releases: Releases,
    @Inject(ReleaseRead) private readonly read: ReleaseRead,
    @Inject(ReleaseDetails) private readonly details: ReleaseDetails,
    @Inject(ReleaseApprovals) private readonly approvals: ReleaseApprovals,
    @Inject(SavedFilters) private readonly filters: SavedFilters,
  ) {}

  @Get()
  @Require('project.view', 'projectId')
  @ApiResponse(pageResultSchema(versionSchema))
  list(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiQuery(versionListSchema) query: unknown) {
    return this.read.list(req.actor, projectId, parse(versionListSchema, query));
  }

  @Post()
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  create(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(createVersionSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.releases.create(req.actor, projectId, parse(createVersionSchema, body));
  }

  @Get('options')
  @Require('project.view', 'projectId')
  @ApiResponse(pageResultSchema(versionOptionSchema))
  options(@Param('projectId') projectId: string, @ApiQuery(versionOptionListSchema) query: unknown) {
    return this.read.options(projectId, parse(versionOptionListSchema, query));
  }

  @Get('transfers/:transferId')
  @UnscopedParams('transferId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionTransferSchema)
  transfer(@Param('projectId') projectId: string, @ApiParam('transferId', idSchema) id: string,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return versionTransferStatus(this.db.pool, projectId, parse(idSchema, id));
  }

  @Post('transfers/:transferId/retry')
  @HttpCode(202)
  @UnscopedParams('transferId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionTransferSchema)
  retryTransfer(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('transferId', idSchema) id: string,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    const transferId = parse(idSchema, id);
    return this.db.transaction(tx => retryVersionTransfer(tx, projectId, transferId, {
      access: this.access, actor: req.actor, filters: this.filters,
    }));
  }

  @Get(':versionId/issues')
  @UnscopedParams('versionId')
  @Require('project.view', 'projectId')
  @ApiResponse(pageResultSchema(releaseIssueSchema))
  issues(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiQuery(pageSchema) query: unknown) {
    return this.details.issues(req.actor, projectId, parse(idSchema, id), parse(pageSchema, query));
  }

  @Get(':versionId/notes')
  @UnscopedParams('versionId')
  @Require('project.view', 'projectId')
  @ApiResponse(releaseNotesSchema)
  notes(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiQuery(releaseNotesQuerySchema) query: unknown) {
    return this.details.notes(req.actor, projectId, parse(idSchema, id), parse(releaseNotesQuerySchema, query).format);
  }

  @Get(':versionId/approvers')
  @UnscopedParams('versionId')
  @Require('project.view', 'projectId')
  @ApiResponse(releaseApproversSchema)
  approvers(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.approvals.get(req.actor, projectId, parse(idSchema, id));
  }

  @Get(':versionId/approver-candidates')
  @UnscopedParams('versionId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(pageResultSchema(releaseApproverCandidateSchema))
  candidates(@Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiQuery(searchPageSchema) query: unknown) {
    return this.approvals.candidates(projectId, parse(idSchema, id), parse(searchPageSchema, query));
  }

  @Put(':versionId/approvers')
  @UnscopedParams('versionId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(releaseApproversSchema)
  replaceApprovers(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(releaseApproverPatchSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.approvals.replace(req.actor, projectId, parse(idSchema, id), parse(releaseApproverPatchSchema, body));
  }

  @Post(':versionId/approval')
  @HttpCode(200)
  @UnscopedParams('versionId')
  @Require('releases.approve', 'projectId')
  @ApiResponse(releaseApproverSchema)
  decide(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(releaseApprovalSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.approvals.decide(req.actor, projectId, parse(idSchema, id), parse(releaseApprovalSchema, body));
  }

  @Get(':versionId')
  @UnscopedParams('versionId')
  @Require('project.view', 'projectId')
  @ApiResponse(versionSchema)
  detail(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.read.detail(req.actor, projectId, parse(idSchema, id));
  }

  @Patch(':versionId')
  @UnscopedParams('versionId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  update(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(updateVersionSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.releases.update(req.actor, projectId, parse(idSchema, id), parse(updateVersionSchema, body));
  }

  @Put(':versionId/position')
  @UnscopedParams('versionId')
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  reorder(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(versionPositionSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.releases.reorder(req.actor, projectId, parse(idSchema, id), parse(versionPositionSchema, body).beforeId);
  }

  @Post(':versionId/release')
  @UnscopedParams('versionId')
  @HttpCode(200)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  @ApiAdditionalResponse({status: 202, schema: versionTransferSchema})
  async release(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(releaseBody) body: unknown, @ApiQuery(empty) query: unknown, @Res({passthrough: true}) res: Response) {
    parse(empty, query);
    const result = await this.releases.state(req.actor, projectId, parse(idSchema, id), 'release', parse(releaseBody, body));
    if ('transferId' in result) res.status(202);
    return result;
  }

  @Post(':versionId/unrelease')
  @UnscopedParams('versionId')
  @HttpCode(200)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  unrelease(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(emptyBody) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    parse(emptyBody, body);
    return this.releases.state(req.actor, projectId, parse(idSchema, id), 'unrelease');
  }

  @Post(':versionId/archive')
  @UnscopedParams('versionId')
  @HttpCode(200)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  archive(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(emptyBody) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    parse(emptyBody, body);
    return this.releases.state(req.actor, projectId, parse(idSchema, id), 'archive');
  }

  @Post(':versionId/unarchive')
  @UnscopedParams('versionId')
  @HttpCode(200)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionSchema)
  unarchive(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(emptyBody) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    parse(emptyBody, body);
    return this.releases.state(req.actor, projectId, parse(idSchema, id), 'unarchive');
  }

  @Post(':versionId/merge')
  @UnscopedParams('versionId')
  @HttpCode(202)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionTransferSchema)
  merge(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(mergeVersionSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.releases.remove(req.actor, projectId, parse(idSchema, id), 'merge', parse(mergeVersionSchema, body).targetId);
  }

  @Delete(':versionId')
  @UnscopedParams('versionId')
  @HttpCode(202)
  @Require('releases.manage', 'projectId')
  @ApiResponse(versionTransferSchema)
  remove(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiParam('versionId', idSchema) id: string,
    @ApiBody(deletion) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.releases.remove(req.actor, projectId, parse(idSchema, id), 'delete', parse(deletion, body)?.targetId);
  }
}

@Module({imports: [QueryModule], controllers: [ReleasesController], providers: [Releases, ReleaseRead, ReleaseDetails, ReleaseApprovals, VersionTransferWorker], exports: [ReleaseRead, Releases, ReleaseDetails]})
export class featureModule {}

export { fixVersionIssueIds, replacementVersionDefaults, syncVersionAssignments, restoreIssueVersionsFrom, validateVersionIds } from './issue-versions';
export { findVersion, lockVersionCatalogue, lockVersionOperation, requireIdleVersions, insertVersion, presentVersion, publishVersion, missingVersion, versionBusy, versionState, checkVersionDates } from './store';
export { hasKanbanReleaseIssues, kanbanPendingIssue, mutateBoardVersionMembers } from './board-assignments';
export { versionOperand, versionSuggestions, versionOperators, versionProjectAccess, versionFunctions } from './query';
export { queueKanbanTransfer, type KanbanVersionMove } from './transfer';
export { releaseProgressScope } from './read';
export {ReleaseRead, Releases, ReleaseDetails};
