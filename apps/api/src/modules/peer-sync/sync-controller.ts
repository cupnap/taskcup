import {Controller,Delete,Get,Header,HttpCode,Inject,Patch,Post,Put,Req,Res,UploadedFile,UseGuards,UseInterceptors} from '@nestjs/common';
import type {Response} from 'express';
import {rm} from 'node:fs/promises';
import {taskcupPipeline, taskcupUnion,taskcupNumber,
  dateTimeCheck,preciseDateTimeCheck, urlCheck, createIssueSchema,createWorklogSchema,idSchema,issueAttachmentPageSchema,issueKeySchema,pageResultSchema,pageSchema,peerSiteDeleteSchema,peerSyncBinding,peerSyncBindingInput,
  peerSyncCardBinding,peerSyncCardBindingInput,
  peerSyncConfig,peerSyncConfigInput,peerSyncConfigResult,peerSyncLocalField,searchPageSchema,issueCommentTextSchema,
} from '@taskcup/shared';
import {z} from 'zod';
import {ApiError,parse,ReadOnly,Require,SessionOnly,UnscopedParams,type ActorRequest,type Transaction} from '../../core';
import {FixedReadQuota} from '../../core/api-admission';
import {ApiAdditionalResponse,ApiBody,ApiDocumentBody,ApiRequestHeaders,ApiParam,ApiQuery,ApiResponse,ApiUpload} from '../../core/api-schema';
import {lockIssueConfiguration,lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {requireLiveMutationToken} from '../../core/token-admission';
import {AttachmentUploadInterceptor,IssueActivity,IssueAttachmentAccess,IssueAttachments,IssueScopeErrors,Issues,type StagedUpload} from '../issues';
import {Worklogs} from '../worklog';
import {attributeAuthor,peerAuthorSchema} from './attribution';
import {peerChangesQuery,peerChangesResult,taskcupChanges} from './changes-feed';
import {clusterSigningKey} from '../../core/pagination';
import {copyReceipt,moderationRequest,moderationResult,witnessedModeration} from './comment-moderation';
import {commentsWithOrigins,receiveComment} from './comment-origins';
import {itemOrigin,receiveItem} from './item-origins';
import {checkUnconfirmedExport,legacyWritesByCaller} from './legacy-exports';
import {cutoverRevisionsSchema,fieldRevisionsSchema,fieldVersionsSchema,coreVersionFields,peerTimestamp,peerVersionField,taskcupFieldRevisions,taskcupWriteVersion} from './field-versions';
import {itemVersions,itemVersionsSchema} from './item-versions';
import {mappedValuesSchema,readTaskcupMapped} from './mapped-fields';
import {PeerBindings} from './bindings';
import {JiraOAuth} from './jira-oauth';
import {managePeerSites} from './sites';
import {itemSourcesSchema,taskcupPeerAttachmentSchema,taskcupPeerCommentSchema,taskcupPeerWorklogSchema} from './remote';
import {PeerSyncStore,notFound} from './sync-store';
import {applyTaskcupFields,taskcupFieldsInput} from './taskcup-fields';

const empty=z.object({}).strict();
const forVersion=z.object({version:peerSyncConfig.shape.version}).strict();
const redirect=z.object({url:z.string().check(urlCheck)});
const callbackInput=z.object({
  state:z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  code:z.string().min(1).max(4096).regex(/^[\x21-\x7e]+$/).optional(),
  error:z.string().max(128).optional(),
  error_description:z.string().max(2048).optional(),
}).strict().refine(reply=>Boolean(reply.code)!==Boolean(reply.error));
const peerData=z.object({
  id:idSchema,key:issueKeySchema,title:z.string(),description:z.string(),descriptionVersion:taskcupNumber().int(),
  labels:z.array(z.string()),dueDate:z.string().date().nullable(),priorityId:idSchema,statusId:idSchema,
  createdAt:z.string().check(dateTimeCheck),updatedAt:z.string().check(dateTimeCheck),
  archived:z.boolean().optional(),archivedAt:z.string().check(dateTimeCheck).optional(),
  itemVersions:itemVersionsSchema,mapped:mappedValuesSchema.optional(),statusName:z.string(),reporterName:z.string(),
  projectId:idSchema,writeVersion:peerTimestamp,
});
const commentReceipt=z.object({id:idSchema});
const sourceIdentity=taskcupPipeline(idSchema.transform(id=>id.toLowerCase())).describe('ID of the original item across the connected sites');
const sourceId=sourceIdentity.optional();
const redactionTime=peerTimestamp.refine(value=>Date.parse(value)<=Date.now()+5*60_000);
const commentInput=z.object({body:issueCommentTextSchema,author:peerAuthorSchema.optional(),sourceId,redactedAt:redactionTime.optional(),withheld:z.literal(true).optional()}).strict()
  .refine(data=>!data.withheld || Boolean(data.redactedAt) && data.body==='▇▇▇▇');
const redactionInput=taskcupUnion([z.object({body:issueCommentTextSchema,version:taskcupNumber().int().positive().max(2147483647),redactedAt:redactionTime,withheld:z.literal(true).optional()}).strict().refine(data=>!data.withheld || data.body==='▇▇▇▇'),
  z.object({remove:z.literal(true),version:taskcupNumber().int().positive().max(2147483647)}).strict()]);
const worklogInput=createWorklogSchema.pick({seconds:true,startedAt:true,comment:true}).extend({author:peerAuthorSchema.optional(),sourceId}).strict();
const attachmentInput=z.object({sourceId:sourceIdentity}).strict();
const siteIdSchema=taskcupPipeline(idSchema.transform(id=>id.toLowerCase()));
const peerIssueIdentity=z.object({id:idSchema,key:issueKeySchema});
const remoteCreationInput=createIssueSchema.pick({title:true,description:true,typeId:true,labels:true,dueDate:true}).strict();
const accountPage=pageResultSchema(z.object({id:idSchema,name:z.string()}));
const queryFields=<T extends z.ZodType<unknown,string>>(field:T)=>
  taskcupPipeline(taskcupPipeline(z.string().max(4096).transform(value=>value.split(','))).pipe(z.array(field).min(1).max(56)));
const fieldVersionsQuery=z.object({
  fields:queryFields(peerVersionField),
  format:z.enum(['revision','cutover']).optional(),
  observedAt:z.string().check(preciseDateTimeCheck(3)).refine(value=>!value.startsWith('0000')).optional(),
}).strict().refine(({format,observedAt})=>!observedAt||format==='cutover');
const peerDataQuery=z.object({fields:queryFields(peerSyncLocalField).optional()}).strict();

@Controller('projects/:projectId/peer-sites/:peerSiteId/sync')
@Require(managePeerSites,'projectId')
export class PeerSyncController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(JiraOAuth) private readonly oauth:JiraOAuth,
    @Inject(PeerBindings) private readonly bindings:PeerBindings) {}

  @Get() @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(peerSyncConfigResult)
  config(@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.store.get(parse(siteIdSchema,projectId),parse(siteIdSchema,siteId));
  }

  @Get('service-accounts') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(accountPage)
  accounts(@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiQuery(searchPageSchema) query:unknown) {
    return this.store.serviceAccounts(parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),query);
  }

  @Put() @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(peerSyncConfig) @ApiAdditionalResponse(409)
  save(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiBody(peerSyncConfigInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.store.save(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),parse(peerSyncConfigInput,body));
  }

  @Post('authorize') @UnscopedParams('peerSiteId') @SessionOnly() @Header('Cache-Control','no-store') @ApiResponse(redirect) @ApiAdditionalResponse(409)
  authorize(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiBody(forVersion) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.oauth.start(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),parse(forVersion,body).version);
  }

  @Get('issues') @UnscopedParams('peerSiteId') @Header('Cache-Control','no-store') @ApiResponse(pageResultSchema(peerSyncBinding))
  list(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiQuery(searchPageSchema) query:unknown) {
    return this.store.listBindings(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),query);
  }

  @Post('issues') @Require('issue.edit','projectId') @UnscopedParams('peerSiteId')
  @Header('Cache-Control','no-store') @ApiResponse(peerSyncBinding) @ApiAdditionalResponse(409)
  create(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiBody(peerSyncBindingInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.bindings.add(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),parse(peerSyncBindingInput,body));
  }

  @Get('issues/:bindingId') @UnscopedParams('peerSiteId','bindingId') @Header('Cache-Control','no-store') @ApiResponse(peerSyncBinding)
  read(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiParam('bindingId',idSchema) bindingId:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.store.getBinding(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),parse(siteIdSchema,bindingId));
  }

  @Delete('issues/:bindingId') @UnscopedParams('peerSiteId','bindingId') @Header('Cache-Control','no-store') @HttpCode(204) @ApiAdditionalResponse(409)
  unlink(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) projectId:string,@ApiParam('peerSiteId',idSchema) siteId:string,
    @ApiParam('bindingId',idSchema) bindingId:string,@ApiQuery(peerSiteDeleteSchema) query:unknown) {
    return this.store.removeBinding(req.actor,parse(siteIdSchema,projectId),parse(siteIdSchema,siteId),parse(siteIdSchema,bindingId),
      parse(peerSiteDeleteSchema,query).version);
  }
}

