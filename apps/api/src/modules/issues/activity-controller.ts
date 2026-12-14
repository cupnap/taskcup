import {Controller, Delete, Get, Header, HttpCode, Inject, Param, Patch, Post, Put, Req} from '@nestjs/common';
import {taskcupNumber,
  captchaChallengeSchema, commentReactionSchema, commentVisibilityOptionSchema, createIssueCommentSchema,
  idSchema, issueActivityItemSchema, issueActivityPageSchema, issueCommentPageSchema, pageResultSchema,
  pageSchema, updateIssueCommentSchema, type IssueSummary,
} from '@taskcup/shared';
import {z} from 'zod';
import {parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {VisitorWrite} from '../../core/routes';
import {ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {VisitorWrites, visitorChallengeRequest} from './visitor-writes';
import {IssueWriteBudget} from '../../core/api-admission';
import {commentWriteBudget} from './comment-quota';
import {IssueActivity} from './activity';
import {commentResponseSchema} from './issue-schema';
import {IssueScopeErrors} from './scope';

const watcherPerson = z.object({id:idSchema,name:z.string()});
const watchResponse = z.object({count:taskcupNumber().int().nonnegative(),watching:z.boolean()});
const emptyInput = z.object({}).strict().optional();
const threadIssue = ({scope}: ActorRequest): Pick<IssueSummary,'id'|'projectId'> => ({id:scope!.issueId!,projectId:scope!.projectId!});
const nativeCommentPageSchema = issueCommentPageSchema.extend({includeInternal:z.enum(['true','false']).optional()});

@Controller('issues/:issueKey')
@Require('issue.view', 'issueKey')
@IssueScopeErrors()
export class IssueActivityController {
  constructor(@Inject(IssueActivity) private readonly service: IssueActivity,
    @Inject(VisitorWrites) private readonly visitors: VisitorWrites) {}

  @Get('comments/visibility-options')
  @ApiResponse(commentVisibilityOptionSchema.array())
  visibilityOptions(@Req() req: ActorRequest, @ApiQuery(emptyInput) input:unknown) {
    parse(emptyInput,input);
    return this.service.visibilityOptions(req.actor,req.scope!.projectId!);
  }

  @Get('comments')
  @ApiResponse(pageResultSchema(commentResponseSchema))
  comments(@Req() req: ActorRequest, @ApiQuery(nativeCommentPageSchema) query: unknown) {
    const {includeInternal,...page} = parse(nativeCommentPageSchema,query);
    return this.service.comments(req.actor,threadIssue(req),page,{includeInternal:includeInternal === 'true'});
  }

  @Get('comments/:requestedCommentId')
  @ApiResponse(commentResponseSchema)
  @UnscopedParams('requestedCommentId')
  comment(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('requestedCommentId',idSchema) id: string, @ApiQuery(emptyInput) query: unknown,
  ) {
    parse(emptyInput, query);
    return this.service.comment(req.actor,key,parse(idSchema,id).toLowerCase(),true);
  }

  @Post('comments/captcha')
  @IssueWriteBudget(()=>[])
  @VisitorWrite()
  @Header('Cache-Control','no-store')
  @Require('issue.comment', 'issueKey')
  @ApiResponse(captchaChallengeSchema)
  challenge(@Req() req: ActorRequest, @ApiBody(visitorChallengeRequest) body: unknown) {
    return this.visitors.challenge(req, body);
  }

  @Post('comments')
  @VisitorWrite()
  @Require('issue.comment', 'issueKey')
  @ApiAdditionalResponse(400,429)
  @ApiResponse(commentResponseSchema)
  async addComment(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiDocumentBody(createIssueCommentSchema) body: unknown) {
    await this.visitors.admit(req, body);
    return this.service.addComment(req.actor, key, body);
  }

  @Patch('comments/:commentId')
  @commentWriteBudget('commentId')
  @UnscopedParams('commentId')
  @ApiResponse(commentResponseSchema)
  editComment(
    @Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiParam('commentId',idSchema) id: string, @ApiDocumentBody(updateIssueCommentSchema) input: unknown,
  ) {
    return this.service.editComment(req.actor,key,parse(idSchema,id).toLowerCase(),input);
  }

  @Delete('comments/:commentId')
  @commentWriteBudget('commentId')
  @UnscopedParams('commentId')
  @HttpCode(204)
  removeComment(
    @Req() req: ActorRequest, @Param('issueKey') key: string,
    @ApiParam('commentId',idSchema) id: string, @ApiBody(emptyInput) input: unknown,
  ) {
    parse(emptyInput, input);
    return this.service.removeComment(req.actor,key,parse(idSchema,id).toLowerCase());
  }

  @Put('comments/:commentId/pin')
  @UnscopedParams('commentId')
  @ApiResponse(commentResponseSchema)
  pin(@Req() req:ActorRequest,@Param('issueKey') key:string,@ApiParam('commentId',idSchema) id:string,@ApiQuery(emptyInput) query:unknown,@ApiBody(emptyInput) body:unknown) {
    parse(emptyInput,query);
    parse(emptyInput,body);
    return this.service.setCommentPin(req.actor,key,parse(idSchema,id).toLowerCase(),true);
  }

  @Delete('comments/:commentId/pin')
  @UnscopedParams('commentId')
  @ApiResponse(commentResponseSchema)
  unpin(@Req() req:ActorRequest,@Param('issueKey') key:string,@ApiParam('commentId',idSchema) id:string,@ApiQuery(emptyInput) query:unknown,@ApiBody(emptyInput) body:unknown) {
    parse(emptyInput,query);
    parse(emptyInput,body);
    return this.service.setCommentPin(req.actor,key,parse(idSchema,id).toLowerCase(),false);
  }

  @ApiAdditionalResponse(409)
  @Put('comments/:commentId/reactions/:reaction')
  @UnscopedParams('commentId','reaction')
  @ApiResponse(commentResponseSchema)
  react(@Req() req:ActorRequest,@Param('issueKey') key:string,@ApiParam('commentId',idSchema) id:string,@ApiParam('reaction',commentReactionSchema) reaction:string,
    @ApiQuery(emptyInput) query:unknown,@ApiBody(emptyInput) body:unknown) {
    parse(emptyInput,query);
    parse(emptyInput,body);
    return this.service.setCommentReaction(req.actor,key,parse(idSchema,id).toLowerCase(),parse(commentReactionSchema,reaction),true);
  }

  @Delete('comments/:commentId/reactions/:reaction')
  @UnscopedParams('commentId','reaction')
  @ApiResponse(commentResponseSchema)
  unreact(@Req() req:ActorRequest,@Param('issueKey') key:string,@ApiParam('commentId',idSchema) id:string,@ApiParam('reaction',commentReactionSchema) reaction:string,
    @ApiQuery(emptyInput) query:unknown,@ApiBody(emptyInput) body:unknown) {
    parse(emptyInput,query);
    parse(emptyInput,body);
    return this.service.setCommentReaction(req.actor,key,parse(idSchema,id).toLowerCase(),parse(commentReactionSchema,reaction),false);
  }

  @Get('history')
  history(@Req() req: ActorRequest, @ApiQuery(pageSchema) query: unknown) {
    return this.service.history(req.actor,threadIssue(req),query);
  }

  @Get('activity')
  @ApiResponse(pageResultSchema(issueActivityItemSchema))
  activity(@Req() req: ActorRequest, @ApiQuery(issueActivityPageSchema) query: unknown) {
    return this.service.activity(req.actor,threadIssue(req),query);
  }

  @Get('watchers')
  @ApiResponse(watchResponse)
  watchers(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(emptyInput) query: unknown) {
    parse(emptyInput, query);
    return this.service.watchers(req.actor, key);
  }

  @Get('watchers/members')
  @Require('issue-extras.watchers.view', 'issueKey')
  @Header('Cache-Control', 'no-store')
  @ApiResponse(pageResultSchema(watcherPerson))
  watcherMembers(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(pageSchema) query: unknown) {
    return this.service.watcherMembers(req.actor, key, query);
  }

  @ApiAdditionalResponse(409)
  @Put('watchers/:watcherId')
  @Require('issue-extras.watchers.manage', 'issueKey')
  @UnscopedParams('watcherId')
  @ApiResponse(watchResponse)
  addWatcher(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('watcherId', idSchema) target: string,
    @ApiQuery(emptyInput) query: unknown, @ApiBody(emptyInput) input: unknown,
  ) {
    parse(emptyInput, query);
    parse(emptyInput, input);
    return this.service.setWatching(req.actor, key, true, parse(idSchema, target).toLowerCase());
  }

  @Delete('watchers/:watcherId')
  @Require('issue-extras.watchers.manage', 'issueKey')
  @UnscopedParams('watcherId')
  @ApiResponse(watchResponse)
  removeWatcher(
    @Req() req: ActorRequest, @Param('issueKey') key: string, @ApiParam('watcherId', idSchema) target: string,
    @ApiQuery(emptyInput) query: unknown, @ApiBody(emptyInput) input: unknown,
  ) {
    parse(emptyInput, query);
    parse(emptyInput, input);
    return this.service.setWatching(req.actor, key, false, parse(idSchema, target).toLowerCase());
  }

  @ApiAdditionalResponse(409)
  @Put('watchers')
  @ApiResponse(watchResponse)
  watch(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiBody(emptyInput) input: unknown) {
    parse(emptyInput, input);
    return this.service.setWatching(req.actor, key, true);
  }

  @Delete('watchers')
  @ApiResponse(watchResponse)
  unwatch(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiBody(emptyInput) input: unknown) {
    parse(emptyInput, input);
    return this.service.setWatching(req.actor, key, false);
  }
}
