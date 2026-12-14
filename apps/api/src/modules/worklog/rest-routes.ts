import {Delete, Get, HttpCode, Inject, Post, Put, Req, Res} from '@nestjs/common';
import {taskcupPipeline, taskcupNumber, taskcupCoercedNumber,
  dateTimeCheck, createWorklogSchema, entityPropertyKeySchema, entityPropertyResponseSchema, entityPropertyValueSchema, idSchema,
  documentToAdf, pageSchema, plainTextDocument, richDocumentSchema, richTextSchema, worklogDurationSchema, worklogMaxSeconds,
  worklogSchema, type Worklog, type WorklogAdjustment,
} from '@taskcup/shared';
import type {Response} from 'express';
import {z} from 'zod';
import {ApiError, Database, notFound, parse, ReadOnly, Require, UnscopedParams, type ActorRequest} from '../../core';
import {restActivityVisibility, restVisibilityInput, restVisibilityResponse} from '../../core/activity-audience';
import {activityPropertiesInput, activityPropertyKeys, activityPropertyLinks, activityPropertyNames, putActivityProperty,
  readActivityProperty, removeActivityProperty} from '../../core/activity-properties';
import {ApiAdditionalResponse, ApiBody, ApiDocumentBody, ApiJsonValueBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {restEntityRef,restExternalIds,restId,restInternalId,resolveRestIds} from '../../core/rest-ids';
import {emptyRestQuery, jiraPage, jiraPageQuery, RestV3} from '../../core/rest-api';
import {IssueScopeErrors} from '../issues';
import {Worklogs} from './entries';

const input = z.object({
  started:createWorklogSchema.shape.startedAt,
  timeSpent:worklogDurationSchema.optional(),
  timeSpentSeconds:taskcupNumber().int().positive().max(worklogMaxSeconds).optional(),
  comment:richTextSchema(worklogSchema.shape.comment).nullable().optional(),
  visibility:restVisibilityInput.nullable().optional(),
  properties:activityPropertiesInput.optional(),
}).strict();
const create = input.refine(item => item.timeSpentSeconds !== undefined || item.timeSpent !== undefined, 'Supply timeSpent or timeSpentSeconds');
const edit = input.partial().refine(item => Object.keys(item).length > 0, 'Supply at least one change');

const adjustmentQuery = z.object({
  adjustEstimate:z.enum(['auto','leave','new','manual']).optional(),
  newEstimate:worklogDurationSchema.optional(),
  reduceBy:worklogDurationSchema.optional(),
  increaseBy:worklogDurationSchema.optional(),
}).strict();

function adjustment(raw:unknown, operation:'create'|'edit'|'delete'):WorklogAdjustment | undefined {
  const {adjustEstimate,newEstimate,reduceBy,increaseBy} = parse(adjustmentQuery,raw);
  switch (adjustEstimate) {
    case undefined:return undefined;
    case 'auto':return {mode:'auto'};
    case 'leave':return {mode:'leave'};
    case 'new':
      if (newEstimate === undefined) throw new ApiError(400,'INVALID_INPUT','Supply newEstimate');
      return {mode:'set',seconds:newEstimate};
    case 'manual': {
      const seconds = operation === 'create' ? reduceBy : increaseBy;
      if (operation === 'edit' || seconds === undefined)
        throw new ApiError(400,'INVALID_INPUT','Supply the estimate adjustment for this operation');
      return {mode:'manual',seconds};
    }
  }
}

const uuid = restEntityRef;
const epoch = taskcupPipeline(z.string().regex(/^\d{1,15}$/).pipe(taskcupCoercedNumber<string>().int().nonnegative())).optional();
const pageQuery = jiraPageQuery.extend({
  cursor:pageSchema.shape.cursor,
  startedAfter:epoch, startedBefore:epoch,
}).strict();
const user = z.object({accountId:idSchema,displayName:z.string()});
const item = z.object({
  id:restId, issueId:restId, self:z.string(), author:user, updateAuthor:user,
  created:z.string().check(dateTimeCheck), updated:z.string().check(dateTimeCheck), started:z.string().check(dateTimeCheck),
  timeSpentSeconds:taskcupNumber().int().positive(), timeSpent:z.string(), comment:richDocumentSchema.optional(),
  visibility:restVisibilityResponse.optional(),
});
const worklogPage = z.object({
  worklogs:item.array(), startAt:taskcupNumber().int().nonnegative(), maxResults:taskcupNumber().int().positive(), nextCursor:z.string().nullable(), total:taskcupNumber().int().nonnegative(),
});
const selector = (req:ActorRequest) => ({id:req.scope!.issueId!});
const worklogPath = (issueId:string, id:string) => '/rest/api/3/issue/' + issueId + '/worklog/' + id;

function present(entry:Worklog,ids:ReadonlyMap<string,string>,issues:ReadonlyMap<string,string>) {
  const user = ({id,name}:Worklog['author']) => ({accountId:id,displayName:name});
  const {id:internalId,issueId:internalIssue,createdAt,updatedAt,startedAt,seconds,comment,commentDocument} = entry;
  const id = ids.get(internalId)!;
  const issueId = issues.get(internalIssue)!;
  const duration = [Math.floor(seconds/3600) && Math.floor(seconds/3600) + 'h',
    Math.floor(seconds%3600/60) && Math.floor(seconds%3600/60) + 'm', seconds%60 && seconds%60 + 's'].filter(Boolean).join(' ');
  return {
    id,issueId,self:worklogPath(issueId,id), author:user(entry.author),updateAuthor:user(entry.editor ?? entry.author),
    created:createdAt,updated:updatedAt,started:startedAt,timeSpentSeconds:seconds,timeSpent:duration,
    comment:commentDocument ? documentToAdf(commentDocument) : comment ? plainTextDocument(comment) : undefined, visibility:restActivityVisibility(entry.visibility),
  };
}

async function presentEntries(db:Database,entries:Worklog[]) {
  const [ids,issues] = await Promise.all([
    restExternalIds(db.pool,'worklog_entries',entries.map(({id})=>id)),
    restExternalIds(db.pool,'issues',entries.map(({issueId})=>issueId)),
  ]);
  return entries.filter(({id})=>ids.has(id)).map(entry=>present(entry,ids,issues));
}

async function presentEntry(db:Database,entry:Worklog) {
  const [item] = await presentEntries(db,[entry]);
  if (!item) throw new ApiError(404,'NOT_FOUND','Worklog not found');
  return item;
}

function documentParts(value:z.infer<typeof input>['comment']) {
  return {
    comment:value === undefined ? undefined : typeof value === 'string' ? value : '',
    document:value === undefined ? undefined : typeof value === 'object' ? value : null,
  };
}

@RestV3('issue/:issueIdOrKey/worklog')
@Require('issue.view','issueIdOrKey')
@IssueScopeErrors()
export class RestWorklogsController {
  constructor(@Inject(Worklogs) private readonly worklogs:Worklogs, @Inject(Database) private readonly db:Database) {}

  @Get()
  @ApiResponse(worklogPage)
  async list(@Req() req:ActorRequest, @ApiQuery(pageQuery) raw:unknown) {
    const input = parse(pageQuery,raw);
    const {startedAfter,startedBefore} = input;
    if (startedAfter !== undefined && startedBefore !== undefined && startedAfter > startedBefore)
      throw new ApiError(400,'INVALID_INPUT','startedAfter must come before startedBefore');
    const {items,startAt,maxResults,nextCursor,total} = await jiraPage(this.db,req,input,page =>
      this.worklogs.list(req.actor,selector(req),page,'created',{after:startedAfter,before:startedBefore}));
    return {worklogs:await presentEntries(this.db,items),startAt,maxResults,nextCursor,total:total!};
  }

  @Get(':worklogId')
  @UnscopedParams('worklogId')
  @ApiResponse(item)
  async detail(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    return presentEntry(this.db,await this.worklogs.detail(req.actor,selector(req),await this.resolve(rawId),false));
  }

  @Post()
  @Require('worklog.add','issueIdOrKey')
  @ApiResponse(item)
  async add(@Req() req:ActorRequest, @ApiDocumentBody(create) raw:unknown, @ApiQuery(adjustmentQuery) query:unknown) {
    const adjustmentValue = adjustment(query,'create');
    const {started,timeSpent,timeSpentSeconds,comment,visibility,properties} = parse(create,raw);
    const parts = documentParts(comment);
    const entry = await this.worklogs.add(req.actor,selector(req),{
      startedAt:started, seconds:(timeSpentSeconds ?? timeSpent)!, comment:parts.comment ?? '', visibility:null, adjustment:adjustmentValue,
    }, {visibility,properties,document:parts.document});
    return presentEntry(this.db,entry);
  }

  @Put(':worklogId')
  @UnscopedParams('worklogId')
  @ApiResponse(item)
  async edit(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown,
    @ApiDocumentBody(edit) raw:unknown, @ApiQuery(adjustmentQuery) query:unknown) {
    const adjustmentValue = adjustment(query,'edit');
    const {started,timeSpent,timeSpentSeconds,comment,visibility,properties} = parse(edit,raw);
    const parts = documentParts(comment);
    const entry = await this.worklogs.edit(req.actor,selector(req),await this.resolve(rawId),{
      startedAt:started, seconds:timeSpentSeconds ?? timeSpent, comment:parts.comment,
      adjustment: adjustmentValue?.mode === 'manual' ? undefined : adjustmentValue,
    }, {visibility,properties,document:parts.document});
    return presentEntry(this.db,entry);
  }

  @Delete(':worklogId')
  @UnscopedParams('worklogId')
  @HttpCode(204)
  async remove(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown, @ApiQuery(adjustmentQuery) query:unknown) {
    return this.worklogs.remove(req.actor,selector(req),await this.resolve(rawId),adjustment(query,'delete'),true);
  }

  @Get(':worklogId/properties')
  @UnscopedParams('worklogId')
  @ApiResponse(activityPropertyKeys)
  async propertyKeys(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await this.resolve(rawId);
    const issue = selector(req);
    const keys = await this.worklogs.properties(req.actor,issue,id,false,client=>activityPropertyNames(client,'worklog_entries',id));
    const [issues,worklogs] = await Promise.all([
      restExternalIds(this.db.pool,'issues',[issue.id]),
      restExternalIds(this.db.pool,'worklog_entries',[id]),
    ]);
    const issueId = issues.get(issue.id), worklogId = worklogs.get(id);
    if (!issueId || !worklogId) throw notFound();
    return activityPropertyLinks(keys,worklogPath(issueId,worklogId) + '/properties');
  }

  @Get(':worklogId/properties/:propertyKey')
  @UnscopedParams('worklogId','propertyKey')
  @ApiResponse(entityPropertyResponseSchema)
  async property(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown,
    @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await this.resolve(rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    return this.worklogs.properties(req.actor,selector(req),id,false,client => readActivityProperty(client,'worklog_entries',id,key));
  }

  @Put(':worklogId/properties/:propertyKey')
  @UnscopedParams('worklogId','propertyKey')
  @ApiAdditionalResponse({status:201,schema:entityPropertyResponseSchema})
  @ApiResponse(entityPropertyResponseSchema)
  async putProperty(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown, @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown,
    @ApiJsonValueBody(entityPropertyValueSchema) rawValue:unknown, @ApiQuery(emptyRestQuery) query:unknown, @Res({passthrough:true}) res:Response) {
    parse(emptyRestQuery,query);
    const id = await this.resolve(rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    const value = parse(entityPropertyValueSchema,rawValue);
    const {status,property} = await this.worklogs.properties(req.actor,selector(req),id,true,client =>
      putActivityProperty(client,'worklog_entries',id,key,value));
    res.status(status);
    return property;
  }

  @Delete(':worklogId/properties/:propertyKey')
  @UnscopedParams('worklogId','propertyKey')
  @HttpCode(204)
  async removeProperty(@Req() req:ActorRequest, @ApiParam('worklogId',uuid) rawId:unknown,
    @ApiParam('propertyKey',entityPropertyKeySchema) rawKey:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const id = await this.resolve(rawId);
    const key = parse(entityPropertyKeySchema,rawKey);
    return this.worklogs.properties(req.actor,selector(req),id,true,client => removeActivityProperty(client,'worklog_entries',id,key));
  }

  private resolve(rawId:unknown) {
    return restInternalId(this.db.pool,'worklog_entries',rawId);
  }
}

const bulkInput = z.object({ids:z.array(uuid).min(1).max(1000)}).strict();

@RestV3('worklog')
@Require('project.list')
export class RestWorklogDirectoryController {
  constructor(@Inject(Worklogs) private readonly worklogs:Worklogs,@Inject(Database) private readonly db:Database) {}

  @Post('list')
  @ReadOnly()
  @HttpCode(200)
  @ApiResponse(item.array())
  async bulkList(@Req() req:ActorRequest, @ApiBody(bulkInput) raw:unknown, @ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {ids} = parse(bulkInput,raw);
    const internal = (await resolveRestIds(this.db.pool,'worklog_entries',ids)).filter((id):id is string=>id!==null);
    return presentEntries(this.db,await this.worklogs.entriesByIds(req.actor,internal));
  }
}
