import { ApiBody, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Controller, Delete, Get, HttpCode, Inject, Module, Param, Patch, Post, Put, Req,
} from '@nestjs/common';
import {
  createPermissionLevelSchema, idSchema, issueSecurityCreationOptionsSchema, pageSchema, setIssueLevelSchema, updatePermissionLevelSchema,
  type Actor, type IssueLevelSelection, type IssueSecurityCreationOptions, type PermissionLevel,
} from '@taskcup/shared';
import {z} from 'zod';
import {
  AccessService, ApiError, Database, Require, registerProjectScope, parse,
  type ActorRequest, type Transaction,
} from '../../core';
import {lockIssueConfiguration, lockProjectIssueConfiguration} from '../../core/issue-configuration';
import {byName, queryPage} from '../../core/pagination';
import {validatePrincipals} from '../../core/permission-principals';
import {requireLiveMutationToken} from '../../core/token-admission';
import {AdminIssueSecurityController, ProjectIssueSecurityController, RestProjectIssueSecurityScheme} from './scheme-routes';
import {IssueSecuritySchemes, IssueSecurityTransfer} from './security-schemes';
import {
  featureModule as IssuesModule, IssueHierarchy, IssueReader, IssueScopeErrors,
  registerIssueExtension, requireFieldsOnScreen, requireScreenValues, visibleIssues,
} from '../issues';
import {resolveIssueScreens} from '../screens';

registerIssueExtension({
  key: 'securityLevelId',
  async present(issues, _actor, client) {
    const ids = issues.filter(issue => 'descriptionDocument' in issue).map(issue => issue.id);
    if (!ids.length) return new Map();
    const {rows} = await client.query<{id: string; level: string | null}>(
      'SELECT id,effective_issue_security_level(security_level_id) AS level FROM issues WHERE id=ANY($1::uuid[]) AND security_level_id IS NOT NULL',
      [ids],
    );
    return new Map(rows.map(({id, level}) => [id, level]));
  },
});

registerProjectScope('levelId', async (id, db) => {
  const {rows: [level]} = await db.pool.query<{project_id: string}>(
    'SELECT project_id FROM permission_levels WHERE id=$1', [id]);
  return level?.project_id ?? null;
});

const missingLevel = () => new ApiError(404, 'NOT_FOUND', 'Security level not found');
const emptyQuery = z.object({}).strict();

@Controller('projects/:projectId/permission-levels')
@Require('permissions.manage', 'projectId')
class ProjectLevels {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  @Get()
  async list(@Param('projectId') projectId: string, @ApiQuery(pageSchema) input: unknown) {
    const result = await queryPage<Omit<PermissionLevel, 'description'> & {description: string | null}>(this.db, {
      sql: `SELECT l.id,l.name,l.principals,s.description FROM permission_levels l
        LEFT JOIN issue_security_scheme_levels s ON s.id=l.scheme_level_id WHERE l.project_id=$1 AND NOT l.retiring AND NOT l.system_managed`,
      values: [projectId],
    }, parse(pageSchema,input), byName);
    return {...result, items: result.items.map(({description, ...level}) => description ? {...level, description} : level)};
  }

  @Get('create-options')
  @Require('issue.create', 'projectId')
  @ApiResponse(issueSecurityCreationOptionsSchema)
  async creationOptions(@Req() req: ActorRequest, @Param('projectId') projectId: string,
    @ApiQuery(emptyQuery) query: unknown): Promise<IssueSecurityCreationOptions> {
    parse(emptyQuery, query);
    const actor = req.actor;
    const canSet = await this.access.can(actor, 'permissions.security', {projectId});
    if (!canSet) return {defaultLevelId: null, levels: [], canSet};
    const {rows: [options]} = await this.db.pool.query<IssueSecurityCreationOptions>(
      `WITH subject AS MATERIALIZED (SELECT permission_subjects($2,$1,$3) AS tokens)
       SELECT count(*)>0 AS "canSet",
         (array_agg(l.id) FILTER (WHERE l.is_default AND l.principals && s.tokens))[1] AS "defaultLevelId",
         coalesce(jsonb_agg(jsonb_build_object('id',l.id,'name',l.name) ORDER BY l.name,l.id)
           FILTER (WHERE l.principals && s.tokens),'[]') AS levels
       FROM permission_levels l CROSS JOIN subject s WHERE l.project_id=$1 AND NOT l.retiring AND NOT l.system_managed`,
      [projectId, actor.id, actor.sysadmin],
    );
    return options!;
  }

