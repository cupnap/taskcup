import {Controller, Delete, Get, HttpCode, Inject, Injectable, Patch, Post, Req} from '@nestjs/common';
import {
  createProjectSchema, createProjectTemplateSchema, defaultProjectName, idSchema, pageResultSchema, projectTemplateIdSchema, projectTemplateSchema,
  projectTemplateManagementSchema, searchPageSchema, updateProjectTemplateSchema, type Actor, type AppLocale, type BuiltInProjectTemplate,
  type ProjectTemplate, type ProjectTemplateAccess, type ProjectTemplateManagement,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {z} from 'zod';
import {AccessService, ApiError, Database, parse, Require, UnscopedParams, type ActorRequest, type Transaction} from '../../core';
import {ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {validatePrincipals} from '../../core/permission-principals';
import {requireLiveMutationToken} from '../../core/token-admission';
import {awaitConfirmation, closedFieldNames, closedFields, withdrawProjectFields} from '../customfields';
import {WorkflowPublication} from '../workflow';
import {configuredIssueSelection, installIssueSchemes, installTypeDefinitions, isolateTeamSchemes,
  shareConfiguration, type SharedSource} from './template-configuration';
import {presetWorkflow, projectPresets, projectPresetSummaries, type TemplatePreset} from './templates-presets';
import {installSnapshotFields, installWorkflow, remapWorkflow, snapshot, type TemplateBoard, type TemplateSnapshot} from './template-snapshot';

type Create = z.output<typeof createProjectSchema>;
type Save = z.output<typeof createProjectTemplateSchema>;
type Edit = z.output<typeof updateProjectTemplateSchema>;
type Asset = ProjectTemplate & {configuration:TemplateSnapshot};
type CreationPlan = {
  type:ProjectTemplate['type']; management:NonNullable<ProjectTemplate['management']>;
  preset?:TemplatePreset; template?:TemplateSnapshot; source?:SharedSource;
  overrideAssignment:boolean; language:AppLocale;
};
const missing = () => new ApiError(404,'NOT_FOUND','Project template not found');
const missingProject = () => new ApiError(404,'NOT_FOUND','Project not found');
const templateConflict = () => new ApiError(409,'CONFLICT','Project template and project configuration do not match');
const nameConflict = () => new ApiError(409,'CONFLICT','Project template name already exists');
const templateSummary = 't.id,t.name,t.description,t.type,t.management,false AS "builtIn"';
const managementFields = templateSummary+",t.configuration->'access' AS access";
// Legacy snapshots have no access property. User and group tokens come from
// the live directory policy, including inherited memberships and active users.
const templateAvailable = `(coalesce(jsonb_typeof(t.configuration->'access'),'null')='null' OR (
  'authenticated'=ANY(viewer.subjects) AND ('sysadmin'=ANY(viewer.subjects) OR
  ARRAY(SELECT 'user:' || permitted.id FROM jsonb_array_elements_text(t.configuration#>'{access,userIds}') AS permitted(id)
        UNION ALL SELECT 'group:' || permitted.id FROM jsonb_array_elements_text(t.configuration#>'{access,groupIds}') AS permitted(id))
    && viewer.subjects)))`;

function validateTemplateAccess(client:PoolClient, access:ProjectTemplateAccess|undefined) {
  if (access) return validatePrincipals(client,[...access.userIds.map(id=>'user:'+id),...access.groupIds.map(id=>'group:'+id)]);
}

@Injectable()
export class ProjectTemplates {
  constructor(@Inject(Database) private readonly db:Database, @Inject(AccessService) private readonly access:AccessService,
    @Inject(WorkflowPublication) private readonly publication:WorkflowPublication) {}

  list(actor:Actor, input:unknown) {
    const page = parse(searchPageSchema,input);
    const presets = projectPresetSummaries(actor.language ?? 'en');
    return queryPage<ProjectTemplate>(this.db,{sql:`SELECT * FROM (
        SELECT p.id,p.name,p.description,p.type,NULL::text AS management,true AS "builtIn"
        FROM jsonb_to_recordset($1::jsonb) p(id text,name text,description text,type text)
        UNION ALL SELECT t.id::text,t.name,t.description,t.type,t.management,false FROM project_templates t
        CROSS JOIN (SELECT permission_subjects($3,NULL,$4) AS subjects OFFSET 0) viewer WHERE ${templateAvailable}
      ) templates WHERE $2::text IS NULL OR strpos(lower(name),lower($2))>0`,
      values:[JSON.stringify(presets),page.q,actor.id,actor.sysadmin]},page,byName).then(result=>({...result,
        items:result.items.map(({management,...item})=>({...item,...(management && {management})}))}));
  }

  private async requireManager(actor:Actor, client:PoolClient) {
    if (!await this.access.can(actor,'projects.templates.manage',{},client))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
    await requireLiveMutationToken(client,actor);
  }

  private async source(client:PoolClient, actor:Actor, id:string) {
    // The source can contain private workflows and custom field configuration.
    if (!await this.access.can(actor,'project.view',{projectId:id},client)) throw missingProject();
    await this.access.requireProject(actor,'permissions.manage',id,client);
    await this.access.requireProject(actor,'workflow.manage',id,client);
    const {rows:[source]} = await client.query<SharedSource>(`SELECT p.id,p.type,p.management,w.live AS workflow,
      w.shared_scheme_id AS "sharedSchemeId",w.draft
      FROM projects p JOIN workflow_schemes w ON w.project_id=p.id WHERE p.id=$1 FOR UPDATE OF w`,[id]);
    if (!source) throw missingProject();
    return source;
  }

  create(actor:Actor, input:Save) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      if (!await this.access.can(actor,'project.view',{projectId:input.sourceProjectId},client)) throw missingProject();
      await lockIssueConfiguration(client);
      await lockProjectIssueConfiguration(client,input.sourceProjectId,'write');
      await this.access.lockPermissionChanges(client,'shared');
      await this.requireManager(actor,client);
      const source = await this.source(client,actor,input.sourceProjectId);
      await validateTemplateAccess(client,input.access);
      const configuration = {...await snapshot(client,source.id,source.workflow),access:input.access ?? null};
      const {rows:[template]} = await client.query<ProjectTemplate>(`INSERT INTO project_templates(name,description,type,management,configuration)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id,name,description,type,management,false AS "builtIn"`,
        [input.name,input.description,source.type,source.management,configuration]);
      if (!template) throw nameConflict();
      tx.publish({type:'projects.template.changed',payload:{templateId:template.id,actorId:actor.id,operation:'created'}});
      return {...template,...closedFieldNames(await closedFields(client,source.id))};
    });
  }

  async manage(id:string) {
    const {rows:[template]} = await this.db.pool.query<ProjectTemplateManagement>(`SELECT ${managementFields}
      FROM project_templates t WHERE t.id=$1`,[id]);
    if (!template) throw missing();
    return template;
  }

  async edit(actor:Actor, id:string, input:Edit) {
    try {
      return await this.db.transaction(async ({client,publish}) => {
        await this.access.lockPermissionChanges(client,'shared');
        await this.requireManager(actor,client);
        await validateTemplateAccess(client,input.access);
        const {rows:[template]} = await client.query<ProjectTemplateManagement>(`UPDATE project_templates t
          SET name=coalesce($2,t.name),description=coalesce($3,t.description),configuration=CASE WHEN $4 THEN
            jsonb_set(t.configuration,'{access}',$5::jsonb) ELSE t.configuration END
          WHERE t.id=$1 RETURNING ${managementFields}`,
          [id,input.name,input.description,input.access!==undefined,JSON.stringify(input.access ?? null)]);
        if (!template) throw missing();
        publish({type:'projects.template.changed',payload:{templateId:id,actorId:actor.id,operation:'updated'}});
        return template;
      });
    } catch (error) {
      if (typeof error==='object' && error && 'constraint' in error && error.constraint==='project_templates_by_name') throw nameConflict();
      throw error;
    }
  }

  remove(actor:Actor, id:string) {
    return this.db.transaction(async ({client,publish}) => {
      await this.requireManager(actor,client);
      if (!(await client.query('DELETE FROM project_templates WHERE id=$1',[id])).rowCount) throw missing();
      publish({type:'projects.template.changed',payload:{templateId:id,actorId:actor.id,operation:'deleted'}});
    });
  }

  async plan(client:PoolClient, actor:Actor, input:Create):Promise<CreationPlan> {
    if (input.templateId && input.shareConfigurationFrom)
      throw new ApiError(400,'INVALID_INPUT','Choose a template or a project to share configuration with');
    await lockIssueConfiguration(client);
    let sharedSchemeId:string|null = null;
    if (input.shareConfigurationFrom) {
      if (!await this.access.can(actor,'project.view',{projectId:input.shareConfigurationFrom},client)) throw missingProject();
      const {rows:[source]} = await client.query<{schemeId:string|null}>(
        'SELECT shared_scheme_id AS "schemeId" FROM workflow_schemes WHERE project_id=$1',[input.shareConfigurationFrom]);
      sharedSchemeId = source?.schemeId ?? null;
      if (sharedSchemeId) await client.query('SELECT 1 FROM shared_workflow_schemes WHERE id=$1 FOR SHARE',[sharedSchemeId]);
      await lockProjectIssueConfiguration(client,input.shareConfigurationFrom,'write');
    }
    await this.access.lockPermissionChanges(client,'shared');
    const overrides = {overrideAssignment:input.defaultAssignee!==undefined,language:actor.language ?? 'en'};
    if (input.shareConfigurationFrom) {
      const source = await this.source(client,actor,input.shareConfigurationFrom);
      if (source.sharedSchemeId!==sharedSchemeId) throw templateConflict();
      if (source.management!=='company' || input.management==='team' || (input.type && input.type!==source.type))
        throw templateConflict();
      return {...overrides,type:source.type,management:'company',source};
    }
    const {templateId} = input;
    if (!templateId) return {...overrides,type:input.type ?? 'software',management:input.management ?? 'company'};
    if (!idSchema.safeParse(templateId).success) {
      const preset = projectPresets[templateId as BuiltInProjectTemplate];
      if (input.type && input.type!==preset.type) throw templateConflict();
      return {...overrides,type:preset.type,management:input.management ?? 'company',preset};
    }
    const {rows:[template]} = await client.query<Asset>(`SELECT t.type,t.management,t.configuration FROM project_templates t
      CROSS JOIN (SELECT permission_subjects($2,NULL,$3) AS subjects OFFSET 0) viewer
      WHERE t.id=$1 AND ${templateAvailable} FOR SHARE OF t`,[templateId,actor.id,actor.sysadmin]);
    if (!template) throw missing();
    if ((input.type && input.type!==template.type) || (input.management && input.management!==template.management))
      throw templateConflict();
    return {...overrides,type:template.type,management:template.management!,template:template.configuration};
  }

  async apply(tx:Transaction, projectId:string, plan:CreationPlan, options?:{reuseCatalogueTypes:boolean}) {
    const {client} = tx;
    const {preset,template,source,type,management} = plan;
    if (source) {
      const shared = await shareConfiguration(client,projectId,source);
      const board:TemplateBoard = shared.board ?? {name:defaultProjectName('board'),stockName:true,kind:'kanban'};
      await installWorkflow(tx,this.publication,projectId,shared.workflow,board,shared.id);
      return;
    }
    const team = management==='team';
    if (!team && !preset && !template) {
      if (type==='business') await client.query("UPDATE boards SET kind='kanban' WHERE project_id=$1",[projectId]);
      return;
    }
    const {typeIds,defaultTypeId,priorityIds,defaultPriorityId} = await configuredIssueSelection(client,projectId,template,preset?.types,preset?.defaultType);
    // Imports keep the catalogue IDs offered by preview. Only new source types belong to the team.
    const copyTypes = team && !options?.reuseCatalogueTypes;
    const typeMappings = await installTypeDefinitions(client,projectId,template,typeIds,copyTypes);
    const mapped = (id:string) => typeMappings.get(id) ?? id;
    if (copyTypes) await client.query('UPDATE issue_types SET available=false,is_default=false WHERE project_id=$1',[projectId]);
    const schemes = await installIssueSchemes(client,projectId,typeIds.map(mapped),mapped(defaultTypeId),priorityIds,defaultPriorityId);
    if (team) await isolateTeamSchemes(client,projectId,schemes);
    if (template) {
      const fields = await installSnapshotFields(client,projectId,template,typeMappings);
      // The rules over a field hidden in the source wait here for an administrator. Its copy is hidden as well, a shared field is not.
      const closed = template.closedFields ?? [];
      await withdrawProjectFields(tx,projectId,closed.flatMap(id=>fields.has(id) ? [{id:fields.get(id)!,hidden:true}] : []));
      await awaitConfirmation(client,projectId,closed.filter(id=>!fields.has(id)));
      await installWorkflow(tx,this.publication,projectId,remapWorkflow(template.workflow,typeMappings,fields),template.board);
      await client.query(`UPDATE projects SET features=$2::jsonb || features,
        component_default_to_lead=CASE WHEN $3 THEN component_default_to_lead ELSE $4 END WHERE id=$1`,
        [projectId,template.features,plan.overrideAssignment,template.assignLead]);
    } else if (preset) {
      const {rows:[names]} = await client.query<{board:string;workflow:string}>(`SELECT
        localization_provisioned_name('board',$1) AS board,localization_provisioned_name('workflow',$2) AS workflow`,
        [defaultProjectName('board',plan.language),defaultProjectName('workflow',plan.language)]);
      const board = {name:names!.board,stockName:true,kind:preset.board};
      await installWorkflow(tx,this.publication,projectId,presetWorkflow(preset,plan.language,names!.workflow),board);
    } else if (type==='business') {
      await client.query("UPDATE boards SET kind='kanban' WHERE project_id=$1",[projectId]);
    }
  }
}

