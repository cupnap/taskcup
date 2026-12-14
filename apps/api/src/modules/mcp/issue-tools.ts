import {Inject,Injectable,Module} from '@nestjs/common';
import {z} from 'zod';
import {taskcupUnion,taskcupNumber,createIssueLinkSchema,entityPropertyKeySchema,entityPropertyValueSchema,idSchema,issueKeySchema,issueRemoteLinkInputSchema,pageSchema,updateIssueCommentSchema,issueCommentPageSchema,type Actor} from '@taskcup/shared';
import {AccessService,ApiError,Database,type Transaction} from '../../core';
import {IssueActivity,IssueAttachments,IssueHierarchy,IssueLinks,IssueReader,Issues,IssueTransitions,
  featureModule as IssuesModule,maxUploadBytes,issueCreateRequestSchema,issueUpdateRequestSchema} from '../issues';
import {featureModule as ExtrasModule,EntityProperties,RemoteLinks} from '../issue-extras';
import {featureModule as QueryModule,QueryService} from '../query';
import {attachmentsResult,commentResult,conversionResult,historyResult,issueCreationResult,issueRef,issueResult,searchResult,transitionsResult,watchResult} from './issue-results';
import {entityPropertyResponseSchema,issueConfigDirectionSchema,issueLinkSchema,issueRemoteLinkSchema,pageResultSchema} from '@taskcup/shared';
import {taskcupTool,type TaskcupTool} from './tools';

const key={issueKey:issueKeySchema};
const issue=z.object(key).strict();
const paged=pageSchema.extend(key);
const comment=issue.extend({commentId:idSchema});
const attachment=issue.extend({attachmentId:idSchema});
const unicodeText=/^[^\u0000\uD800-\uDFFF]*$/u;
const commentBody=updateIssueCommentSchema.shape.body
  .refine(text=>typeof text!=='string' || unicodeText.test(text),'Comment must contain valid Unicode text');
const commentInput=z.object({...key,body:commentBody,visibility:updateIssueCommentSchema.shape.visibility}).strict();
const commentEdit=commentInput.extend({commentId:idSchema.optional(),
  version:updateIssueCommentSchema.shape.version.optional().describe('Required when commentId is supplied')});
const search=pageSchema.extend({tql:z.string().max(8192).regex(unicodeText,'Query must contain valid Unicode text')});
const downloadChunkBytes=768*1024; // One MiB after base64 encoding.
const uploadSchema=()=>issue.extend({
  filename:z.string().trim().min(1).max(255).regex(/^[^\x00-\x1f\x7f]+$/),
  contentBase64:z.string().max(4*Math.ceil(maxUploadBytes()/3)).base64(),
});

