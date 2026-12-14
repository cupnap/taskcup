import {Controller, Get, Inject, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupPipeline, idSchema, issueKeySchema, pageResultSchema, pageSchema, workflowApprovalPeoplePatchSchema, workflowApprovalPeopleSchema,
  workflowApprovalParticipantSchema, workflowApprovalRoundSchema, workflowApprovalVoteSchema} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {IssueScopeErrors} from '../issues';
import {WorkflowApprovals} from './approvals';

const empty = z.object({}).strict();
const projectPage = pageSchema.extend({view: z.enum(['all','pending','mine','completed']).default('all')});
const roundPage = pageResultSchema(workflowApprovalRoundSchema);
const participantPage = pageSchema.extend({view:z.enum(['current','stored']).default('current')});
const approvalId = taskcupPipeline(idSchema.transform(id => id.toLowerCase()));

@Controller('issues/:issueKey/approvals')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssueApprovalsController {
  constructor(@Inject(WorkflowApprovals) private readonly approvals: WorkflowApprovals) {}

  @Get()
  @ApiResponse(roundPage)
  issue(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) rawKey: string, @ApiQuery(pageSchema) query: unknown) {
    return this.approvals.issue(req.actor, parse(issueKeySchema, rawKey), parse(pageSchema, query));
  }

  @Get(':approvalId/participants')
  @UnscopedParams('approvalId')
  @ApiResponse(pageResultSchema(workflowApprovalParticipantSchema))
  participants(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) rawKey: string,
    @ApiParam('approvalId', idSchema) id: string, @ApiQuery(participantPage) query: unknown) {
    const {view,...page} = parse(participantPage,query);
    return this.approvals.participants(req.actor,parse(issueKeySchema,rawKey),parse(approvalId,id),page,view);
  }

  @Post(':approvalId/decision')
  @UnscopedParams('approvalId')
  @Require('workflow.approval.vote', 'issueKey')
  @ApiResponse(workflowApprovalRoundSchema)
  vote(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) rawKey: string,
    @ApiParam('approvalId', idSchema) id: string, @ApiBody(workflowApprovalVoteSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.approvals.vote(req.actor, parse(issueKeySchema, rawKey), parse(approvalId, id),
      parse(workflowApprovalVoteSchema, body).decision);
  }

  @Put(':approvalId/people')
  @UnscopedParams('approvalId')
  @Require('issue.edit', 'issueKey')
  @ApiResponse(workflowApprovalRoundSchema)
  people(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) rawKey: string,
    @ApiParam('approvalId', idSchema) id: string, @ApiBody(workflowApprovalPeopleSchema) body: unknown, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.approvals.people(req.actor, parse(issueKeySchema, rawKey), parse(approvalId, id), parse(workflowApprovalPeopleSchema, body));
  }

  @Patch(':approvalId/people')
  @UnscopedParams('approvalId')
  @Require('issue.edit', 'issueKey')
  @ApiResponse(workflowApprovalRoundSchema)
  patchPeople(@Req() req: ActorRequest, @ApiParam('issueKey', issueKeySchema) rawKey: string,
    @ApiParam('approvalId', idSchema) id: string, @ApiDocumentBody(workflowApprovalPeoplePatchSchema) body: unknown,
    @ApiQuery(empty) query: unknown) {
    parse(empty,query);
    return this.approvals.people(req.actor,parse(issueKeySchema,rawKey),parse(approvalId,id),parse(workflowApprovalPeoplePatchSchema,body));
  }
}

@Controller('projects/:projectId/approvals')
@Require('project.view', 'projectId')
export class ProjectApprovalsController {
  constructor(@Inject(WorkflowApprovals) private readonly approvals: WorkflowApprovals) {}

  @Get()
  @ApiResponse(roundPage)
  project(@Req() req: ActorRequest, @ApiQuery(projectPage) rawQuery: unknown) {
    const {view, ...page} = parse(projectPage, rawQuery);
    return this.approvals.project(req.actor, req.scope!.projectId!, page, view);
  }
}
