import {registeredPerson} from '../../core/selectable-people';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Controller,
  Get,
  Inject,
  Injectable,
  Module,
  Param,
  Patch,
  Post,
  Put,
  Req,
} from '@nestjs/common';
import {taskcupRecord,taskcupNumber,
  actions,
  actionRules,
  idSchema,
  issueKeySchema,
  nameSchema,
  pageSchema,
  permissionAssignmentSchema,
  permissionChangeSchema,
  permissionCopySchema,
  type Action,
  type Actor,
  type PermissionScheme,
} from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import {
  AccessService,
  ApiError,
  Database,
  Require,
  UnscopedParams,
  parse,
  type ActorRequest,
} from '../../core';
import { byName, queryPage } from '../../core/pagination';
import {emptyRestQuery, restPage, restPageInput, restPageQuery, restPageSchema, RestProjectScopeErrors, RestV3} from '../../core/rest-api';
import { validatePrincipals } from '../../core/permission-principals';
import { projectPermissionTable } from '../../core/permission-rules';
import { requireLiveAccountActor } from '../users';
import {RestMyPermissions, RestPermissions} from './rest';

const schemeRows = `SELECT s.id,s.name,s.version,
  (SELECT jsonb_object_agg(action,principals) FROM project_permission_rules WHERE scheme_id=s.id) AS rules FROM permission_schemes s`;
const teamPermission = 'SELECT 1 FROM project_team_configurations t WHERE t.permission_scheme_id=';
const schemeOptions = `SELECT id,name,version FROM permission_schemes s WHERE NOT EXISTS (${teamPermission}s.id)`;
const explanation = z
  .object({
    userId: idSchema,
    action: z.enum(actions as [Action, ...Action[]]),
    issueId: idSchema.optional(),
    issueKey: issueKeySchema.optional(),
  })
  .strict()
  .refine(({issueId, issueKey}) => !issueId || !issueKey);
type Connection = Pick<PoolClient, 'query'>;

@Injectable()
class Schemes {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async onModuleInit() {
    const defaults = actions.filter(action => actionRules[action].scope === 'project' && actionRules[action].configurable !== false).map(action => {
      const rule = actionRules[action];
      return {action, principals: [
        ...(rule.roles ?? []).map(role => 'role:' + role),
        ...(rule.sysadmin ? ['sysadmin'] : []),
        ...(rule.authenticated ? ['authenticated'] : []),
      ]} satisfies {action:Action;principals:string[]};
    });
    const extensionDefaults = defaults.filter(({action}) => actionRules[action].extensionRule);
    const legacyDefaults = defaults.filter(({action}) => !actionRules[action].extensionRule);
    await this.db.transaction(async ({client}) => {
      await this.access.lockPermissionChanges(client);
      // An existing row, including one with an empty array, records the administrator's choice.
      await client.query(
        `INSERT INTO permission_rules(scheme_id,action,principals)
         SELECT s.id,d.action,d.principals FROM permission_schemes s
         CROSS JOIN jsonb_to_recordset($1) AS d(action text,principals text[])
         ON CONFLICT (scheme_id,action) DO NOTHING`, [JSON.stringify(legacyDefaults)]);
      await client.query(`INSERT INTO permission_extension_actions(action,default_principals)
        SELECT d.action,d.principals FROM jsonb_to_recordset($1) AS d(action text,principals text[])
        ON CONFLICT(action) DO UPDATE SET default_principals=excluded.default_principals
        WHERE permission_extension_actions.default_principals IS DISTINCT FROM excluded.default_principals`,
      [JSON.stringify(extensionDefaults)]);
      await client.query(`INSERT INTO permission_extension_rules(scheme_id,action,principals)
        SELECT s.id,d.action,d.default_principals FROM permission_schemes s CROSS JOIN permission_extension_actions d
        ON CONFLICT(scheme_id,action) DO NOTHING`);
    });
  }

  async scheme(id: string, client: Connection = this.db.pool) {
    const {
      rows: [scheme],
    } = await client.query<PermissionScheme>(schemeRows + ' WHERE s.id=$1', [
      id,
    ]);
    if (!scheme)
      throw new ApiError(404, 'NOT_FOUND', 'Permission scheme not found');
    return scheme;
  }

  list(query: unknown) {
    return queryPage<PermissionScheme>(
      this.db,
      { sql: schemeRows },
      parse(pageSchema, query),
      byName,
    );
  }