@Injectable()
export class IssueTools {
  readonly tools:TaskcupTool[];
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueActivity) private readonly activity:IssueActivity,
    @Inject(IssueLinks) links:IssueLinks,
    @Inject(RemoteLinks) remote:RemoteLinks,
    @Inject(EntityProperties) properties:EntityProperties,
    @Inject(IssueHierarchy) hierarchy:IssueHierarchy,
    @Inject(IssueTransitions) transitions:IssueTransitions,
    @Inject(IssueAttachments) private readonly attachments:IssueAttachments,
    @Inject(AccessService) access:AccessService,
    @Inject(QueryService) query:QueryService,
  ){
    const read={group:'read',action:'issue.view',idempotent:true} as const;
    const write={group:'write',idempotent:false} as const;
    const append={...write,destructive:false};
    const remove={group:'delete',idempotent:true} as const;
    const fields=issueUpdateRequestSchema();
    const upload=uploadSchema();
    const property=issue.extend({propertyKey:entityPropertyKeySchema});
    this.tools=[
      taskcupTool({...read,name:'getIssue',output:issueResult,description:'Read a visible issue by its key or UUID.',input:issue.extend({issueKey:taskcupUnion([issueKeySchema,idSchema])}),
        run:(actor,{issueKey})=>this.getIssue(actor,idSchema.safeParse(issueKey).success?{id:issueKey}:{key:issueKey})}),
      taskcupTool({...read,group:'search',action:'query.search',name:'searchIssuesUsingTql',output:searchResult,
        description:'Search visible issues with Task Query Language (TQL). Use nextCursor to read more results.',input:search,
        run:async(actor,{tql,...page})=>{
          if (!await access.can(actor,'query.search')) throw new ApiError(403,'FORBIDDEN','Permission denied');
          return query.page(actor,{q:tql,...page});
        }}),
      taskcupTool({...append,name:'createIssue',output:issueCreationResult,description:'Create an issue in a project. Omit optional fields to use project defaults.',
        action:'issue.create',input:issueCreateRequestSchema().omit({captcha:true}).extend({projectId:idSchema}),
        run:(actor,{projectId,...data})=>this.createIssue(actor,projectId,data)}),
      taskcupTool({...write,name:'editIssue',output:issueResult,description:'Edit the supplied issue fields. A description edit requires its current descriptionVersion.',
        action:'issue.view',input:issue.extend({fields}),run:(actor,{issueKey,fields:patch})=>this.editIssue(actor,issueKey,patch)}),
      taskcupTool({...read,name:'listIssueTransitions',output:transitionsResult,description:'List workflow transitions currently available on an issue.',
        input:issue,run:(actor,{issueKey})=>transitions.forIssue(actor,issueKey)}),
      taskcupTool({...write,name:'transitionIssue',output:issueResult,description:'Apply a workflow transition to the requested status, with any required screen fields.',
        action:'issue.transition',input:issue.extend({statusId:idSchema,fields:fields.omit({statusId:true}).optional()}),
        run:(actor,{issueKey,statusId,fields:patch})=>this.editIssue(actor,issueKey,{...patch,statusId})}),
      taskcupTool({...read,name:'listIssueComments',output:pageResultSchema(commentResult),description:'List visible issue comments and authors.',input:issueCommentPageSchema.extend(key),
        run:(actor,{issueKey,...page})=>activity.comments(actor,issueKey,page)}),
      taskcupTool({...read,name:'listIssueChangelogs',output:historyResult,description:'List issue history with visible field changes.',input:paged,
        run:(actor,{issueKey,...page})=>activity.history(actor,issueKey,page)}),
      taskcupTool({...append,name:'addCommentToIssue',output:commentResult,description:'Add the supplied comment text to an issue.',action:'issue.comment',
        input:commentInput,run:(actor,{issueKey,...data})=>this.addComment(actor,issueKey,data)}),
      taskcupTool({...write,name:'addOrEditIssueComment',output:commentResult,description:'Add a comment or edit the supplied comment ID.',action:'issue.view',
        input:commentEdit,
        run:(actor,{issueKey,commentId,version,...data})=>commentId?activity.editComment(actor,issueKey,commentId,{...data,version}):activity.addComment(actor,issueKey,data)}),
      taskcupTool({...remove,name:'deleteComment',output:z.null(),description:'Delete a comment from an issue.',action:'issue.view',input:comment,
        run:(actor,{issueKey,commentId})=>activity.removeComment(actor,issueKey,commentId)}),
      taskcupTool({...read,name:'getIssueLinks',output:pageResultSchema(issueLinkSchema),description:'List links to other visible issues.',input:paged,
        run:(actor,{issueKey,...page})=>links.list(actor,issueKey,page)}),
      taskcupTool({...read,name:'listIssueLinkTypes',output:pageResultSchema(issueConfigDirectionSchema),description:'List available link types and their directions.',input:paged,
        run:(actor,{issueKey,...page})=>links.types(actor,issueKey,page)}),
      taskcupTool({...append,name:'createIssueLink',output:issueLinkSchema,description:'Link two visible issues using a configured link type.',
        action:'link.manage',input:createIssueLinkSchema.extend(key),run:(actor,{issueKey,...data})=>links.create(actor,issueKey,data)}),
      taskcupTool({...remove,name:'deleteIssueLink',output:z.null(),description:'Remove a link between visible issues.',action:'link.manage',
        input:issue.extend({linkId:idSchema}),run:(actor,{issueKey,linkId})=>links.remove(actor,issueKey,linkId)}),
      taskcupTool({...read,name:'listIssueRemoteIssueLinks',output:pageResultSchema(issueRemoteLinkSchema),description:'List external references saved on an issue.',input:paged,
        run:(actor,{issueKey,...page})=>remote.collection(actor,issueKey,page)}),
      taskcupTool({...write,name:'createIssueRemoteIssueLink',output:issueRemoteLinkSchema,description:'Save an external reference. An existing global ID updates its link.',
        action:'issue-extras.remote-links.edit',input:issue.extend({link:issueRemoteLinkInputSchema}),
        run:async(actor,{issueKey,link})=>(await remote.upsert(actor,issueKey,link)).link}),
      taskcupTool({...read,name:'getIssueChildren',output:pageResultSchema(issueRef),description:'List visible child issues. Set subtasksOnly to list subtasks.',
        input:paged.extend({subtasksOnly:z.boolean().default(false)}),
        run:(actor,{issueKey,subtasksOnly,...page})=>hierarchy.children(actor,issueKey,page,subtasksOnly)}),
      taskcupTool({...read,name:'getIssueParent',output:issueRef.nullable(),description:'Read the visible parent of an issue.',input:issue,
        run:(actor,{issueKey})=>hierarchy.parent(actor,issueKey)}),
      taskcupTool({...write,name:'setIssueParent',output:issueResult,description:'Move an issue to the supplied parent. Use null to detach it.',
        action:'issue.edit',idempotent:true,input:issue.extend({parentId:idSchema.nullable()}),
        run:(actor,{issueKey,parentId})=>issues.update(actor,issueKey,{parentId})}),
      taskcupTool({...write,idempotent:true,name:'convertIssueHierarchy',output:conversionResult,description:'Preview a type and parent change. Set commit to true to apply it.',
        action:'issue.edit',input:issue.extend({typeId:idSchema,parentId:idSchema.nullable(),commit:z.boolean().default(false)}),
        run:async(actor,{issueKey,typeId,parentId,commit})=>commit
          ? {applied:true,issue:await issues.update(actor,issueKey,{typeId,parentId})}
          : issues.previewHierarchy(actor,issueKey,typeId,parentId)}),
      taskcupTool({...read,name:'getEntityProperty',output:entityPropertyResponseSchema,description:'Get a named JSON property from a visible issue.',input:property,
        run:(actor,{issueKey,propertyKey})=>properties.issue(actor,issueKey,false,(tx,entity)=>properties.read(tx,entity,propertyKey))}),
      taskcupTool({...write,name:'editEntityProperty',output:entityPropertyResponseSchema,description:'Set a named JSON property on an issue.',action:'issue-extras.properties.edit',
        idempotent:true,input:property.extend({value:entityPropertyValueSchema}),
        run:(actor,{issueKey,propertyKey,value})=>properties.issue(actor,issueKey,true,async(tx,entity)=>
          (await properties.put(tx,entity,actor,propertyKey,Buffer.from(JSON.stringify(value)))).property)}),
      taskcupTool({...read,name:'getIssueWatchState',output:watchResult,description:'Read the watcher count and your own watch status.',input:issue,
        run:(actor,{issueKey})=>activity.watchers(actor,issueKey)}),
      taskcupTool({...write,name:'watchIssue',output:watchResult,description:'Start or stop watching an issue as the current user.',action:'issue.view',
        idempotent:true,input:issue.extend({watching:z.boolean()}),run:(actor,{issueKey,watching})=>activity.setWatching(actor,issueKey,watching)}),
      taskcupTool({...read,name:'getIssueAttachments',output:attachmentsResult,description:'List attachment metadata for a visible issue.',input:paged,
        run:(actor,{issueKey,...page})=>attachments.list(actor,issueKey,page)}),
      taskcupTool({...read,name:'downloadIssueAttachment',output:z.object({contentBase64:z.string(),offset:taskcupNumber().int(),nextOffset:taskcupNumber().int().nullable()}),description:'Read attachment bytes in base64. Continue with nextOffset until null.',
        input:attachment.extend({offset:taskcupNumber().int().min(0).max(2147483647).default(0),limit:taskcupNumber().int().min(1).max(downloadChunkBytes).default(downloadChunkBytes)}),
        run:async(actor,{issueKey,attachmentId,offset,limit})=>{
          const stream=await attachments.readRange(actor,issueKey,attachmentId,{offset,limit:limit+1});
          const chunks:Buffer[]=[];
          for await(const chunk of stream) chunks.push(Buffer.from(chunk as Uint8Array));
          const bytes=Buffer.concat(chunks);
          return {contentBase64:bytes.subarray(0,limit).toString('base64'),offset,nextOffset:bytes.length>limit?offset+limit:null};
        }}),
      taskcupTool({...append,name:'uploadAttachmentToIssue',output:z.object({uploaded:z.literal(true)}),description:'Attach a file to an issue. Encode its bytes as base64. For JSON bodies over 1 MiB, send Mcp-Name on a direct tools/call or use ?upload=attachment for legacy and executeWrite calls.',
        action:'issue.attach',input:upload,stage:(raw,execute)=>this.stageUpload(upload.parse(raw),execute),
        run:(actor,input)=>this.stageUpload(input,run=>run(actor))}),
      taskcupTool({...remove,name:'deleteIssueAttachment',output:z.null(),description:'Delete a file attached to an issue.',action:'issue.attach',input:attachment,
        run:(actor,{issueKey,attachmentId})=>attachments.remove(actor,issueKey,attachmentId)}),
      taskcupTool({...remove,name:'deleteIssue',output:z.null(),description:'Delete an issue and its subtasks.',action:'issue.delete',input:issue,
        run:(actor,{issueKey})=>issues.remove(actor,issueKey)}),
    ];
  }

  getIssue(actor:Actor,target:{key:string}|{id:string},connection?:Parameters<IssueReader['detail']>[2]) {
    return this.reader.detail(actor,target,connection);
  }

  async createIssue(actor:Actor,projectId:string,data:unknown,tx?:Transaction) {
    if (!tx) return this.issues.create(actor,projectId,data);
    const {result}=await this.issues.createInTransaction(tx,actor,projectId,data);
    return result;
  }

  editIssue(actor:Actor,target:string|{id:string},data:unknown,expectedVersion?:string) {
    return this.issues.update(actor,target,data,{
      expectedRevision:expectedVersion ? {rowVersion:expectedVersion} : undefined,
    });
  }

  addComment(actor:Actor,target:string|{id:string},data:unknown,tx?:Transaction) {
    return this.activity.addComment(actor,target,data,tx);
  }

  private stageUpload({issueKey,filename,contentBase64}:z.infer<ReturnType<typeof uploadSchema>>,
    execute:(run:(actor:Actor)=>Promise<unknown>)=>Promise<unknown>){
    return this.attachments.withBuffers([{name:filename,content:Buffer.from(contentBase64,'base64')}],select=>
      execute(actor=>this.db.transaction(async tx=>{
        const {id}=await this.reader.find(actor,{key:issueKey},tx.client);
        const staged=await select(tx);
        const [omitted]=staged.skipped;
        if (omitted?.reason==='disabled') throw new ApiError(403,'ATTACHMENTS_DISABLED','Attachment uploads are disabled');
        if (omitted) throw new ApiError(413,'PAYLOAD_TOO_LARGE','Attachment exceeds upload size limit');
        await staged.add(actor,id);
        return {uploaded:true};
      })));
  }
}

@Module({imports:[IssuesModule,ExtrasModule,QueryModule],providers:[IssueTools],exports:[IssueTools]})
export class IssueToolsModule {}