@Controller('peer-sync/oauth')
@SessionOnly()
@Require('oauth.self')
export class PeerSyncOAuthController {
  constructor(@Inject(JiraOAuth) private readonly oauth:JiraOAuth) {}

  @Get('callback') @Header('Cache-Control','no-store') @ApiResponse(z.void())
  @FixedReadQuota('OAuth redirect')
  @ApiAdditionalResponse({status:303,schema:z.void()},409,429)
  async callback(@Req() req:ActorRequest,@ApiQuery(callbackInput) query:unknown,@Res() res:Response) {
    const path=await this.oauth.callback(req.actor,parse(callbackInput,query));
    res.redirect(303,path);
  }
}

@Controller('peer-sync/changes')
@Require('query.search')
export class TaskcupPeerChangesController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore) {}

  @Post('comment-moderation') @HttpCode(200) @ReadOnly() @Header('Cache-Control','no-store') @ApiResponse(moderationResult)
  moderation(@Req() req:ActorRequest,@ApiBody(moderationRequest) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    if (!req.actor.token) throw new ApiError(403,'FORBIDDEN','Peer moderation requires an API token');
    return witnessedModeration(this.store,req.actor,parse(moderationRequest,body));
  }

  @Get() @Header('Cache-Control','no-store') @ApiResponse(peerChangesResult)
  list(@Req() req:ActorRequest,@ApiQuery(peerChangesQuery) query:unknown) {
    return taskcupChanges(this.store,req.actor,parse(peerChangesQuery,query).cursor);
  }
}

