import {Inject,Injectable,Module} from '@nestjs/common';
import {
  boardIdSchema,completeSprintSchema,componentCreateSchema,componentPageSchema,componentPatchSchema,
  createBoardSchema,createProjectSchema,createSprintSchema,createVersionSchema,customFieldListSchema,
  idSchema,issueKeySchema,optionalWithoutDefault,pageSchema,sprintListSchema,startSprintSchema,updateBoardSchema,
  updateSprintSchema,updateVersionSchema,vcsDevelopmentKindSchema,versionListSchema,
  componentViewSchema,pageResultSchema,projectResultSchema,querySavedFilterSchema,vcsDevelopmentSchema,
  vcsDevelopmentItemSchema,versionSchema,type Actor,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService,ApiError,Database} from '../../core';
import {issuer} from '../../core/oauth-resources';
import {BoardConfig,BoardSprints,featureModule as BoardsModule} from '../boards';
import {Components,featureModule as ComponentsModule} from '../components';
import {CustomFieldDefinitions,featureModule as FieldsModule} from '../customfields';
import {Dashboards,featureModule as DashboardModule} from '../dashboard';
import {IssueReader,featureModule as IssuesModule} from '../issues';
import {Projects,ProjectsModule} from '../projects';
import {SavedFilters,featureModule as QueryModule} from '../query';
import {ReleaseRead,Releases,featureModule as ReleasesModule} from '../releases';
import {IssueDevelopment,featureModule as VcsModule} from '../vcs';
import {WorkflowPublication,featureModule as WorkflowModule} from '../workflow';
import {entityTool} from './entity-access';
import {boardResult,boardSummary,dashboardSummary,fieldResult,sprintResult,statusesResult,typesResult,workflowResult} from './entity-results';
import type {TaskcupTool} from './tools';

const project=z.object({projectId:idSchema}).strict();
const board=z.object({boardId:boardIdSchema}).strict();
const sprint=board.extend({sprintId:boardIdSchema});
const key=z.object({issueKey:issueKeySchema}).strict();
const projectFields=createProjectSchema.pick({name:true,description:true,leadId:true}).partial()
  .extend({description:optionalWithoutDefault(createProjectSchema.shape.description)})
  .refine(fields=>Object.keys(fields).length>0);

