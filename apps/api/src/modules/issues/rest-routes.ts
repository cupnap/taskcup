import {Delete,Get,Header,HttpCode,Inject,Post,Put,Req,Res} from '@nestjs/common';
import {taskcupPipeline, taskcupRecord,taskcupNumber,dateTimeCheck,checkDocument,documentToText,idSchema,issueTransitionSchema,pageSchema} from '@taskcup/shared';
import {z} from 'zod';
import type {Response} from 'express';
import {AccessService,ApiError,Database,parse,Require,UnscopedParams,type ActorRequest} from '../../core';
import {ApiBody,ApiDocumentBody,ApiRequestHeaders,ApiJsonValueBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {
  emptyRestQuery,restNotFound,restPage,restPageInput,restPageQuery,restPageSchema,restProjectRef,restRevision,RestProjectScopeErrors,RestV3,verifyRestRevision,
} from '../../core/rest-api';
import {restEntityRef,restExternalIds,resolveRestIds} from '../../core/rest-ids';
import {queryPage} from '../../core/pagination';
import {IssueActivity} from './activity';
import {IssueLinks} from './links';
import {requireLiveMutationToken} from '../../core/token-admission';
import {presentRestComments} from './rest-comment-view';
import {partitionIssueUpdate,restLinkUpdate,restLockedFields,restWatcherUpdate} from './rest-update';
import {IssueReader} from './reader';
import {RestIssueCreation} from './rest-bulk';
import {
  assignee,createdIssueSchema,publicIssueIds,readIssueQuery,restFieldName,restIssueCreateBody,restIssueEditBody,
  restIssueSchema,restIssueTransitionBody,restPerson,restPersonSchema,selectionFields,writeFields,
} from './rest-fields';
import {restMetaField,restMetaType,RestIssueMetadata,restProjectCreateMeta} from './rest-metadata';
import {IssueScopeErrors} from './scope';
import {Issues} from './service';
import {IssueStatusChanges} from './transition';

const editMeta = z.object({fields:taskcupRecord(z.string(),restMetaField)}).strict();
const changeItem = z.object({
  field:z.string(),fieldId:z.string(),fieldtype:z.enum(['jira','custom']),
  fromString:z.string().nullable(),toString:z.string().nullable(),
}).strict();
const changelog = z.object({
  id:idSchema,created:z.string().check(dateTimeCheck),author:restPersonSchema,items:changeItem.array(),
}).strict();
const transitionSchema = z.object({
  id:idSchema,name:z.string(),to:issueTransitionSchema.omit({screen:true}),
  hasScreen:z.boolean(),screen:issueTransitionSchema.shape.screen,
}).strict();
const transitionList = z.object({transitions:transitionSchema.array()}).strict();
const watchResponse = z.object({
  watchCount:taskcupNumber().int().nonnegative(),isWatching:z.boolean(),watchers:restPersonSchema.array(),nextPageToken:z.string().optional(),
}).strict();
const createMetaPage = {startAt:taskcupNumber().int().nonnegative(),total:taskcupNumber().int().nonnegative()};
const watcherQuery = z.object({accountId:idSchema.toLowerCase().optional()}).strict();
const deleteQuery = z.object({deleteSubtasks:z.enum(['true','false']).default('false')}).strict();
const emptyBody = emptyRestQuery.optional();
const initialComments = pageSchema.parse({});
const legacyCreateQuery = restPageQuery.extend({
  projectKeys:taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform<z.input<typeof restProjectRef>[]>(value=>value.split(','))).pipe(z.array(restProjectRef).max(100))).optional(),
  projectIds:taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform<z.input<typeof restEntityRef>[]>(value=>value.split(','))).pipe(z.array(restEntityRef).max(100))).optional(),
  issuetypeIds:taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform(value=>value.split(','))).pipe(z.array(idSchema.toLowerCase()).max(100))).optional(),
  issuetypeNames:taskcupPipeline(taskcupPipeline(z.string().min(1).max(8192).transform(value=>value.split(','))).pipe(z.array(z.string().trim().min(1).max(120)).max(100))).optional(),
  expand:z.literal('projects.issuetypes.fields').optional(),
}).strict();

