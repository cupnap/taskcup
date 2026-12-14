import {Delete, Get, HttpCode, Inject, Post, Put, Req, Res} from '@nestjs/common';
import {taskcupNumber,entityPropertyKeySchema, entityPropertyResponseSchema, entityPropertyValueSchema,
  issueCommentTextSchema, pageSchema, richTextSchema, type IssueComment} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {ApiError,Database,notFound,parse, ReadOnly, Require, UnscopedParams, type ActorRequest} from '../../core';
import {activityPropertiesInput, activityPropertyKeys, activityPropertyLinks, activityPropertyNames, putActivityProperty,
  readActivityProperty, removeActivityProperty} from '../../core/activity-properties';
import {restVisibilityInput} from '../../core/activity-audience';
import {ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiRequestHeaders, ApiJsonValueBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {restEntityRef,restExternalIds,restInternalId,resolveRestIds} from '../../core/rest-ids';
import {emptyRestQuery, jiraPage, jiraPageQuery, restRevision, RestV3, verifyRestRevision} from '../../core/rest-api';
import {IssueActivity} from './activity';
import {presentRestComments,restCommentPageSchema,restCommentSchema,restCommentVisibility} from './rest-comment-view';
import {commentWriteBudget} from './comment-quota';
import {IssueScopeErrors} from './scope';

const input = z.object({
  body:richTextSchema(issueCommentTextSchema), visibility:restVisibilityInput.nullable().optional(),
  properties:activityPropertiesInput.optional(),
}).strict();

const editInput = input.extend({version:taskcupNumber().int().positive().optional()});
const uuid = restEntityRef;
const pageQuery = jiraPageQuery.extend({
  cursor:pageSchema.shape.cursor,
  orderBy:z.enum(['created','-created','+created']).optional(),
}).strict();
const commentPage = restCommentPageSchema.extend({nextCursor:z.string().nullable(),nextPageToken:z.string().optional()});
const relatedId = (req:ActorRequest) => ({id:req.scope!.issueId!});
const relatedIssue = (req:ActorRequest) => ({id:req.scope!.issueId!,projectId:req.scope!.projectId!});

async function presentComment(db:Database,entry:IssueComment) {
  const [comment] = await presentRestComments(db.pool,[entry]);
  if (!comment) throw new ApiError(404,'NOT_FOUND','Comment not found');
  return comment;
}

@RestV3('issue/:issueIdOrKey/comment')
@Require('issue.view','issueIdOrKey')
@IssueScopeErrors()
export class RestCommentsController {
  constructor(@Inject(IssueActivity) private readonly activity:IssueActivity, @Inject(Database) private readonly db:Database) {}

  @Get()
  @ApiResponse(commentPage)
  async list(@Req() req:ActorRequest, @ApiQuery(pageQuery) raw:unknown) {
    const input = parse(pageQuery,raw);
    const {items,startAt,maxResults,nextCursor,total} = await jiraPage(this.db,req,input,({count,...page}) =>
      this.activity.comments(req.actor,relatedIssue(req),{...page,order:input.orderBy === '-created' ? 'newest' : 'oldest'},count));
    return {comments:await presentRestComments(this.db.pool,items),startAt,maxResults,nextCursor,total:total!,...(nextCursor && {nextPageToken:nextCursor})};
  }

  @Get(':restCommentId')
  @UnscopedParams('restCommentId')
  @ApiResponse(restCommentSchema)
  async detail(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    return presentComment(this.db,await this.activity.comment(req.actor,relatedId(req),await restInternalId(this.db.pool,'issue_comments',rawId)));
  }

  @Post()
  @Require('issue.comment','issueIdOrKey')
  @ApiResponse(restCommentSchema)
  async create(@Req() req:ActorRequest, @ApiDocumentBody(input) raw:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {body,visibility,properties} = parse(input,raw);
    const audience = await restCommentVisibility(this.db.pool,visibility,properties);
    return presentComment(this.db,await this.activity.addComment(req.actor,relatedId(req),{body,...(audience && {visibility:audience})},undefined,{properties}));
  }

  @Put(':restCommentId')
  @commentWriteBudget('restCommentId',true)
  @ApiRequestHeaders({'If-Match':restRevision})
  @UnscopedParams('restCommentId')
  @ApiResponse(restCommentSchema)
  async edit(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown,
    @ApiDocumentBody(editInput) raw:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {body,visibility,properties,version} = parse(editInput,raw);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    const expected = await this.expectedVersion(req,id);
    const audience = await restCommentVisibility(this.db.pool,visibility,properties);
    return presentComment(this.db,await this.activity.editRestComment(req.actor,relatedId(req),
      id,body,audience,{properties},version ?? expected));
  }

  @Delete(':restCommentId')
  @commentWriteBudget('restCommentId',true)
  @ApiRequestHeaders({'If-Match':restRevision})
  @UnscopedParams('restCommentId')
  @HttpCode(204)
  async remove(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    return this.activity.removeComment(req.actor,relatedId(req),id,true,await this.expectedVersion(req,id));
  }

  private async expectedVersion(req: ActorRequest,id:string) {
    const expected = parse(restRevision,req.get('If-Match'));
    if (!expected) return;
    const {version} = await this.activity.comment(req.actor,relatedId(req),id);
    verifyRestRevision(expected,version);
    return version;
  }
}

const bulkInput = z.object({ids:z.array(uuid).min(1).max(1000)}).strict();
const bulkPage = z.object({
  values:restCommentSchema.array(), startAt:z.literal(0), maxResults:z.literal(1000), total:taskcupNumber().int().nonnegative(), isLast:z.literal(true),
});

@RestV3('comment')
@IssueScopeErrors()
@Require('project.list')
export class RestCommentPropertiesController {
  constructor(@Inject(IssueActivity) private readonly activity:IssueActivity, @Inject(Database) private readonly db:Database) {}

  @Post('list')
  @ReadOnly()
  @HttpCode(200)
  @ApiResponse(bulkPage)
  async bulkList(@Req() req:ActorRequest, @ApiBody(bulkInput) raw:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {ids} = parse(bulkInput,raw);
    const internal = (await resolveRestIds(this.db.pool,'issue_comments',ids)).filter((id):id is string=>id!==null);
    const values = await presentRestComments(this.db.pool,await this.activity.commentsByIds(req.actor,internal));
    return {values,startAt:0,maxResults:1000,total:values.length,isLast:true};
  }

  @Get(':restCommentId/properties')
  @UnscopedParams('restCommentId')
  @ApiResponse(activityPropertyKeys)
  async keys(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    const keys = await this.activity.commentProperties(req.actor,id,false,client=>activityPropertyNames(client,'issue_comments',id));
    const external = (await restExternalIds(this.db.pool,'issue_comments',[id])).get(id);
    if (!external) throw notFound();
    return activityPropertyLinks(keys,'/rest/api/3/comment/' + external + '/properties');
  }

  @Get(':restCommentId/properties/:propertyKey')
  @UnscopedParams('restCommentId','propertyKey')
  @ApiResponse(entityPropertyResponseSchema)
  async detail(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown,
    @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    return this.activity.commentProperties(req.actor,id,false,client => readActivityProperty(client,'issue_comments',id,key));
  }

  @Put(':restCommentId/properties/:propertyKey')
  @UnscopedParams('restCommentId','propertyKey')
  @ApiAdditionalResponse({status:201,schema:entityPropertyResponseSchema})
  @ApiResponse(entityPropertyResponseSchema)
  async put(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown,
    @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown, @ApiJsonValueBody(entityPropertyValueSchema) rawValue:unknown,
    @ApiQuery(emptyRestQuery) query:unknown, @Res({passthrough:true}) res:Response) {
    parse(emptyRestQuery,query);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    const value = parse(entityPropertyValueSchema,rawValue);
    const {status,property} = await this.activity.commentProperties(req.actor,id,true,client => putActivityProperty(client,'issue_comments',id,key,value));
    res.status(status);
    return property;
  }

  @Delete(':restCommentId/properties/:propertyKey')
  @UnscopedParams('restCommentId','propertyKey')
  @HttpCode(204)
  async remove(@Req() req:ActorRequest, @ApiParam('restCommentId',uuid) rawId:unknown,
    @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await restInternalId(this.db.pool,'issue_comments',rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    return this.activity.commentProperties(req.actor,id,true,client => removeActivityProperty(client,'issue_comments',id,key));
  }
}
