import {readSiteSetting} from '../../core/site-settings';
import {projectKeyMatches} from '../../core/project-key-policy';
import {guestDirectoryFilter, requireProjectRoleRecipient} from '../../core/guest-access';
import {guestMemberRole} from '../../core/legacy-guest-admin';
import {registeredPerson, selectablePerson} from '../../core/selectable-people';
import {ReadQuotaResults} from '../../core/api-admission';
import { ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiExample, ApiResponse } from '../../core/api-schema';
import {
  Controller,
  Get,
  Header,
  Inject,
  Injectable,
  Module,
  Param,
  Patch,
  Post,
  Req,
} from '@nestjs/common';
import type { PoolClient } from 'pg';
import {z} from 'zod';
import {
  projectResultSchema, pageResultSchema, projectKeyPolicySchema,
  availableProjectFeatures, createProjectSchema,
  projectUpdateAction,
  updateProjectSchema,
  projectCatalogueQuerySchema, projectKeySchema,
  type Action,
  type Actor,
  searchPageSchema,
  type Project,
} from '@taskcup/shared';
import {
  AccessService,
  anyProject,
  registerProjectScope,
  ApiError,
  Database,
  parse,
  projectRoleHoldersSql,
  Require,
  type ActorRequest,
} from '../../core';

import { byName, queryPage, queryRelatedPages } from '../../core/pagination';
import {ProjectTrash, ProjectTrashController} from './trash';
import {ProjectCatalogue, ProjectCatalogueController} from './catalogue';
import {requireLiveMutationToken} from '../../core/token-admission';
import {featureModule as WorkflowModule} from '../workflow';
import {ProjectTemplates, ProjectTemplatesController} from './templates';
import {ProjectWorkTypes, ProjectWorkTypesController} from './work-types';
registerProjectScope('projectId', (id) => id);
registerProjectScope('projectKey', async (key, db) => {
  const {rows:[project]} = await db.pool.query<{id:string}>('SELECT project_id AS id FROM project_keys WHERE key=$1', [key]);
  return project?.id ?? null;
}, projectKeySchema);

const emptyQuery = z.object({}).strict();
type Connection = Pick<PoolClient, 'query'>;
type ProjectRow = Omit<Project, 'readActions'> & {readActions: Action[] | null; configuration: Partial<Project>};
const columns = `p.id,p.key,p.name,p.description,p.lead_id AS "leadId",lead.name AS "leadName",
  p.archived,allowed.actions,allowed."readActions",jsonb_strip_nulls(jsonb_build_object(
    'type',nullif(p.type,'software'),'management',nullif(p.management,'company'),
    'accessMode',nullif(p.access_mode,'private'),'defaultAssignee',CASE WHEN p.component_default_to_lead THEN 'projectLead' END,
    'url',p.url,'avatar',p.avatar,'categoryId',p.category_id,'categoryName',category.name,
    'features',nullif(p.features,'{}'::jsonb),'starred',CASE WHEN star.user_id IS NOT NULL THEN true END)) AS configuration`;
const missingProject = () =>
  new ApiError(404, 'NOT_FOUND', 'Project not found');

function presentProject({readActions, configuration, ...project}: ProjectRow): Project {
  return {...project, ...configuration, ...(readActions && {readActions})};
}
function checkFeatures(management: 'team' | 'company', features: Project['features']) {
  const available = availableProjectFeatures(management);
  if (features && Object.keys(features).some(feature => !available.some(item => item === feature)))
    throw new ApiError(400, 'INVALID_INPUT', 'Projects with shared configuration can only turn Timeline on or off');
}
function configurationConflict(error: unknown): never {
  if (typeof error === 'object' && error && 'code' in error) {
    if (error.code === '23505' && 'constraint' in error && ['projects_key_key','project_keys_pkey'].includes(String(error.constraint)))
      throw new ApiError(409, 'CONFLICT', 'Project key already exists');
    if (error.code === '23503' && 'constraint' in error && error.constraint === 'projects_category_id_fkey')
      throw new ApiError(404, 'NOT_FOUND', 'Project category not found');
  }
  throw error;
}
function checkAccessMode(management: string, mode: string | undefined) {
  if (management !== 'team' && mode && mode !== 'private')
    throw new ApiError(400, 'INVALID_INPUT', 'Access mode is only available in projects with project-local configuration');
}