function issueScope(req:ActorRequest) {
  const {issueId,projectId} = req.scope!;
  return {id:issueId!,projectId:projectId!};
}
function historyText(value:unknown) {
  if (value == null) return null;
  const document = checkDocument(value,{unbounded:true});
  return document.ok ? documentToText(document.document) : typeof value==='string' ? value : JSON.stringify(value) ?? null;
}
async function pageValues<T>(values:T[], {maxResults,nextPageToken}:z.output<typeof restPageQuery>, getKey:(value:T)=>string,
  context:string, db:Database) {
  const entries = JSON.stringify(values.map((value,position)=>({id:getKey(value),position,value})));
  const {items,nextCursor} = await queryPage<{id:string;position:number;value:T}>(db,{
    sql:'SELECT id,position,value FROM jsonb_to_recordset($1::jsonb) item(id text,position int,value jsonb)',
    values:[entries],cursorContext:context,
  },{limit:maxResults,cursor:nextPageToken},{keys:[{column:'position'}],id:{column:'id'}});
  return {...restPage({items:items.map(({value})=>value),nextCursor},maxResults),
    startAt:items[0]?.position ?? 0,total:values.length};
}

@RestV3('issue')
@IssueScopeErrors()
export class RestIssueController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueStatusChanges) private readonly transitions:IssueStatusChanges,
    @Inject(IssueLinks) private readonly links:IssueLinks,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(RestIssueCreation) private readonly creation:RestIssueCreation,
    @Inject(RestIssueMetadata) private readonly metadata:RestIssueMetadata,
  ) {}

  @Post()
  @Require('project.list')
  @RestProjectScopeErrors()
  @ApiResponse(createdIssueSchema)
  create(@Req() req:ActorRequest,@ApiDocumentBody(restIssueCreateBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    return this.creation.create(req.actor,parse(restIssueCreateBody,body));
  }

  @Get('createmeta')
  @Require('project.list')
  @ApiResponse(z.object({projects:restProjectCreateMeta.extend({
    issuetypes:restMetaType.extend({fields:taskcupRecord(z.string(),restMetaField).optional()}).array(),
  }).array(),nextPageToken:z.string().optional()}).strict())
  async createMeta(@Req() req:ActorRequest,@ApiQuery(legacyCreateQuery) query:unknown) {
    const input = parse(legacyCreateQuery,query);
    const requested = input.projectIds && await resolveRestIds(this.db.pool,'projects',input.projectIds);
    const projectIds = requested?.filter((id):id is string=>id!==null);
    const page = await this.metadata.projects(req.actor,{...input,projectIds},restPageInput(input));
    const ids = await restExternalIds(this.db.pool,'projects',page.items.map(({id})=>id));
    const projects = [];
    for (const project of page.items) {
      if (!input.expand) {
        projects.push({...project,id:ids.get(project.id)!});
        continue;
      }
      const issuetypes = [];
      for (const type of project.issuetypes) {
        const fields = await this.metadata.fields(req.actor,project.id,type.id,'create');
        issuetypes.push({...type,fields:Object.fromEntries(fields.map(field=>[field.fieldId,field]))});
      }
      projects.push({...project,id:ids.get(project.id)!,issuetypes});
    }
    return {projects,...(page.nextCursor && {nextPageToken:page.nextCursor})};
  }

  @Get('createmeta/:projectIdOrKey/issuetypes')
  @Require('issue.create','projectIdOrKey')
  @RestProjectScopeErrors()
  @ApiResponse(restPageSchema(restMetaType).omit({values:true}).extend({...createMetaPage,issueTypes:restMetaType.array()}))
  async createTypes(@Req() req:ActorRequest,@ApiQuery(restPageQuery) query:unknown) {
    const input = parse(restPageQuery,query);
    const projectId = req.scope!.projectId!;
    const {values,...page} = await pageValues(await this.metadata.types(projectId),input,type=>type.id,'rest-create-types:'+projectId,this.db);
    return {...page,issueTypes:values};
  }

  @Get('createmeta/:projectIdOrKey/issuetypes/:issueTypeId')
  @Require('issue.create','projectIdOrKey')
  @UnscopedParams('issueTypeId')
  @RestProjectScopeErrors()
  @ApiResponse(restPageSchema(restMetaField).omit({values:true}).extend({...createMetaPage,fields:restMetaField.array()}))
  async createFields(@Req() req:ActorRequest,@ApiParam('issueTypeId',idSchema) issueTypeId:unknown,@ApiQuery(restPageQuery) query:unknown) {
    const input = parse(restPageQuery,query);
    const typeId = parse(idSchema.toLowerCase(),issueTypeId);
    const projectId = req.scope!.projectId!;
    const fields = await this.metadata.fields(req.actor,projectId,typeId,'create');
    const {values,...page} = await pageValues(fields,input,field=>field.fieldId,'rest-create-fields:'+projectId+':'+typeId,this.db);
    return {...page,fields:values};
  }

  @Get(':issueIdOrKey')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(restIssueSchema)
  async read(@Req() req:ActorRequest,@ApiQuery(readIssueQuery) query:unknown,@Res({passthrough:true}) res:Response) {
    const input = parse(readIssueQuery,query);
    const target = issueScope(req);
    const fields = input.fields ?? ['*all'];
    const comment = !fields.includes('-comment') && (fields.includes('comment') || fields.includes('*all') ||
      fields.every(field=>field.startsWith('-')));
    if (!comment && !input.expand?.length && !input.properties?.length && !fields.some(field=>field==='issuelinks' || field==='*all')) {
      const found = await this.reader.detail(req.actor,target,undefined,true);
      res.setHeader('ETag', '"'+found.updatedAt+'"');
      const [issue] = await publicIssueIds(this.db.pool,[selectionFields(found,input.fields)]);
      if (!issue) throw restNotFound();
      return issue;
    }
    const {item,comments,updatedAt} = await this.db.transaction(async ({client})=>{
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const detail = await this.reader.detail(req.actor,target,client,true);
      const issue = selectionFields(detail,input.fields);
      const comments = comment
        ? await this.activity.comments(req.actor,target,{...initialComments,order:'oldest'},true,client)
        : undefined;
      const requested = comments ? {...issue,fields:{...issue.fields,comment:null}} : issue;
      const [item] = await this.metadata.enrich([requested],{...input,fields},client,req.actor);
      return {item:item!,comments,updatedAt:detail.updatedAt};
    });
    res.setHeader('ETag', '"'+updatedAt+'"');
    const [issue] = await publicIssueIds(this.db.pool,[item]);
    if (!issue) throw restNotFound();
    if (comments) issue.fields.comment = {comments:await presentRestComments(this.db.pool,comments.items),
      startAt:0,maxResults:initialComments.limit,total:comments.total};
    return issue;
  }

  @Get(':issueIdOrKey/editmeta')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(editMeta)
  async editMeta(@Req() req:ActorRequest,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const issue = await this.reader.findReadable(req.actor,issueScope(req));
    const fields = issue.archivedAt ? [] : await this.metadata.fields(req.actor,issue.projectId,issue.typeId,'edit',issue.id);
    return {fields:Object.fromEntries(fields.map(field=>[field.fieldId,field]))};
  }

  @Put(':issueIdOrKey')
  @ApiRequestHeaders({'If-Match':restRevision})
  @Require('issue.edit','issueIdOrKey')
  @HttpCode(204)
  edit(@Req() req:ActorRequest,@ApiDocumentBody(restIssueEditBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    return this.update(req,parse(restIssueEditBody,body));
  }

  @Put(':issueIdOrKey/assignee')
  @Require('issue.assign','issueIdOrKey')
  @HttpCode(204)
  async assign(@Req() req:ActorRequest,@ApiBody(assignee) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const {accountId} = parse(assignee,body);
    const {id,projectId} = issueScope(req);
    await this.issues.update(req.actor,{id},{assigneeId:accountId},{projectId});
  }

  @Get(':issueIdOrKey/transitions')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(transitionList)
  async availableTransitions(@Req() req:ActorRequest,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const issue = await this.reader.findReadable(req.actor,issueScope(req));
    const available = issue.archivedAt ? [] : await this.transitions.forRestIssue(req.actor,{id:issue.id});
    return {transitions:available.map(({screen,transitionName,requiredFields:_required,...to})=>({
      id:to.id,name:transitionName ?? to.name,to,hasScreen:Boolean(screen),screen,
    }))};
  }

  @Post(':issueIdOrKey/transitions')
  @ApiRequestHeaders({'If-Match':restRevision})
  @Require('issue.transition','issueIdOrKey')
  @HttpCode(204)
  transition(@Req() req:ActorRequest,@ApiDocumentBody(restIssueTransitionBody) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    const input = parse(restIssueTransitionBody,body);
    return this.update(req,input,input.transition.id);
  }

  @Delete(':issueIdOrKey')
  @ApiRequestHeaders({'If-Match':restRevision})
  @Require('issue.delete','issueIdOrKey')
  @HttpCode(204)
  async remove(@Req() req:ActorRequest,@ApiQuery(deleteQuery) query:unknown) {
    const {deleteSubtasks} = parse(deleteQuery,query);
    const {id,projectId} = issueScope(req);
    const match = parse(restRevision,req.get('If-Match'));
    const issue = match && await this.reader.find(req.actor,{id});
    if (issue) verifyRestRevision(match,issue.updatedAt);
    await this.issues.remove(req.actor,{id},{projectId,deleteSubtasks:deleteSubtasks==='true',updatedAt:issue ? issue.updatedAt : undefined});
  }

  @Get(':issueIdOrKey/changelog')
  @Require('issue.view','issueIdOrKey')
  @ApiResponse(restPageSchema(changelog))
  async changelog(@Req() req:ActorRequest,@ApiQuery(restPageQuery) query:unknown) {
    const input = parse(restPageQuery,query);
    const {items,nextCursor} = await this.activity.history(req.actor,issueScope(req),restPageInput(input),true);
    return restPage({nextCursor,items:items.map(entry=>{
      const custom = entry.field.startsWith('customFields.');
      const fieldId = restFieldName(custom ? entry.field.slice(13) : entry.field);
      return {id:entry.id,created:entry.createdAt,author:restPerson(entry.actor),items:[{
        field:entry.display?.fieldName ?? fieldId,fieldId,fieldtype:custom ? 'custom' : 'jira',
        fromString:entry.display?.beforeText ?? historyText(entry.before),toString:entry.display?.afterText ?? historyText(entry.after),
      }]};
    })},input.maxResults);
  }

  @Get(':issueIdOrKey/watchers')
  @Require('issue.view','issueIdOrKey')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(watchResponse)
  async watchers(@Req() req:ActorRequest,@ApiQuery(restPageQuery) query:unknown) {
    const input = parse(restPageQuery,query);
    const {id,projectId} = issueScope(req);
    const {watching,count} = await this.activity.watchers(req.actor,{id});
    const page = await this.access.can(req.actor,'issue-extras.watchers.view',{projectId,issueId:id},undefined,'read')
      ? await this.activity.watcherMembers(req.actor,{id},restPageInput(input)) : {items:[],nextCursor:null};
    return {isWatching:watching,watchCount:count,watchers:page.items.map(restPerson),
      ...(page.nextCursor && {nextPageToken:page.nextCursor})};
  }

  @Post(':issueIdOrKey/watchers')
  @Require('issue.view','issueIdOrKey')
  @HttpCode(204)
  watch(@Req() req:ActorRequest,@ApiJsonValueBody(idSchema.optional()) body:unknown,@ApiQuery(emptyRestQuery) query:unknown) {
    parse(emptyRestQuery,query);
    return this.setWatching(req,true,parse(idSchema.toLowerCase().optional(),body));
  }

  @Delete(':issueIdOrKey/watchers')
  @Require('issue.view','issueIdOrKey')
  @HttpCode(204)
  unwatch(@Req() req:ActorRequest,@ApiBody(emptyBody) body:unknown,@ApiQuery(watcherQuery) query:unknown) {
    parse(emptyBody,body);
    return this.setWatching(req,false,parse(watcherQuery,query).accountId);
  }

  private async update(req:ActorRequest,input:z.output<typeof restIssueEditBody>,statusId?:string) {
    const {id,projectId} = issueScope(req);
    const {ordinary,collections,watchers,links} = partitionIssueUpdate(input);
    const match = parse(restRevision,req.get('If-Match'));
    await this.db.transaction(async tx=>{
      const {client} = tx;
      const issue = await this.reader.find(req.actor,{id},client);
      if (issue.projectId !== projectId) throw restNotFound();
      verifyRestRevision(match,issue.updatedAt);
      if (statusId && issue.statusId===statusId) throw new ApiError(409,'ISSUE_TRANSITION_UNAVAILABLE','This transition is unavailable');
      const patch = await writeFields(ordinary,req.actor,this.reader,client,projectId);
      const fields = Object.fromEntries(Object.entries({...patch,statusId}).filter(([,value])=>value!==undefined));
      const edits = Object.keys(fields).length > 0 || collections.size > 0;
      if (!(edits || watchers || links)) throw new ApiError(400,'INVALID_INPUT','Provide at least one field to update');
      if (edits) await this.issues.update(req.actor,{id},fields,{
        projectId,omitDetails:true,lockPermissions:Boolean(watchers || links),
        expectedRevision:match ? {updatedAt:issue.updatedAt} : undefined,
        resolveLockedFields:patch.description !== undefined || collections.size ? (tx,current)=>
          restLockedFields(tx,req.actor,current,this.issues,collections,patch.description!==undefined) : undefined,
      });
      if (watchers) await restWatcherUpdate(tx,req.actor,{id,projectId},this.activity,watchers);
      if (links) {
        const current = await this.reader.find(req.actor,{id},client,true);
        if (current.projectId !== projectId) throw restNotFound();
        await requireLiveMutationToken(client,req.actor,projectId);
        await restLinkUpdate(tx,req.actor,current,this.reader,this.links,links);
      }
    });
  }

  private async setWatching(req:ActorRequest,watching:boolean,accountId?:string) {
    const {id,projectId} = issueScope(req);
    await this.activity.setWatching(req.actor,{id,projectId},watching,accountId===req.actor.id ? undefined : accountId,projectId);
  }
}