  private change<T>(actor: Actor, projectId: string, apply: (tx: Transaction) => Promise<T>) {
    return this.db.transaction(async tx => {
      await this.access.lockPermissionChanges(tx.client);
      await this.access.requireProject(actor,'permissions.manage',projectId,tx.client);
      if ((await tx.client.query('SELECT 1 FROM project_issue_security_schemes WHERE project_id=$1', [projectId])).rowCount)
        throw new ApiError(409, 'SECURITY_SCHEME_SHARED', 'Manage shared security levels in system administration');
      const result = await apply(tx);
      tx.publish({type:'permissions.changed',payload:{projectId}});
      return result;
    });
  }

  @Post()
  create(@Req() req: ActorRequest, @Param('projectId') projectId: string, @ApiBody(createPermissionLevelSchema) input: unknown) {
    const {name,principals} = parse(createPermissionLevelSchema,input);
    return this.change(req.actor, projectId, async ({client}) => {
      await validatePrincipals(client,principals,true);
      const {rows:[level]} = await client.query<PermissionLevel>(
        `INSERT INTO permission_levels(project_id,name,principals) VALUES($1,$2,$3)
         ON CONFLICT(project_id,name) WHERE NOT retiring DO NOTHING RETURNING id,name,principals`, [projectId,name,principals]);
      if (!level) throw new ApiError(409,'CONFLICT','Security level name already exists');
      return level;
    });
  }

  @Patch(':levelId')
  update(@Req() req: ActorRequest, @Param('projectId') projectId: string, @Param('levelId') id: string, @ApiBody(updatePermissionLevelSchema) input: unknown) {
    parse(idSchema,id);
    const {name,principals} = parse(updatePermissionLevelSchema,input);
    return this.change(req.actor, projectId, async ({client}) => {
      if (principals) await validatePrincipals(client,principals,true);
      if (name && (await client.query('SELECT 1 FROM permission_levels WHERE project_id=$1 AND id<>$2 AND name=$3 AND NOT retiring',
        [projectId,id,name])).rowCount)
        throw new ApiError(409,'CONFLICT','Security level name already exists');
      const {rows:[level]} = await client.query<PermissionLevel>(
        `UPDATE permission_levels SET name=coalesce($3,name),principals=coalesce($4,principals)
         WHERE project_id=$1 AND id=$2 AND NOT retiring AND NOT system_managed RETURNING id,name,principals`, [projectId,id,name,principals]);
      if (!level) throw missingLevel();
      return level;
    });
  }

  @Delete(':levelId')
  @HttpCode(204)
  remove(@Req() req: ActorRequest, @Param('projectId') projectId: string, @Param('levelId') id: string) {
    parse(idSchema,id);
    return this.change(req.actor, projectId, async ({client}) => {
      if ((await client.query('SELECT 1 FROM issues WHERE project_id=$1 AND security_level_id=$2 LIMIT 1',[projectId,id])).rowCount)
        throw new ApiError(409,'CONFLICT','Security level is assigned to issues');
      if (!(await client.query('DELETE FROM permission_levels WHERE project_id=$1 AND id=$2 AND NOT retiring AND NOT system_managed',[projectId,id])).rowCount)
        throw missingLevel();
    });
  }
}