  async current(
    projectId: string,
    query: unknown,
    client: Connection = this.db.pool,
  ) {
    const page = parse(pageSchema, query);
    const {
      rows: [row],
    } = await client.query<{ permission_scheme_id: string }>(
      'SELECT permission_scheme_id FROM projects WHERE id=$1',
      [projectId],
    );
    if (!row) throw new ApiError(404, 'NOT_FOUND', 'Project not found');
    const scheme = await this.scheme(row.permission_scheme_id, client);
    const options = await queryPage<
      Pick<PermissionScheme, 'id' | 'name' | 'version'>
    >(this.db, { sql: schemeOptions }, page, byName);
    return { scheme, schemes: options.items, nextCursor: options.nextCursor };
  }

  copy(actor: Actor, input: unknown) {
    const { sourceId, name } = parse(permissionCopySchema, input);
    return this.db.transaction(async ({ client }) => {
      await this.access.lockPermissionChanges(client);
      if (!actor.token?.pluginInstallationId) await requireLiveAccountActor(client, this.access, actor, 'permissions.admin');
      if ((await client.query(teamPermission+'$1',[sourceId])).rowCount)
        throw new ApiError(404,'NOT_FOUND','Permission scheme not found');
      await this.scheme(sourceId, client);
      const {
        rows: [copy],
      } = await client.query<{ id: string }>(
        'INSERT INTO permission_schemes(name) VALUES($1) ON CONFLICT(name) DO NOTHING RETURNING id',
        [name],
      );
      if (!copy)
        throw new ApiError(
          409,
          'CONFLICT',
          'Permission scheme name already exists',
        );
      await client.query(
        'INSERT INTO permission_rules SELECT $1,action,principals FROM permission_rules WHERE scheme_id=$2',
        [copy.id, sourceId],
      );
      await client.query(`INSERT INTO permission_extension_rules(scheme_id,action,principals)
        SELECT $1,action,principals FROM permission_extension_rules WHERE scheme_id=$2
        ON CONFLICT(scheme_id,action) DO UPDATE SET principals=excluded.principals`, [copy.id,sourceId]);
      return this.scheme(copy.id, client);
    });
  }

  change(actor: Actor, id: string, input: unknown) {
    parse(idSchema, id);
    const { version, rules } = parse(permissionChangeSchema, input);
    const entries = Object.entries(rules);
    if (
      entries.some(
        ([action]) =>
          !actions.includes(action as Action) ||
          actionRules[action as Action].scope !== 'project' ||
          actionRules[action as Action].configurable === false,
      )
    )
      throw new ApiError(400, 'INVALID_INPUT', 'Unknown project action');
    return this.db.transaction(async (tx) => {
      const { client } = tx;
      await this.access.lockPermissionChanges(client);
      if (!actor.token?.pluginInstallationId) await requireLiveAccountActor(client, this.access, actor, 'permissions.admin');
      const current = await this.scheme(id, client);
      if (current.version !== version)
        throw new ApiError(409, 'CONFLICT', 'Permission scheme has changed');
      await validatePrincipals(
        client,
        entries.flatMap(([, tokens]) => tokens),
      );
      for (const [action, tokens] of entries)
        await client.query(
          `INSERT INTO ${projectPermissionTable(action as Action)}(scheme_id,action,principals) VALUES($1,$2,$3)
          ON CONFLICT(scheme_id,action) DO UPDATE SET principals=excluded.principals`,
          [id, action, [...new Set(tokens)]],
        );
      await client.query(
        'UPDATE permission_schemes SET version=version+1 WHERE id=$1',
        [id],
      );
      const projects = await client.query<{ id: string }>(
        'SELECT id FROM projects WHERE permission_scheme_id=$1',
        [id],
      );
      const managers = rules['permissions.manage'];
      if (managers && current.rules['permissions.manage']?.some(principal => !managers.includes(principal)))
        await this.access.assertManagers(client, projects.rows.map(p => p.id));
      for (const project of projects.rows)
        tx.publish({
          type: 'permissions.changed',
          payload: { projectId: project.id },
        });
      return this.scheme(id, client);
    });
  }