@Injectable()
export class EntityTools {
  readonly tools:TaskcupTool[];
  constructor(
    @Inject(AccessService) access:AccessService,
    @Inject(Database) db:Database,
    @Inject(Projects) projects:Projects,
    @Inject(Components) components:Components,
    @Inject(ReleaseRead) versions:ReleaseRead,
    @Inject(Releases) releases:Releases,
    @Inject(IssueReader) issues:IssueReader,
    @Inject(CustomFieldDefinitions) fields:CustomFieldDefinitions,
    @Inject(BoardConfig) boards:BoardConfig,
    @Inject(BoardSprints) sprints:BoardSprints,
    @Inject(SavedFilters) filters:SavedFilters,
    @Inject(Dashboards) dashboards:Dashboards,
    @Inject(WorkflowPublication) workflows:WorkflowPublication,
    @Inject(IssueDevelopment) development:IssueDevelopment,
  ){
    const scoped=(actor:Actor)=>actor.token?.pluginProjectIds!=null;
    this.tools=[
      entityTool(access,{
        name:'getVisibleProjectsList',description:'List accessible Taskcup projects, including their keys and identifiers.',
        group:'read',action:'project.list',input:pageSchema,
        output:pageResultSchema(projectResultSchema),
        run:(actor,page)=>projects.list(actor,page),
      }),
      entityTool(access,{
        name:'getProject',description:'Read a project and the actions available to the caller.',
        group:'read',action:'project.view',scope:'projectId',input:project,
        output:projectResultSchema,
        run:(actor,{projectId})=>projects.detail(actor,projectId),
      }),
      entityTool(access,{
        name:'createProject',destructive:false,description:'Create a project with the supplied key, name and optional lead.',
        group:'manage',action:'project.create',input:createProjectSchema,
        output:projectResultSchema,
        async run(actor,input){
          if(scoped(actor)) throw new ApiError(403,'FORBIDDEN','Creating a project requires site-wide access');
          return db.transaction(async ({client})=>{
            const created=await projects.create(actor,input);
            const blocked=await client.query("SELECT FROM policy_blocked_projects('mcp') id WHERE id=$1",[created.id]);
            if(blocked.rowCount) throw new ApiError(403,'FORBIDDEN','Project creation is restricted');
            return created;
          });
        },
      }),
      entityTool(access,{
        name:'updateProject',description:'Update the project name, description or lead.',
        group:'manage',action:'project.update',scope:'projectId',input:project.extend({fields:projectFields}),
        output:projectResultSchema,
        run:(actor,{projectId,fields})=>projects.update(actor,projectId,fields),
      }),
      entityTool(access,{
        name:'getProjectIssueTypesMetadata',description:'List issue types available in the project.',
        group:'read',action:'issue.view',scope:'projectId',input:project,
        output:typesResult,
        run:async (actor,{projectId})=>({items:(await issues.options(projectId,actor.language)).types}),
      }),
      entityTool(access,{
        name:'getProjectStatuses',description:'List project statuses in workflow order.',
        group:'read',action:'issue.view',scope:'projectId',input:project,
        output:statusesResult,
        run:async (actor,{projectId})=>({items:(await issues.options(projectId,actor.language)).statuses}),
      }),
      entityTool(access,{
        name:'getProjectFields',description:'List applicable custom fields, optionally for one issue type.',
        group:'read',action:'issue.view',scope:'projectId',input:project.merge(customFieldListSchema.omit({manage:true})).strict(),
        output:pageResultSchema(fieldResult),
        async run(actor,{projectId,...page}){
          const result=await fields.list(projectId,page,actor);
          return {...result,items:result.items.map(({id,name,kind,description,helpText,required,options,renderer})=>
            ({id,name,kind,description,helpText,required,options,renderer}))};
        },
      }),
      entityTool(access,{
        name:'getProjectComponents',description:'List components with visible issue counts and lead information.',
        group:'read',action:'components.view',scope:'projectId',input:project.merge(componentPageSchema).strict(),
        output:pageResultSchema(componentViewSchema),
        run:(actor,{projectId,...page})=>components.list(actor,projectId,page),
      }),
      entityTool(access,{
        name:'createComponent',destructive:false,description:'Create a component in a project.',
        group:'write',action:'components.manage',scope:'projectId',input:project.extend({fields:componentCreateSchema}),
        output:componentViewSchema,
        run:(actor,{projectId,fields})=>components.create(actor,projectId,fields),
      }),
      entityTool(access,{
        name:'updateComponent',description:'Edit component metadata or its default assignee.',
        group:'write',action:'components.manage',scope:'projectId',input:project.extend({componentId:idSchema,fields:componentPatchSchema}),
        output:componentViewSchema,
        run:(actor,{projectId,componentId,fields})=>components.update(actor,projectId,componentId,fields),
      }),
      entityTool(access,{
        name:'getProjectVersions',description:'List releases and their status in a project.',
        group:'read',action:'project.view',scope:'projectId',input:project.merge(versionListSchema).strict(),
        output:pageResultSchema(versionSchema),
        run:(actor,{projectId,...page})=>versions.list(actor,projectId,page),
      }),
      entityTool(access,{
        name:'createVersion',destructive:false,description:'Create a project version with optional dates.',
        group:'write',action:'releases.manage',scope:'projectId',input:project.extend({fields:createVersionSchema}),
        output:versionSchema,
        run:(actor,{projectId,fields})=>releases.create(actor,projectId,fields),
      }),
      entityTool(access,{
        name:'updateVersion',description:'Change the name, description or dates of a project version.',
        group:'write',action:'releases.manage',scope:'projectId',input:project.extend({versionId:idSchema,fields:updateVersionSchema}),
        output:versionSchema,
        run:(actor,{projectId,versionId,fields})=>releases.update(actor,projectId,versionId,fields),
      }),
      entityTool(access,{
        name:'getProjectBoards',description:'List Scrum and Kanban boards in a project.',
        group:'read',action:'board.view',scope:'projectId',input:project.merge(pageSchema).strict(),
        output:pageResultSchema(boardSummary),
        run:(actor,{projectId,...page})=>boards.list(actor,page,projectId),
      }),
      entityTool(access,{
        name:'getBoard',description:'Read board columns, status mapping and quick filters.',
        group:'read',action:'board.read',input:board,
        output:boardResult,
        run:(actor,{boardId})=>boards.publicDetail(actor,boardId),
      }),
      entityTool(access,{
        name:'createBoard',destructive:false,description:'Create a Scrum or Kanban board for a project.',
        group:'write',action:'board.manage',scope:'projectId',input:project.extend({fields:createBoardSchema}),
        output:boardResult,
        run:(actor,{projectId,fields})=>boards.create(actor,projectId,fields),
      }),
      entityTool(access,{
        name:'updateBoard',idempotent:true,description:'Update board configuration using its current version.',
        group:'write',action:'board.configure',input:board.extend({fields:updateBoardSchema}),
        output:boardResult,
        run:(actor,{boardId,fields})=>boards.update(actor,boardId,fields),
      }),
      entityTool(access,{
        name:'getBoardSprints',description:'List sprints of a Scrum board with optional state filtering.',
        group:'read',action:'board.read',input:board.merge(sprintListSchema).strict(),
        output:pageResultSchema(sprintResult),
        run:(actor,{boardId,...page})=>sprints.list(actor,boardId,page),
      }),
      entityTool(access,{
        name:'createSprint',destructive:false,description:'Create a planned sprint in a Scrum board.',
        group:'write',action:'sprint.configure',input:board.extend({fields:createSprintSchema}),
        output:sprintResult,
        run:(actor,{boardId,fields})=>sprints.create(actor,boardId,fields),
      }),
      entityTool(access,{
        name:'updateSprint',description:'Change the goal, name or dates of a sprint.',
        group:'write',action:'sprint.configure',input:sprint.extend({fields:updateSprintSchema}),
        output:sprintResult,
        run:(actor,{boardId,sprintId,fields})=>sprints.update(actor,boardId,sprintId,fields),
      }),
      entityTool(access,{
        name:'startSprint',idempotent:true,description:'Start a planned sprint on its Scrum board.',
        group:'write',action:'sprint.configure',input:sprint.extend({plan:startSprintSchema.optional()}),
        output:sprintResult,
        run:(actor,{boardId,sprintId,plan})=>sprints.start(actor,boardId,sprintId,plan),
      }),
      entityTool(access,{
        name:'completeSprint',idempotent:true,description:'Complete a sprint and move remaining work to a planned sprint or backlog.',
        group:'write',action:'sprint.configure',input:sprint.merge(completeSprintSchema),
        output:sprintResult,
        run:(actor,{boardId,sprintId,nextSprintId})=>sprints.complete(actor,boardId,sprintId,nextSprintId),
      }),
      entityTool(access,{
        name:'getFilters',description:'List saved TQL filters available to the caller.',
        group:'read',action:'query.search',input:pageSchema,
        output:pageResultSchema(querySavedFilterSchema),
        run:(actor,page)=>filters.list(actor,page,scoped(actor)),
      }),
      entityTool(access,{
        name:'getDashboards',description:'List dashboards visible to the caller.',
        group:'read',action:'dashboard.view',input:pageSchema,
        output:pageResultSchema(dashboardSummary),
        async run(actor,page){
          const result=await dashboards.list(actor,page,scoped(actor));
          return {...result,items:result.items.map(({id,name,columns,version})=>({id,name,columns,version}))};
        },
      }),
      entityTool(access,{
        name:'getProjectWorkflow',description:'Read the live and draft workflows, transition screens and the workflow editor URL.',
        group:'manage',readOnly:true,action:'workflow.manage',scope:'projectId',input:project,
        output:workflowResult,
        run:async (_actor,{projectId})=>({...await workflows.state(projectId),editorUrl:issuer()+'/projects/'+projectId+'/settings/workflow'}),
      }),
      entityTool(access,{
        name:'getIssueDevelopment',description:'Read linked branches, commits and pull requests for a visible issue.',
        group:'read',action:'vcs.view',scope:'issueKey',input:key,
        output:vcsDevelopmentSchema,
        run:(actor,{issueKey})=>development.panel(actor,issueKey),
      }),
      entityTool(access,{
        name:'getIssueDevelopmentItems',description:'Page through branches, commits or pull requests of an issue.',
        group:'read',action:'vcs.view',scope:'issueKey',input:key.merge(pageSchema).extend({kind:vcsDevelopmentKindSchema}).strict(),
        output:pageResultSchema(vcsDevelopmentItemSchema),
        run:(actor,{issueKey,kind,...page})=>development.page(actor,issueKey,kind,page),
      }),
    ];
  }
}

@Module({
  imports:[ProjectsModule,ComponentsModule,ReleasesModule,IssuesModule,FieldsModule,BoardsModule,QueryModule,
    DashboardModule,WorkflowModule,VcsModule],
  providers:[EntityTools],exports:[EntityTools],
})
export class EntityToolsModule {}