const projectPageQuota = () => ReadQuotaResults(({items,...page}:Awaited<ReturnType<Projects['list']>>)=>({
  ...page,items:items.map(({actions:_actions,readActions:_readActions,...project})=>project),
}));

@Injectable()
export class Projects {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(ProjectTemplates) private readonly templates: ProjectTemplates,
  ) {}

  async lockForChange(
    client: PoolClient,
    id: string,
    actor: Actor,
    action: Action,
  ) {
    await this.access.requireProject(actor, action, id, client);
    const locked = await client.query<{key:string; leadId:string; management:'team'|'company'; accessMode:string}>(
      'SELECT key,lead_id AS "leadId",management,access_mode AS "accessMode" FROM projects WHERE id=$1 AND trashed_at IS NULL FOR UPDATE',
      [id],
    );
    if (!locked.rows[0]) throw missingProject();
    return locked.rows[0];
  }

  private readable(actor: Actor, action: Action, candidates: string, value: string | readonly string[]) {
    const allowed = this.access.accessibleProjects(actor, action, 'read', false, candidates);
    return {
      sql: `SELECT ${columns}, ${guestMemberRole('allowed.role','$1')} AS role FROM (${allowed.sql}) allowed
        JOIN projects p ON p.id=allowed.id JOIN users lead ON lead.id=p.lead_id
        LEFT JOIN project_categories category ON category.id=p.category_id
        LEFT JOIN project_stars star ON star.project_id=p.id AND star.user_id=$1`,
      values: [...allowed.values, value],
    };
  }

  async list(actor: Actor, query: unknown, action: Action = 'project.view', search?: string, count = false) {
    const pageInput = parse(projectCatalogueQuerySchema, query);
    const allowed = this.access.accessibleProjects(actor, action, 'read', true);
    const values = [...allowed.values];
    const filters: string[] = [];
    const bind = (value: string) => '$' + values.push(value);
    if (pageInput.type) filters.push('p.type=' + bind(pageInput.type));
    if (pageInput.categoryId) filters.push('p.category_id=' + bind(pageInput.categoryId));
    if (pageInput.starred !== undefined) filters.push((pageInput.starred === 'true' ? '' : 'NOT ') +
      'EXISTS (SELECT FROM project_stars star WHERE star.project_id=p.id AND star.user_id=$1)');
    const text = search ?? pageInput.q;
    if (text) {
      const q = bind(text);
      filters.push(`(strpos(lower(p.name),lower(${q}))>0 OR strpos(lower(p.key),lower(${q}))>0)`);
    }
    const source = {
      sql: `SELECT p.id,p.name FROM (${allowed.idsSql ?? allowed.sql}) allowed JOIN projects p ON p.id=allowed.id` +
        (filters.length ? ' WHERE ' + filters.join(' AND ') : ''),
      values,
      cursorContext: JSON.stringify([action,pageInput.type,pageInput.categoryId,pageInput.starred,text]),
    };
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const page = await queryPage<Pick<Project, 'id' | 'name'>>(this.db, source, {...pageInput, count}, byName, client);
      if (!page.items.length) return {...page, items: []};
      const details = this.readable(actor, action, 'SELECT unnest($4::uuid[])', page.items.map(({id}) => id));
      const {rows} = await client.query<ProjectRow>(details.sql, details.values);
      const byId = new Map(rows.map(row => [row.id, presentProject(row)]));
      return {...page, items: page.items.flatMap(({id}) => byId.get(id) ?? [])};
    });
  }

  async graphPages(actor:Actor,pages:readonly {limit:number;cursor?:string}[]) {
    const allowed = this.access.accessibleProjects(actor,'project.view','read',true);
    const permitted = `SELECT p.id,p.key,p.name,p.description,p.archived FROM (${allowed.idsSql ?? allowed.sql}) allowed
      JOIN projects p ON p.id=allowed.id`;
    return queryRelatedPages<Pick<Project,'id'|'key'|'name'|'description'|'archived'>>(this.db,
      {sql:'SELECT id,key,name,description,archived FROM permitted',values:allowed.values,ctes:[`permitted AS MATERIALIZED (${permitted})`]},
      pages.map(page=>({...page,parentId:null,cursorContext:permitted})),byName,['text','uuid']);
  }

  async detail(
    actor: Actor,
    id: string,
    client: Connection = this.db.pool,
    action: Action = 'project.view',
  ) {
    const readable = this.readable(actor, action, 'SELECT $4::uuid', id);
    const result = await client.query<ProjectRow>(readable.sql, readable.values);
    if (!result.rows[0]) throw missingProject();
    return presentProject(result.rows[0]);
  }

  async byKey(actor: Actor, key: string) {
    const readable = this.readable(actor, 'project.view', 'SELECT project_id FROM project_keys WHERE key=$4', key);
    const {rows:[row]} = await this.db.pool.query<ProjectRow>(readable.sql, readable.values);
    if (!row) throw missingProject();
    return presentProject(row);
  }

  async candidates(actor: Actor, query: unknown, projectId?: string, activeOnly = false) {
    const page = parse(searchPageSchema, query);
    const browse = await this.access.can(actor, 'permission-directory.people.browse');
    const roster = projectRoleHoldersSql('$2::uuid');
    const choices = await queryPage<{ id: string; name: string; active: boolean; serviceAccount:boolean }>(
      this.db,
      {
        sql: `SELECT u.id,u.name,u.active,u.service_account AS "serviceAccount" FROM users u CROSS JOIN directory_policy p
          WHERE ${registeredPerson('u')} AND ${guestDirectoryFilter('$3', 'u.id')}
          AND (${activeOnly ? 'u.active AND NOT u.service_account' : `u.active OR u.id IN (${roster})`}) AND ($4 OR u.id=$3 OR u.id IN (${roster}))
          AND ($1::text IS NULL OR strpos(lower(u.name),lower($1))>0 OR
            strpos(lower(directory_visible_email(u,p,$3)),lower($1))>0)`,
        values: [page.q, projectId ?? null, actor.id, browse],
      },
      page,
      byName,
    );
    return {...choices, items: choices.items.map(({active, serviceAccount, ...person}) => ({...person, active:active ? undefined : false, serviceAccount:serviceAccount || undefined}))};
  }
  private async assignLead(client: PoolClient, id: string, leadId: string) {
    await requireProjectRoleRecipient(client, 'admin', leadId);
    const result = await client.query(
      `INSERT INTO project_members(project_id,user_id,role)
      SELECT $1,id,'admin' FROM users WHERE id=$2 AND ${selectablePerson('users')}
      ON CONFLICT(project_id,user_id) DO UPDATE SET role=excluded.role`,
      [id, leadId],
    );
    if (!result.rowCount)
      throw new ApiError(404, 'NOT_FOUND', 'Active project lead not found');
  }
  private async requireIdentityManagement(actor: Actor, client: PoolClient) {
    if (!await this.access.can(actor,'projects.identity.manage',{},client,'write'))
      throw new ApiError(403,'FORBIDDEN','Permission denied');
  }
  async keyPolicy() {
    const {projectKeyFormat,projectKeyPattern,projectKeyMaxLength} = await readSiteSetting(this.db.pool,'advanced');
    return {projectKeyFormat,projectKeyPattern,projectKeyMaxLength};
  }
  async create(actor: Actor, body: unknown, options?: {reuseCatalogueTypes: boolean}) {
    const input = parse(createProjectSchema, body);
    const {key, name, description, leadId = actor.id, accessMode='private'} = input;
    return this.db.transaction(async (tx) => {
      const plan = await this.templates.plan(tx.client, actor, input);
      const {type, management} = plan;
      checkAccessMode(management, accessMode);
      checkFeatures(management, input.features);
      if (!await this.access.can(actor, 'project.create', {}, tx.client)) throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
      await requireLiveMutationToken(tx.client,actor);
      if (input.categoryId) {
        await this.requireIdentityManagement(actor,tx.client);
        // Self-service creation admits regular accounts, but category assignment is a site operation.
        await this.access.verifyAdminAction(actor,'projects.identity.manage',{client:tx.client});
      }
      const advanced = await readSiteSetting(tx.client, 'advanced', true);
      if (!(await projectKeyMatches(tx.client, advanced, key)))
        throw new ApiError(400, 'INVALID_INPUT', 'Project key does not match the site format');
      const result = await tx.client.query<{ id: string }>(
        `INSERT INTO projects(key,name,description,lead_id,type,management,access_mode,url,avatar,category_id,
          component_default_to_lead,features)
        SELECT $1,$2,$3,id,$5,$6,$7,$8,$9,$10,$11,$12 FROM users WHERE id=$4 AND ${selectablePerson('users')}
        ON CONFLICT(key) DO NOTHING RETURNING id`,
        [key, name, description, leadId, type, management, accessMode, input.url, input.avatar, input.categoryId,
          input.defaultAssignee === 'projectLead', input.features ?? {}],
      );
      const project = result.rows[0];
      if (!project) {
        if (
          !(
            await tx.client.query(
              `SELECT 1 FROM users WHERE id=$1 AND ${selectablePerson('users')}`,
              [leadId],
            )
          ).rowCount
        )
          throw new ApiError(404, 'NOT_FOUND', 'Active project lead not found');
        throw new ApiError(409, 'CONFLICT', 'Project key already exists');
      }
      await this.assignLead(tx.client, project.id, leadId);
      if (leadId !== actor.id)
        await this.assignLead(tx.client, project.id, actor.id);
      await this.templates.apply(tx, project.id, plan, options);
      await this.access.assertManagers(tx.client, [project.id]);
      tx.publish({
        type: 'project.created',
        payload: { projectId: project.id, actorId: actor.id },
      });
      return this.detail(actor, project.id, tx.client);
    }).catch(configurationConflict);
  }
  async update(actor: Actor, id: string, body: unknown) {
    const changes = parse(updateProjectSchema, body);
    const action = projectUpdateAction(changes);
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client, changes.leadId || changes.accessMode ? 'exclusive' : 'shared');
      if (changes.archived !== undefined) await this.access.lockProjectArchive(tx.client, id, 'exclusive');
      const locked = await this.lockForChange(tx.client, id, actor, action);
      await requireLiveMutationToken(tx.client,actor,id);
      if (changes.categoryId !== undefined || changes.key !== undefined)
        await this.requireIdentityManagement(actor,tx.client);
      if (changes.key && changes.key !== locked.key) {
        if (!await projectKeyMatches(tx.client, await readSiteSetting(tx.client, 'advanced', true), changes.key))
          throw new ApiError(400, 'INVALID_INPUT', 'Project key does not match the site format');
        const reserved = await tx.client.query('SELECT FROM project_keys WHERE key=$1 AND project_id<>$2',[changes.key,id]);
        if (reserved.rowCount) throw new ApiError(409, 'CONFLICT', 'Project key already exists');
      }
      checkAccessMode(locked.management, changes.accessMode);
      checkFeatures(locked.management, changes.features);
      if (changes.leadId) {
        await this.access.requireRoleGrant(actor, id, 'admin', tx.client);
        await this.assignLead(tx.client, id, changes.leadId);
        await this.access.assertManagers(tx.client, [id]);
      }
      await tx.client.query(
        `UPDATE projects SET name=coalesce($2,name),description=coalesce($3,description),
        lead_id=coalesce($4,lead_id),archived=coalesce($5,archived),key=coalesce($6,key),type=coalesce($7,type),
        access_mode=coalesce($8,access_mode),component_default_to_lead=coalesce($9,component_default_to_lead),
        url=CASE WHEN $10 THEN $11 ELSE url END,avatar=CASE WHEN $12 THEN $13 ELSE avatar END,
        category_id=CASE WHEN $14 THEN $15 ELSE category_id END,features=features || $16::jsonb WHERE id=$1`,
        [id, changes.name, changes.description, changes.leadId, changes.archived, changes.key, changes.type,
          changes.accessMode, changes.defaultAssignee === undefined ? null : changes.defaultAssignee === 'projectLead',
          'url' in changes, changes.url, 'avatar' in changes, changes.avatar, 'categoryId' in changes, changes.categoryId,
          changes.features ?? {}],
      );
      tx.publish({
        type: changes.archived ? 'project.archived' : 'project.updated',
        payload: { projectId: id, actorId: actor.id },
      });
      if (changes.accessMode && changes.accessMode !== locked.accessMode)
        tx.publish({type:'permissions.changed', payload:{projectId:id}});
      return this.detail(actor, id, tx.client, action);
    }).catch(configurationConflict);
  }
}
@Controller('projects')
class ProjectsController {
  constructor(@Inject(Projects) private readonly projects: Projects) {}
  @ApiResponse(pageResultSchema(projectResultSchema))
  @projectPageQuota()
  @Get()
  @ApiExample({scope:'read',query:{limit:'1'}})
  @Require('project.list')
  list(@Req() req: ActorRequest, @ApiQuery(projectCatalogueQuerySchema) query: unknown) {
    return this.projects.list(req.actor, query);
  }
  @ApiResponse(pageResultSchema(projectResultSchema))
  @projectPageQuota()
  @Get('settings')
  @Require('project.settings.list')
  settingsList(@Req() req: ActorRequest, @ApiQuery(projectCatalogueQuerySchema) query: unknown) {
    return this.projects.list(req.actor, query, 'project.settings.view');
  }
  @Get('candidates')
  @Require('project.members.manage', anyProject)
  candidates(@Req() req: ActorRequest, @ApiQuery(searchPageSchema) query: unknown) {
    return this.projects.candidates(req.actor, query);
  }
  @Get('key-policy')
  @Require('project.create')
  @Header('Cache-Control','private, no-store')
  @ApiResponse(projectKeyPolicySchema)
  keyPolicy(@ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery,query);
    return this.projects.keyPolicy();
  }
  @ApiResponse(projectResultSchema)
  @ApiAdditionalResponse(503)
  @Post()
  @Require('project.create')
  create(@Req() req: ActorRequest, @ApiBody(createProjectSchema) body: unknown) {
    return this.projects.create(req.actor, body);
  }
  @ApiResponse(projectResultSchema)
  @Get('by-key/:projectKey')
  @Require('project.view', 'projectKey')
  byKey(@Req() req: ActorRequest, @ApiParam('projectKey',projectKeySchema) key: string) {
    return this.projects.byKey(req.actor, key);
  }
  @ApiResponse(projectResultSchema)
  @Get(':projectId/settings')
  @Require('project.settings.view', 'projectId')
  settings(@Req() req: ActorRequest, @Param('projectId') id: string) {
    return this.projects.detail(
      req.actor,
      id,
      undefined,
      'project.settings.view',
    );
  }
  @ApiResponse(projectResultSchema)
  @Get(':projectId')
  @Require('project.view', 'projectId')
  detail(@Req() req: ActorRequest, @Param('projectId') id: string) {
    return this.projects.detail(req.actor, id);
  }
  @ApiResponse(projectResultSchema)
  @Patch(':projectId')
  @Require('project.update', 'projectId')
  update(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @ApiBody(updateProjectSchema) body: unknown,
  ) {
    return this.projects.update(req.actor, id, body);
  }
}
@Module({
  imports: [WorkflowModule],
  controllers: [ProjectTrashController, ProjectCatalogueController, ProjectTemplatesController, ProjectWorkTypesController, ProjectsController],
  providers: [Projects, ProjectTrash, ProjectCatalogue, ProjectTemplates, ProjectWorkTypes],
  exports: [Projects, ProjectWorkTypes],
})
export class ProjectsModule {}
export { ProjectsModule as featureModule, ProjectWorkTypes };