  assign(actor: Actor, projectId: string, input: unknown) {
    const { schemeId } = parse(permissionAssignmentSchema, input);
    return this.db.transaction(async (tx) => {
      await this.access.lockPermissionChanges(tx.client);
      await this.access.requireProject(
        actor,
        'permissions.manage',
        projectId,
        tx.client,
      );
      if ((await tx.client.query(teamPermission+'$1 AND t.project_id<>$2',[schemeId,projectId])).rowCount)
        throw new ApiError(404,'NOT_FOUND','Permission scheme not found');
      if ((await tx.client.query('SELECT 1 FROM project_team_configurations WHERE project_id=$1 AND permission_scheme_id<>$2',
        [projectId,schemeId])).rowCount) throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own permission scheme');
      await this.scheme(schemeId, tx.client);
      await tx.client.query(
        'UPDATE projects SET permission_scheme_id=$1 WHERE id=$2',
        [schemeId, projectId],
      );
      await this.access.assertManagers(tx.client, [projectId]);
      tx.publish({ type: 'permissions.changed', payload: { projectId } });
      return this.current(projectId, {}, tx.client);
    });
  }

  async explain(admin: Actor, projectId: string, query: unknown) {
    const { userId, issueId: id, issueKey, action } = parse(explanation, query);
    const resolved = issueKey ? await this.access.resolveScope('issueKey', issueKey) : undefined;
    if (resolved && resolved.projectId !== projectId)
      throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
    const issueId = resolved?.issueId ?? id;
    const scope = { projectId, issueId };
    if (issueId && !(await this.access.can(admin, 'issue.view', scope)))
      throw new ApiError(404, 'NOT_FOUND', 'Issue not found');
    const canExplainSystem = await this.access.can(admin, 'permissions.admin');
    const systemGrant = {allowed: null, matched: [], principals: [], reason: 'sysadmin'};
    const {
      rows: [user],
    } = await this.db.pool.query<{ active: boolean; sysadmin: boolean }>(
      `SELECT active,sysadmin AND $2 AS sysadmin FROM users WHERE id=$1 AND ${registeredPerson('users')}`,
      [userId, canExplainSystem],
    );
    if (!user) throw new ApiError(404, 'NOT_FOUND', 'User not found');
    const actor = { id: userId, sysadmin: user.sysadmin, sessionId: '' };
    const empty = (reason: string) => ({
      allowed: false,
      matched: [],
      principals: [],
      reason,
    });
    if (!user.active) return empty('inactive');
    const allowed = await this.access.can(actor, action, scope);
    const rule = actionRules[action];
    if (rule.scope === 'global') {
      if (!canExplainSystem && !allowed && rule.sysadmin) return systemGrant;
      const principals = [
        ...(rule.sysadmin ? ['sysadmin'] : []),
        ...(rule.authenticated ||
        (rule.authenticatedWhen &&
          process.env[rule.authenticatedWhen] === 'true')
          ? ['authenticated']
          : []),
      ];
      return {
        allowed,
        matched: principals.filter(
          (p) => p === 'authenticated' || user.sysadmin,
        ),
        principals,
        reason: allowed ? 'granted' : 'no-match',
      };
    }
    if (issueId && !(await this.access.can(actor, 'issue.view', scope))) {
      if (!canExplainSystem && (await this.db.pool.query(
        `SELECT 1 FROM projects p JOIN permission_rules r ON r.scheme_id=p.permission_scheme_id
         WHERE p.id=$1 AND r.action='issue.view' AND 'sysadmin'=ANY(r.principals)`, [projectId])).rowCount)
        return systemGrant;
      return empty('hidden');
    }
    if (!allowed && await this.access.can(actor, action, scope, undefined, 'read'))
      return empty('project-archived');
    const {
      rows: [grant],
    } = await this.db.pool.query<{ principals: string[]; subjects: string[] }>(
      `SELECT r.principals,permission_subjects($1,p.id,$3)
        || CASE WHEN i.author_id=$1 THEN ARRAY['author'] ELSE '{}'::text[] END
        || CASE WHEN i.assignee_id=$1 THEN ARRAY['assignee'] ELSE '{}'::text[] END AS subjects
       FROM projects p JOIN ${projectPermissionTable(action)} r ON r.scheme_id=p.permission_scheme_id
       LEFT JOIN issues i ON i.id=$4 AND i.project_id=p.id WHERE p.id=$2 AND r.action=$5`,
      [userId, projectId, user.sysadmin, issueId ?? null, action],
    );
    const principals = grant?.principals ?? [];
    if (!canExplainSystem && !allowed && principals.includes('sysadmin')) return systemGrant;
    const matched = principals.filter((p) => grant?.subjects.includes(p));
    if (allowed && action === 'issue.view' && !issueId && !matched.length) {
      const visible = this.access.visibleIssues(actor);
      const project = '$' + (visible.values.length + 1);
      const user = '$' + (visible.values.length + 2);
      const {
        rows: [roles],
      } = await this.db.pool.query<{ author: boolean; assignee: boolean }>(
        `WITH mine AS NOT MATERIALIZED (SELECT * FROM (${visible.sql}) i WHERE i.project_id=${project})
         SELECT EXISTS(SELECT 1 FROM mine WHERE author_id=${user}) AS author,
                EXISTS(SELECT 1 FROM mine WHERE assignee_id=${user}) AS assignee`,
        [...visible.values, projectId, userId],
      );
      for (const token of ['author', 'assignee'] as const)
        if (principals.includes(token) && roles?.[token]) matched.push(token);
    }
    const needsIssue =
      !issueId && principals.some((p) => p === 'assignee' || p === 'author');
    return {
      allowed,
      matched,
      principals,
      reason: allowed ? 'granted' : needsIssue ? 'issue-required' : 'no-match',
    };
  }
}

