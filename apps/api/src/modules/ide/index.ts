import {Controller,Get,Header,Inject,Module,Patch,Req} from '@nestjs/common';
import {
  ideAssigneePageSchema,ideAssigneeQuery,ideAssigneeSchema,ideTransitionFieldQuery,ideTransitionFieldsSchema,
  ideTransitionSchema,editorRendererSchema,idSchema,issueKeySchema,type IdeTransitionField,type Actor,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database,parse,Require,type ActorRequest,type Transaction} from '../../core';
import {ApiAdditionalResponse,ApiBody,ApiDocumentBody,ApiParam,ApiQuery,ApiResponse} from '../../core/api-schema';
import {guestDirectoryFilter} from '../../core/guest-access';
import {byName,queryPage} from '../../core/pagination';
import {siteFeatureEnabled} from '../../core/site-settings';
import {requireLiveMutationToken} from '../../core/token-admission';
import {customFieldRegistry} from '../customfields';
import {readEditorRenderer} from '../editor';
import {featureModule as IssuesModule,IssueReader,Issues,IssueScopeErrors,IssueStatusChanges,issueResponseSchema,type FoundIssue} from '../issues';
import {hasScreenValue} from '../screens';

const empty=z.object({}).strict();
const commentRenderer=z.object({renderer:editorRendererSchema});
const stale=()=>new ApiError(409,'IDE_ISSUE_STALE','Issue changed. Reload it before applying this change.');
const invalidField=()=>new ApiError(400,'SCREEN_FIELD_UNAVAILABLE','Field is unavailable on this transition screen');
const unavailable=()=>new ApiError(409,'ISSUE_TRANSITION_UNAVAILABLE','This issue cannot transition to that status');
const issueVersionSql=`to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
const fieldKinds={
  title:'text', description:'textarea', priorityId:'select', resolutionId:'select',
  assigneeId:'assignee', dueDate:'date', labels:'labels',
} as const;
type CoreField=keyof typeof fieldKinds;

function isCoreField(id:string):id is CoreField {
  return Object.hasOwn(fieldKinds,id);
}

@Controller('issues/:issueKey/ide')
@IssueScopeErrors()
class IssueIdeController {
  constructor(
    @Inject(Database) private readonly db:Database,
    @Inject(AccessService) private readonly access:AccessService,
    @Inject(IssueReader) private readonly reader:IssueReader,
    @Inject(Issues) private readonly issues:Issues,
    @Inject(IssueStatusChanges) private readonly statuses:IssueStatusChanges,
  ) {}

  @Get('transition-fields') @Require('issue.transition','issueKey') @Header('Cache-Control','private, no-store')
  @ApiResponse(ideTransitionFieldsSchema) @ApiAdditionalResponse(400,409)
  fields(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) _key:string,@ApiQuery(ideTransitionFieldQuery) query:unknown) {
    const {statusId}=parse(ideTransitionFieldQuery,query);
    return this.db.transaction(async tx=>{
      const {client}=tx;
      // Read the version before the form so an interleaved edit invalidates the form.
      const id=req.scope!.issueId!;
      const {rows:[version]}=await client.query<{stamp:string}>(`SELECT ${issueVersionSql} AS stamp FROM issues WHERE id=$1`,[id]);
      if (!version) throw new ApiError(404,'NOT_FOUND','Resource not found');
      const issue=await this.reader.find(req.actor,{id},client);
      const destination=await this.statuses.prepare(tx,issue,statusId,req.actor);
      if (!destination) throw unavailable();
      const required=destination.screen?.required??[];
      const fields=await this.requiredFields(tx,req.actor,issue,required);
      return {expectedStatusId:issue.statusId,expectedUpdatedAt:version.stamp,fields};
    });
  }

  private async requiredFields({client}:Transaction,actor:Actor,issue:FoundIssue,required:readonly string[]) {
    const customIds=required.filter(id=>idSchema.safeParse(id).success);
    const described=customIds.length?await customFieldRegistry(client,this.access,actor,issue.projectId,issue.typeId):[];
    const stored=customIds.length?(await client.query<{id:string;value:unknown}>(`
      SELECT field_id AS id,value FROM customfield_values WHERE issue_id=$1 AND field_id=ANY($2::uuid[])`,
    [issue.id,customIds])).rows:[];
    const definitions=new Map(described.map(field=>[field.id,field]));
    const existing=new Map(stored.map(({id,value})=>[id,value]));
    const core={...issue,description:issue.stored.doc??issue.description,resolutionId:issue.resolution?.id};
    const resolutions=required.includes('resolutionId')&&!core.resolutionId
      ?(await client.query<{id:string;name:string}>('SELECT id,name FROM issue_resolutions WHERE retired_at IS NULL ORDER BY position,id')).rows:[];
    return required.flatMap((id):IdeTransitionField[]=>{
      if (isCoreField(id)) {
        if (hasScreenValue(core[id])) return [];
        return [{id,name:null,kind:fieldKinds[id],options:id==='resolutionId'?resolutions:[]}];
      }
      const definition=definitions.get(id);
      if (!definition || hasScreenValue(existing.get(id))) return [];
      const enabledIds=new Set(definition.options.filter(value=>!value.disabled).map(value=>value.id));
      const choices=definition.options.flatMap(({id,name,parentId})=>enabledIds.has(id) && (!parentId||enabledIds.has(parentId))
        ? [{id,name,...parentId&&{parentId}}]:[]);
      return [{id,name:definition.name,kind:definition.kind,options:choices}];
    });
  }

  @Patch('transition') @Require('issue.transition','issueKey') @Header('Cache-Control','private, no-store')
  @ApiResponse(issueResponseSchema) @ApiAdditionalResponse(400,409,422)
  transition(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) _key:string,
    @ApiDocumentBody(ideTransitionSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {statusId,expectedStatusId,expectedUpdatedAt,fields}=parse(ideTransitionSchema,body);
    const {extensions,...core}=fields;
    const custom=extensions?.customFields??{};
    const names=[...Object.keys(core),...Object.keys(custom)];
    return this.issues.update(req.actor,{id:req.scope!.issueId!,projectId:req.scope!.projectId},
      {...fields,statusId,expectedStatusId,extensions:Object.keys(custom).length?{customFields:custom}:undefined},
      {resolveLockedFields:async (tx,issue)=>{
        await requireLiveMutationToken(tx.client,req.actor,issue.projectId);
        const {rowCount}=await tx.client.query(`SELECT FROM issues WHERE id=$1 AND ${issueVersionSql}=$2`,
          [issue.id,expectedUpdatedAt]);
        if (!rowCount || issue.statusId!==expectedStatusId) throw stale();
        const destination=await this.statuses.prepare(tx,issue,statusId,req.actor);
        if (!destination) throw unavailable();
        const allowed=new Set(destination.screen?.fields??[]);
        if (names.some(name=>!allowed.has(name))) throw invalidField();
        return fields.description===undefined?{}:{descriptionVersion:issue.descriptionVersion};
      }},
    );
  }

  @Get('assignees') @Require('issue.view','issueKey') @Header('Cache-Control','private, no-store')
  @ApiResponse(ideAssigneePageSchema) @ApiAdditionalResponse(400,403,409)
  assignees(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) _key:string,@ApiQuery(ideAssigneeQuery) query:unknown) {
    const page=parse(ideAssigneeQuery,query);
    return this.db.transaction(async tx=>{
      const {client}=tx;
      const actor=req.actor;
      const issue=await this.reader.find(actor,{id:req.scope!.issueId!},client);
      const {id:issueId,projectId}=issue;
      if (page.statusId) {
        const target=await this.statuses.prepare(tx,issue,page.statusId,actor);
        if (!target?.screen?.fields.includes('assigneeId')) throw invalidField();
      } else {
        await this.access.requireProject(actor,'issue.assign',projectId,client,issueId,'write');
      }
      const users=await this.access.projectActionRecipients('issue.assignable',projectId,client);
      const results=await queryPage<{id:string;name:string}>(this.db,{
        sql:`SELECT u.id,u.name FROM users u WHERE u.id=ANY($1::uuid[])
          AND ($2::text IS NULL OR strpos(lower(u.name),lower($2))>0) AND ${guestDirectoryFilter('$3','u.id')}`,
        values:[users.map(({id})=>id),page.q??null,actor.id],
        cursorContext:JSON.stringify(['ide-assignees',actor.id,issueId,page.q??null,page.statusId??null]),
      },page,byName,client);
      return {...results,allowUnassigned:!page.statusId&&await siteFeatureEnabled(client,'unassigned')};
    });
  }

  @Patch('assignee') @Require('issue.assign','issueKey') @Header('Cache-Control','private, no-store')
  @ApiResponse(issueResponseSchema) @ApiAdditionalResponse(400,409,422)
  assign(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) _key:string,
    @ApiBody(ideAssigneeSchema) body:unknown,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const {assigneeId,expectedAssigneeId}=parse(ideAssigneeSchema,body);
    return this.issues.update(req.actor,{id:req.scope!.issueId!,projectId:req.scope!.projectId},{assigneeId},{
      lockPermissions:true,resolveLockedFields:async (tx,issue)=>{
        await this.access.requireProject(req.actor,'issue.assign',issue.projectId,tx.client,issue.id,'write');
        await requireLiveMutationToken(tx.client,req.actor,issue.projectId);
        if (issue.assigneeId!==expectedAssigneeId) throw stale();
        return {};
      },
    });
  }

  @Get('comment-renderer') @Require('issue.comment','issueKey') @Header('Cache-Control','private, no-store')
  @ApiResponse(commentRenderer)
  async commentFormat(@Req() req:ActorRequest,@ApiParam('issueKey',issueKeySchema) _key:string,@ApiQuery(empty) query:unknown) {
    parse(empty,query);
    const issue=await this.reader.find(req.actor,{id:req.scope!.issueId!});
    return {renderer:await readEditorRenderer(this.db.pool,issue.projectId,'comment')};
  }
}

@Module({imports:[IssuesModule],controllers:[IssueIdeController]})
export class featureModule {}