@Controller('issues/:issueKey/security')
@IssueScopeErrors()
@Require('issue.view','issueKey')
class IssueLevels {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueReader) private readonly reader: IssueReader,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
  ) {}

  @Get()
  async current(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiQuery(emptyQuery) input: unknown): Promise<IssueLevelSelection> {
    parse(emptyQuery,input);
    const {id,projectId,type,archivedAt} = await this.reader.findReadable(req.actor,{key});
    // Archived issues keep a read-only security level; deleted issues stay hidden.
    const visible = visibleIssues(this.access,req.actor,true);
    const canSet = !archivedAt && !type.subtask && await this.access.can(req.actor,'permissions.security',{projectId,issueId:id}, this.db.pool, 'write');
    const edit = canSet ? (await resolveIssueScreens(this.db.pool, projectId, type.id)).edit : null;
    const allowed = canSet && (!edit || edit.tabs.some(tab => tab.fields.includes('securityLevelId')));
    const {rows:[selection]} = await this.db.pool.query<IssueLevelSelection>(
      `SELECT l.id AS "levelId",CASE WHEN l.id IS NOT NULL THEN jsonb_build_object('id',l.id,'name',l.name) END AS level,
         CASE WHEN $${visible.values.length+2}::boolean THEN
           (SELECT coalesce(jsonb_agg(jsonb_build_object('id',v.id,'name',v.name) ORDER BY v.name,v.id),'[]'::jsonb)
            FROM permission_levels v WHERE v.project_id=i.project_id AND NOT v.retiring AND NOT v.system_managed
              AND v.principals && permission_subjects($${visible.values.length+3},i.project_id,$${visible.values.length+4})) ELSE '[]'::jsonb END AS levels
       FROM (${visible.sql}) i LEFT JOIN permission_levels l ON l.id=effective_issue_security_level(i.security_level_id)
       WHERE i.id=$${visible.values.length+1} AND i.deleted_at IS NULL`, [...visible.values,id,allowed,req.actor.id,req.actor.sysadmin]);
    if (!selection) throw new ApiError(404,'NOT_FOUND','Issue not found');
    return selection;
  }

  @Require('permissions.security','issueKey')
  @Put()
  @HttpCode(204)
  async assign(@Req() req: ActorRequest, @Param('issueKey') key: string, @ApiBody(setIssueLevelSchema) input: unknown) {
    const {levelId} = parse(setIssueLevelSchema,input);
    await this.db.transaction(async tx => {
      await lockIssueConfiguration(tx.client);
      const scope = await this.reader.find(req.actor,{key},tx.client);
      await lockProjectIssueConfiguration(tx.client, scope.projectId);
      await this.access.lockPermissionChanges(tx.client);
      await this.hierarchy.lockProject(tx.client,scope.projectId);
      const issue = await this.reader.find(req.actor,{id:scope.id},tx.client,true);
      await this.access.requireProject(req.actor,'permissions.security',issue.projectId,tx.client,issue.id);
      const {edit} = await resolveIssueScreens(tx.client, issue.projectId, issue.typeId);
      if (edit) {
        await requireLiveMutationToken(tx.client, req.actor, issue.projectId);
        requireFieldsOnScreen(['securityLevelId'], edit);
      }
      if (issue.type.subtask && (await tx.client.query(`SELECT FROM issues c JOIN issues p ON p.id=c.parent_id
        WHERE c.id=$1 AND p.security_level_id IS NOT DISTINCT FROM $2::uuid AND c.security_level_id IS NOT DISTINCT FROM $2::uuid`,
      [issue.id,levelId])).rowCount) return;
      await this.hierarchy.validateSecurityLevel(tx.client, req.actor, issue, levelId);
      await this.hierarchy.setSecurityLevel(tx,req.actor,issue,levelId);
      if (edit) await requireScreenValues(tx.client, issue.id, issue.projectId, issue.type, edit);
    });
  }
}

@Module({
  imports: [IssuesModule],
  providers: [IssueSecuritySchemes, IssueSecurityTransfer],
  controllers: [ProjectLevels, IssueLevels, AdminIssueSecurityController, ProjectIssueSecurityController, RestProjectIssueSecurityScheme],
})
export class featureModule {}