@Controller('permissions/schemes')
@Require('permissions.admin')
class SchemeAdministration {
  constructor(@Inject(Schemes) private readonly schemes: Schemes) {}
  @Get() list(@ApiQuery(pageSchema) query: unknown) {
    return this.schemes.list(query);
  }
  @Post() copy(@Req() req: ActorRequest, @ApiBody(permissionCopySchema) input: unknown) {
    return this.schemes.copy(req.actor, input);
  }
  @Patch(':schemeId')
  @UnscopedParams('schemeId')
  change(@Req() req: ActorRequest, @Param('schemeId') id: string, @ApiBody(permissionChangeSchema) input: unknown) {
    return this.schemes.change(req.actor, id, input);
  }
}

@Controller('projects/:projectId/permissions')
@Require('permissions.manage', 'projectId')
class ProjectPermissions {
  constructor(@Inject(Schemes) private readonly schemes: Schemes) {}
  @Get() current(@Param('projectId') id: string, @ApiQuery(pageSchema) query: unknown) {
    return this.schemes.current(id, query);
  }
  @Put() assign(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @ApiBody(permissionAssignmentSchema) input: unknown,
  ) {
    return this.schemes.assign(req.actor, id, input);
  }
  @Get('explain') explain(
    @Req() req: ActorRequest,
    @Param('projectId') id: string,
    @ApiQuery(explanation) query: unknown,
  ) {
    return this.schemes.explain(req.actor, id, query);
  }
}

const permissionSchemeResult = z.object({
  id:idSchema,name:nameSchema,version:taskcupNumber().int(),rules:taskcupRecord(z.string(),z.string().array()),
}).strict();

@RestV3('permissionscheme')
@Require('permissions.admin')
class RestPermissionSchemes {
  constructor(@Inject(Schemes) private readonly schemes: Schemes) {}

  @Get()
  @ApiResponse(restPageSchema(permissionSchemeResult))
  async list(@ApiQuery(restPageQuery) input: unknown) {
    const page = parse(restPageQuery,input);
    return restPage(await this.schemes.list(restPageInput(page)),page.maxResults);
  }

  @Get(':permissionSchemeId')
  @UnscopedParams('permissionSchemeId')
  @ApiResponse(permissionSchemeResult)
  get(@ApiParam('permissionSchemeId',idSchema) id: unknown,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.scheme(parse(idSchema,id));
  }

  @Post()
  @ApiResponse(permissionSchemeResult)
  copy(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(permissionCopySchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.copy(req.actor,body);
  }

  @Put(':permissionSchemeId')
  @UnscopedParams('permissionSchemeId')
  @ApiResponse(permissionSchemeResult)
  update(@Req() req: ActorRequest,@ApiParam('permissionSchemeId',idSchema) id: unknown,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(permissionChangeSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.change(req.actor,parse(idSchema,id),body);
  }
}

@RestV3('project/:projectIdOrKey/permissionscheme')
@RestProjectScopeErrors()
@Require('permissions.manage','projectIdOrKey')
class RestProjectPermissions {
  constructor(@Inject(Schemes) private readonly schemes: Schemes) {}

  @Get()
  @ApiResponse(permissionSchemeResult)
  async get(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return (await this.schemes.current(req.scope!.projectId!,{})).scheme;
  }

  @Put()
  @ApiResponse(permissionSchemeResult)
  async assign(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(permissionAssignmentSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return (await this.schemes.assign(req.actor,req.scope!.projectId!,body)).scheme;
  }
}
@Module({
  controllers: [ProjectPermissions, SchemeAdministration, RestMyPermissions, RestPermissions, RestPermissionSchemes, RestProjectPermissions],
  providers: [Schemes],
})
export class featureModule {}