@Controller('projects/templates')
export class ProjectTemplatesController {
  constructor(@Inject(ProjectTemplates) private readonly templates:ProjectTemplates) {}

  @Get()
  @Require('project.create')
  @ApiResponse(pageResultSchema(projectTemplateSchema))
  list(@Req() req:ActorRequest,@ApiQuery(searchPageSchema) query:unknown) {return this.templates.list(req.actor,query);}

  @Post()
  @Require('projects.templates.manage')
  @ApiResponse(projectTemplateSchema)
  create(@Req() req:ActorRequest,@ApiBody(createProjectTemplateSchema) body:unknown) {
    return this.templates.create(req.actor,parse(createProjectTemplateSchema,body));
  }

  @Get(':templateId')
  @UnscopedParams('templateId')
  @Require('projects.templates.manage')
  @ApiResponse(projectTemplateManagementSchema)
  manage(@ApiParam('templateId',idSchema) id:unknown) {return this.templates.manage(parse(idSchema,id));}

  @Patch(':templateId')
  @UnscopedParams('templateId')
  @Require('projects.templates.manage')
  @ApiResponse(projectTemplateManagementSchema)
  edit(@Req() req:ActorRequest,@ApiParam('templateId',idSchema) id:unknown,@ApiBody(updateProjectTemplateSchema) body:unknown) {
    return this.templates.edit(req.actor,parse(idSchema,id),parse(updateProjectTemplateSchema,body));
  }

  @Delete(':templateId')
  @UnscopedParams('templateId')
  @Require('projects.templates.manage')
  @HttpCode(204)
  remove(@Req() req:ActorRequest,@ApiParam('templateId',projectTemplateIdSchema) id:unknown) {
    return this.templates.remove(req.actor,parse(idSchema,id));
  }
}