@Controller('issues/:issueKey/peer-site-sync')
@IssueScopeErrors()
export class TaskcupPeerController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(Worklogs) private readonly worklogs:Worklogs,@Inject(PeerBindings) private readonly pairs:PeerBindings,
    @Inject(IssueAttachments) private readonly files:IssueAttachments,@Inject(Issues) private readonly issues:Issues) {}

  private async load(actor:ActorRequest['actor'],key:string,tx:Transaction,write=false) {
    await this.store.access.lockPermissionChanges(tx.client,'shared');
    const issue=await this.store.reader.find(actor,{key},tx.client,write);
    if (issue.archived || !await this.store.unrestricted(tx.client,issue.id)) throw new ApiError(404,'NOT_FOUND','Issue not found');
    return issue;
  }

  @Get('data') @Require('issue.view','issueKey') @Header('Cache-Control','no-store') @ApiResponse(peerData)
  data(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(peerDataQuery) query:unknown) {
    const {fields}=parse(peerDataQuery,query);
    const issueKey=parse(issueKeySchema,input);
    return this.store.db.transaction(async tx=>{
      await tx.client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const issue=await this.load(req.actor,issueKey,tx);
      const {id,key,title,description,descriptionVersion,labels,dueDate,priorityId,statusId,createdAt,updatedAt,projectId}=issue;
      return {id,key,title,description,descriptionVersion,labels,dueDate,priorityId,statusId,createdAt,updatedAt,projectId,
        writeVersion:await taskcupWriteVersion(tx.client,id),
        statusName:issue.status.name,reporterName:issue.author.name,itemVersions:await itemVersions(tx.client,id),
        mapped:fields?.length?await readTaskcupMapped(tx.client,this.store.access,req.actor,issue,fields):undefined};
    });
  }

  @ApiRequestHeaders({'x-taskcup-sync-source':idSchema.optional()})
  @Patch('fields') @Require('issue.view','issueKey') @HttpCode(204)
  @Header('Cache-Control','no-store') @ApiResponse(z.void()) @ApiAdditionalResponse(409)
  applyFields(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,
    @ApiBody(taskcupFieldsInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const key=parse(issueKeySchema,input),{expectedVersion,fields,revisions}=parse(taskcupFieldsInput,body);
    const sourceId=parse(idSchema.optional(),req.get('x-taskcup-sync-source'))?.toLowerCase();
    if (!req.actor.token) throw new ApiError(403,'FORBIDDEN','Field synchronization requires an API token');
    return this.store.db.transaction(tx=>applyTaskcupFields(tx,this.issues,req.actor,key,fields,revisions,async issue=>{
      if (issue.archived || !await this.store.unrestricted(tx.client,issue.id))
        throw new ApiError(404,'NOT_FOUND','Issue not found');
      await requireLiveMutationToken(tx.client,req.actor,issue.projectId);
      await checkUnconfirmedExport(tx.client,issue.id,sourceId,fields);
      if (await taskcupWriteVersion(tx.client,issue.id)!==expectedVersion)
        throw new ApiError(409,'CONFLICT','Issue fields changed before synchronization');
    }));
  }

  @Get('field-versions') @Require('issue.view','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(taskcupUnion([fieldVersionsSchema,fieldRevisionsSchema,cutoverRevisionsSchema]))
  fieldVersions(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(fieldVersionsQuery) query:unknown) {
    const {fields,format,observedAt}=parse(fieldVersionsQuery,query);
    return this.store.db.transaction(async tx=>{
      const issue=await this.load(req.actor,parse(issueKeySchema,input),tx);
      const core=new Set<string>(coreVersionFields);
      const additional=fields.filter(field=>!core.has(field));
      const allowed=additional.length?await readTaskcupMapped(tx.client,this.store.access,req.actor,issue,additional):{};
      const revisions=await taskcupFieldRevisions(tx.client,issue.id,fields.filter(field=>core.has(field)||Object.hasOwn(allowed,field)));
      if (format==='cutover') return {revisions,...await legacyWritesByCaller(tx.client,issue.id,req.actor.token?.id,revisions,observedAt)};
      return format==='revision'?revisions:Object.fromEntries(Object.entries(revisions).map(([field,revision])=>[field,revision.updatedAt]));
    });
  }

  @Get('item-sources') @Require('issue.view','issueKey') @Header('Cache-Control','no-store') @ApiResponse(itemSourcesSchema)
  itemSources(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    return this.store.db.transaction(async tx=>{
      const issue=await this.load(req.actor,parse(issueKeySchema,input),tx);
      const read=async(table:string,column:string,items:string,publicFilter='')=>Object.fromEntries((await tx.client.query<{id:string;source:string}>(`
        SELECT r.${column}::text AS id,r.source_id::text AS source FROM ${table} r
        JOIN ${items} item ON item.id=r.${column} AND item.issue_id=r.issue_id ${publicFilter}
        WHERE r.issue_id=$1 AND r.source_id IS NOT NULL
        ORDER BY r.created_at DESC LIMIT 10000`,[issue.id])).rows.map(row=>[row.id,row.source]));
      return {
        comments:await read('peer_sync_comment_receipts','comment_id','issue_comments',"AND item.visibility_kind='public'"),
        worklogs:await read('peer_sync_worklog_receipts','worklog_id','worklog_entries','AND item.restriction IS NULL'),
      };
    },{repeatableRead:true});
  }

  @Get('comments') @Require('issue.view','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(taskcupPeerCommentSchema))
  comments(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(pageSchema) query:unknown) {
    const key=parse(issueKeySchema,input),page=parse(pageSchema,query);
    return this.store.db.transaction(async tx=>{
      const issue=await this.load(req.actor,key,tx);
      // The worker treats absent rows as removals. Check availability and read the page in one snapshot.
      const {items,nextCursor}=await commentsWithOrigins(tx,this.activity,req.actor,issue.key,page);
      const signingKey=req.actor.token?await clusterSigningKey(this.store.db,tx.client):undefined;
      return {items:items.map(item=>taskcupPeerCommentSchema.parse({...item,
        moderationReceipt:signingKey && copyReceipt(signingKey,req.actor,issue.projectId,issue.id,item.id)})),nextCursor};
    },{repeatableRead:true});
  }

  @Get('worklogs') @Require('issue.view','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(taskcupPeerWorklogSchema))
  publicWorklogs(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(pageSchema) query:unknown) {
    const key=parse(issueKeySchema,input),page=parse(pageSchema,query);
    return this.store.db.transaction(async tx=>{
      const issue=await this.load(req.actor,key,tx);
      return this.worklogs.list(req.actor,{id:issue.id},page,'started',undefined,{connection:tx.client,publicOrigin:itemOrigin('worklog','w')});
    },{repeatableRead:true});
  }

  @Put('comments/:commentId/redaction') @Require('issue.view','issueKey') @UnscopedParams('commentId')
  @HttpCode(204) @Header('Cache-Control','no-store') @ApiResponse(z.void()) @ApiAdditionalResponse(409)
  redactComment(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiParam('commentId',idSchema) id:string,
    @ApiBody(redactionInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const key=parse(issueKeySchema,input),commentId=parse(idSchema,id),data=parse(redactionInput,body);
    if (!req.actor.token) throw new ApiError(403,'FORBIDDEN','Peer redaction requires an API token');
    return this.store.db.transaction(async tx=>{
      await this.load(req.actor,key,tx,true);
      if ('remove' in data) await this.activity.removePeerComment(tx,req.actor,key,commentId,data.version);
      else await this.activity.redactCommentFromPeer(tx,req.actor,key,commentId,data);
    });
  }

  @Get('attachments') @Require('issue.view','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(taskcupPeerAttachmentSchema))
  publicAttachments(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,
    @ApiQuery(issueAttachmentPageSchema) query:unknown) {
    const key=parse(issueKeySchema,input),page=parse(issueAttachmentPageSchema,query);
    return this.store.db.transaction(async tx=>{
      const issue=await this.load(req.actor,key,tx);
      const {items,nextCursor}=await this.files.list(req.actor,issue.key,page,{connection:tx.client,origin:itemOrigin('attachment','a')});
      return {items:items.map(item=>taskcupPeerAttachmentSchema.parse(item)),nextCursor};
    },{repeatableRead:true});
  }

  @Get('bindings') @Require('issue.view','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(pageResultSchema(peerSyncCardBinding))
  bindings(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiQuery(searchPageSchema) query:unknown) {
    return this.store.cardBindings(req.actor,parse(issueKeySchema,input),query);
  }

  @Post('bindings') @Require('issue.edit','issueKey') @Header('Cache-Control','no-store')
  @ApiResponse(peerSyncBinding) @ApiAdditionalResponse(409)
  createBinding(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,
    @ApiBody(peerSyncCardBindingInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {siteId,...request}=parse(peerSyncCardBindingInput,body);
    return this.pairs.add(req.actor,req.scope!.projectId!,siteId,{...request,issueKey:parse(issueKeySchema,input)});
  }

  @Put('import-comments/:requestId') @Require('issue.comment','issueKey') @UnscopedParams('requestId')
  @Header('Cache-Control','no-store') @ApiResponse(commentReceipt)
  importComment(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiParam('requestId',idSchema) request:string,
    @ApiBody(commentInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const key=parse(issueKeySchema,input),requestId=parse(idSchema,request),comment=parse(commentInput,body);
    if (comment.author && !req.actor.token) throw new ApiError(403,'FORBIDDEN','Remote author attribution requires an API token');
    if (comment.redactedAt && !req.actor.token) throw new ApiError(403,'FORBIDDEN','Peer redaction requires an API token');
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      const read=await this.store.reader.find(req.actor,{key},client);
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,read.projectId);
      const issue=await this.load(req.actor,key,tx,true);
      if (issue.projectId!==read.projectId) throw notFound();
      await this.store.access.requireProject(req.actor,'issue.comment',issue.projectId,client,issue.id,'write');
      await requireLiveMutationToken(client,req.actor,issue.projectId);
      const {rows:[saved]}=await client.query<{id:string}>(`SELECT comment_id AS id FROM peer_sync_comment_receipts
        WHERE issue_id=$1 AND actor_id=$2 AND request_id=$3`,[issue.id,req.actor.id,requestId]);
      if (saved) return saved;
      const result=await receiveComment(tx,issue.id,comment.sourceId,async()=>{
        const author=await attributeAuthor(tx,this.store.access,issue,comment.author);
        return this.activity.addCommentToIssue(tx,req.actor,{issueId:issue.id,projectId:issue.projectId},comment.body,undefined,undefined,{author,redactedAt:comment.redactedAt,withheld:comment.withheld});
      });
      await client.query('INSERT INTO peer_sync_comment_receipts(issue_id,actor_id,request_id,comment_id,source_id) VALUES($1,$2,$3,$4,$5)',
        [issue.id,req.actor.id,requestId,result.id,comment.sourceId??null]);
      return {id:result.id};
    });
  }

  @Put('import-worklogs/:requestId') @Require('worklog.add','issueKey') @UnscopedParams('requestId')
  @Header('Cache-Control','no-store') @ApiResponse(commentReceipt)
  importWorklog(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,@ApiParam('requestId',idSchema) request:string,
    @ApiBody(worklogInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const key=parse(issueKeySchema,input),requestId=parse(siteIdSchema,request),data=parse(worklogInput,body);
    if (data.author && !req.actor.token) throw new ApiError(403,'FORBIDDEN','Remote author attribution requires an API token');
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      const read=await this.store.reader.find(req.actor,{key},client);
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,read.projectId);
      const issue=await this.load(req.actor,key,tx,true);
      if (issue.projectId!==read.projectId) throw notFound();
      await this.store.access.requireProject(req.actor,'worklog.add',issue.projectId,client,issue.id,'write');
      await requireLiveMutationToken(client,req.actor,issue.projectId);
      const {rows:[saved]}=await client.query<{id:string}>(`SELECT worklog_id AS id FROM peer_sync_worklog_receipts
        WHERE issue_id=$1 AND actor_id=$2 AND request_id=$3`,[issue.id,req.actor.id,requestId]);
      if (saved) return saved;
      const result=await receiveItem(tx,'worklog',issue.id,data.sourceId,async()=>{
        const author=await attributeAuthor(tx,this.store.access,issue,data.author);
        return this.worklogs.add(req.actor,{id:issue.id},{
          seconds:data.seconds,startedAt:data.startedAt,comment:data.comment,visibility:null,adjustment:{mode:'leave'},
        },undefined,{transaction:tx,author});
      });
      await client.query('INSERT INTO peer_sync_worklog_receipts(issue_id,actor_id,request_id,worklog_id,source_id) VALUES($1,$2,$3,$4,$5)',
        [issue.id,req.actor.id,requestId,result.id,data.sourceId??null]);
      return {id:result.id};
    });
  }

  @Put('import-attachments') @Require('issue.attach','issueKey') @Header('Cache-Control','no-store') @ApiUpload('file')
  @ApiResponse(commentReceipt)
  @UseGuards(IssueAttachmentAccess) @UseInterceptors(AttachmentUploadInterceptor)
  async importAttachment(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) input:string,
    @ApiQuery(attachmentInput) query:unknown,@UploadedFile() file?:StagedUpload) {
    if (!file) throw new ApiError(400,'INVALID_INPUT','Attach one file using the file field');
    try {
      const key=parse(issueKeySchema,input),{sourceId}=parse(attachmentInput,query);
      return await this.files.addWithReceipt(req.actor,key,file,async (tx,issueId,insert)=>{
        const issue=await this.load(req.actor,key,tx,true);
        if (issue.id!==issueId) throw notFound();
        await this.store.access.requireProject(req.actor,'issue.attach',issue.projectId,tx.client,issue.id,'write');
        await requireLiveMutationToken(tx.client,req.actor,issue.projectId);
        const {id}=await receiveItem(tx,'attachment',issue.id,sourceId,insert);
        return {id};
      });
    } finally {
      await rm(file.path,{force:true});
    }
  }
}

@Controller('projects/:projectId/peer-site-sync')
@Require('issue.create','projectId')
export class TaskcupPeerCreationController {
  constructor(@Inject(PeerSyncStore) private readonly store:PeerSyncStore,@Inject(Issues) private readonly issues:Issues) {}

  @Put('created-issues/:requestId') @UnscopedParams('requestId') @Header('Cache-Control','no-store') @ApiResponse(peerIssueIdentity)
  create(@Req() req:ActorRequest,@ApiParam('projectId',idSchema) input:string,@ApiParam('requestId',idSchema) request:string,
    @ApiDocumentBody(remoteCreationInput) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const projectId=parse(siteIdSchema,input),requestId=parse(siteIdSchema,request),data=parse(remoteCreationInput,body);
    return this.store.db.transaction(async tx=>{
      const {client}=tx;
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,projectId);
      await this.store.access.lockPermissionChanges(client,'shared');
      await this.store.access.requireProject(req.actor,'issue.create',projectId,client,undefined,'write');
      await requireLiveMutationToken(client,req.actor,projectId);
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',
        ['peer-sync.create:'+projectId+':'+req.actor.id+':'+requestId]);
      const {rows:[receipt]}=await client.query<{issue_id:string}>(`SELECT issue_id FROM peer_sync_create_receipts
        WHERE project_id=$1 AND actor_id=$2 AND request_id=$3`,[projectId,req.actor.id,requestId]);
      const issue=receipt?await this.store.reader.find(req.actor,{id:receipt.issue_id},client)
        :(await this.issues.createInTransaction(tx,req.actor,projectId,data)).result;
      if (!('id' in issue) || issue.projectId!==projectId || !await this.store.unrestricted(client,issue.id)) throw notFound();
      if (!receipt) await client.query(`INSERT INTO peer_sync_create_receipts(project_id,actor_id,request_id,issue_id)
        VALUES($1,$2,$3,$4)`,[projectId,req.actor.id,requestId,issue.id]);
      return {id:issue.id,key:issue.key};
    });
  }
}
