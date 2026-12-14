import {registeredPerson} from '../../core/selectable-people';
import { ApiBody, ApiParam, ApiQuery, ApiResponse } from '../../core/api-schema';
import {
  Catch, Controller, Get, Inject, Injectable, Param, Patch, Post, Put, Req, UseFilters, type ArgumentsHost,
} from '@nestjs/common';
import {taskcupRecord,taskcupNumber,
  searchPageSchema,
  idSchema, notificationDirectoryKindSchema, notificationFieldRecipientKindSchema, notificationKinds, notificationSchemeAssignmentSchema, notificationSchemeCopySchema,
  notificationSchemePatchSchema, pageResultSchema, pageSchema, projectNotificationSchemePatchSchema,
  type Actor, type NotificationScheme, type ProjectNotificationScheme,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {z} from 'zod';
import {AccessService, ApiError, ApiFilter, Database, Require, UnscopedParams, parse, resourceNotFound, type ActorRequest} from '../../core';
import {byName, queryPage} from '../../core/pagination';
import {emptyRestQuery, restPage, restPageInput, restPageQuery, restPageSchema, RestProjectScopeErrors, RestV3} from '../../core/rest-api';
import {validatePrincipals} from '../../core/permission-principals';
import {Directory} from '../permission-directory';
import {Projects} from '../projects';
import {configuredIssueNotificationKind} from './issue-stakeholders';

const empty = z.object({}).strict();
const recipientFieldPage = pageResultSchema(z.object({id:idSchema, name:z.string()}));
const teamNotification = 'SELECT 1 FROM project_team_configurations t WHERE t.notification_scheme_id=';
const schemeRows = `SELECT id,name,version,rules FROM notification_schemes s WHERE NOT EXISTS (${teamNotification}s.id)`;
const schemeConflict = () => new ApiError(409, 'CONFLICT', 'Notification scheme has changed');
type Connection = Pick<PoolClient, 'query'>;
type SchemeRow = Omit<NotificationScheme, 'recipientNames'>;
type Rules = Readonly<Record<string, readonly string[] | undefined>>;
const allRecipients = (rules: Rules) => Object.values(rules).flatMap(tokens => tokens ?? []);

const fieldKindMatches = (kind: string) => `(${kind}='userField' AND d.kind IN ('user','users') OR ${kind}='groupField' AND d.kind IN ('group','groups'))`;
const fieldScope = (project: string) => `CASE WHEN ${project}::uuid IS NULL THEN d.owner_project_id IS NULL ELSE customfield_applies(d,${project},NULL) END`;

async function recipientNames(client: Connection, recipients: readonly string[], projectId?: string) {
  const tokens = [...new Set(recipients.filter((token) => token.includes(':')))];
  if (!tokens.length) return new Map<string, string>();
  const {rows} = await client.query<{token: string; name: string}>(
    `WITH entries AS (
       SELECT token,split_part(token,':',1) AS kind,split_part(token,':',2) AS id FROM unnest($1::text[]) token
     )
     SELECT e.token,r.name FROM entries e JOIN permission_roles r ON e.kind='role' AND r.id=e.id
     UNION ALL
     SELECT e.token,g.name FROM entries e JOIN permission_groups g ON g.id=CASE WHEN e.kind='group' THEN e.id::uuid END
     UNION ALL
     SELECT e.token,u.name FROM entries e JOIN users u ON u.id=CASE WHEN e.kind='user' THEN e.id::uuid END
       AND ${registeredPerson('u')}
     UNION ALL
     SELECT e.token,d.name FROM entries e JOIN customfield_definitions d
       ON d.id=CASE WHEN e.kind IN ('userField','groupField') THEN e.id::uuid END
     WHERE ${fieldKindMatches('e.kind')} AND ${fieldScope('$2')}`,
    [tokens, projectId ?? null],
  );
  return new Map(rows.map(({token, name}) => [token, name]));
}

function presentScheme(scheme: SchemeRow, names: ReadonlyMap<string, string>): NotificationScheme {
  const entries = allRecipients(scheme.rules).flatMap((token) => {
    const name = names.get(token);
    return name ? [[token, name]] : [];
  });
  const rules = {...Object.fromEntries(notificationKinds.map(kind => [kind, []])), ...scheme.rules};
  const ruleFallbacks = Object.fromEntries(notificationKinds.flatMap(kind => {
    const effective = configuredIssueNotificationKind(scheme.rules, kind);
    return effective === kind ? [] : [[kind, effective] as const];
  }));
  return {...scheme, rules, ruleFallbacks, recipientNames: Object.fromEntries(entries)};
}

async function validateRecipients(client: Connection, rules: Rules, projectId?: string) {
  const custom = Object.entries(rules).flatMap(([kind, recipients]) => kind.startsWith('custom:') && recipients?.length ? [kind.slice(7)] : []);
  if (custom.length) {
    const {rowCount} = await client.query('SELECT id FROM notification_custom_events WHERE id=ANY($1::uuid[]) AND NOT archived FOR SHARE', [custom]);
    if (rowCount !== custom.length) throw resourceNotFound();
  }
  const recipients = [...new Set(allRecipients(rules))];
  await validatePrincipals(client, recipients.filter(token => /^(role|group|user):/.test(token)));
  const fields = recipients.filter(token => /^(userField|groupField):/.test(token));
  if (!fields.length) return;
  const names = await recipientNames(client, fields, projectId);
  if (fields.some(token => !names.has(token))) throw resourceNotFound();
}

@Injectable()
export class NotificationSchemes {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  async list(query: unknown) {
    const page = await queryPage<SchemeRow>(this.db, {sql: schemeRows}, parse(pageSchema, query), byName);
    const names = await recipientNames(this.db.pool, page.items.flatMap(({rules}) => allRecipients(rules)));
    return {...page, items: page.items.map((scheme) => presentScheme(scheme, names))};
  }

  fields(kind: string, query: unknown, projectId?: string) {
    const category = parse(notificationFieldRecipientKindSchema, kind);
    const page = parse(searchPageSchema, query);
    return queryPage<{id: string; name: string}>(this.db, {
      sql: `SELECT d.id,d.name FROM customfield_definitions d WHERE ${fieldKindMatches('$1')}
        AND ${fieldScope('$2')} AND ($3::text IS NULL OR strpos(lower(d.name),lower($3))>0)`,
      values: [category, projectId ?? null, page.q],
      cursorContext: JSON.stringify(['notification-recipient-fields', category, projectId, page.q]),
    }, page, byName);
  }

  async read(id: string) {
    const {rows:[scheme]} = await this.db.pool.query<SchemeRow>(schemeRows + ' AND id=$1', [id]);
    if (!scheme) throw resourceNotFound();
    return presentScheme(scheme,await recipientNames(this.db.pool,allRecipients(scheme.rules)));
  }

  async project(projectId: string, client: Connection = this.db.pool, lock = false): Promise<ProjectNotificationScheme> {
    const {rows: [result]} = await client.query<Omit<ProjectNotificationScheme, 'scheme'> & {scheme: SchemeRow}>(
      `SELECT jsonb_build_object('id',s.id,'name',s.name,'version',s.version,'rules',s.rules || p.notification_rules) AS scheme,
          p.notification_scheme_version AS "projectVersion", p.notification_rules <> '{}'::jsonb AS customized
       FROM projects p JOIN notification_schemes s ON s.id=p.notification_scheme_id
       WHERE p.id=$1 ${lock ? 'FOR SHARE OF s FOR UPDATE OF p' : ''}`, [projectId],
    );
    if (!result) throw resourceNotFound();
    const names = await recipientNames(client, allRecipients(result.scheme.rules), projectId);
    return {...result, scheme: presentScheme(result.scheme, names)};
  }

  async copy(input: unknown) {
    const {sourceId, name} = parse(notificationSchemeCopySchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      const {rows: [source]} = await client.query<SchemeRow>(schemeRows + ' AND id=$1', [sourceId]);
      if (!source) throw resourceNotFound();
      const {rows: [copy]} = await client.query<SchemeRow>(
        `INSERT INTO notification_schemes(name,rules) VALUES($1,$2)
         ON CONFLICT(name) DO NOTHING RETURNING id,name,version,rules`, [name, source.rules],
      );
      if (!copy) throw new ApiError(409, 'CONFLICT', 'Notification scheme name already exists');
      tx.publish({type:'notification.scheme.changed',payload:{schemeId:copy.id,operation:'copied'}});
      return presentScheme(copy, await recipientNames(client, allRecipients(copy.rules)));
    });
  }

  async update(schemeId: string, input: unknown) {
    const id = parse(idSchema, schemeId);
    const {version, rules} = parse(notificationSchemePatchSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      const {rows: [scheme]} = await client.query<SchemeRow>(schemeRows + ' AND id=$1 FOR UPDATE', [id]);
      if (!scheme) throw resourceNotFound();
      if (scheme.version !== version) throw schemeConflict();
      await validateRecipients(client, rules);
      const {rows: [saved]} = await client.query<SchemeRow>(
        `UPDATE notification_schemes SET rules=rules || $2::jsonb,version=version+1 WHERE id=$1
         RETURNING id,name,version,rules`, [id, rules],
      );
      tx.publish({type:'notification.scheme.changed',payload:{schemeId:id,operation:'updated'}});
      return presentScheme(saved!, await recipientNames(client, allRecipients(saved!.rules)));
    });
  }

  async customize(actor: Actor, projectId: string, input: unknown) {
    const {schemeId, version, projectVersion, rules} = parse(projectNotificationSchemePatchSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client, 'shared');
      await this.access.requireProject(actor, 'notification.manage', projectId, client);
      const current = await this.project(projectId, client, true);
      if (current.scheme.id !== schemeId || current.scheme.version !== version ||
          current.projectVersion !== projectVersion) throw schemeConflict();
      await validateRecipients(client, rules, projectId);
      await client.query(
        `UPDATE projects SET notification_rules=notification_rules || $2::jsonb,
         notification_scheme_version=notification_scheme_version+1 WHERE id=$1`, [projectId, rules],
      );
      tx.publish({type:'notification.scheme.changed',payload:{schemeId,projectId,operation:'customized'}});
      return this.project(projectId, client);
    });
  }

  async assign(actor: Actor, targetProjectId: string, input: unknown) {
    const projectId = parse(idSchema, targetProjectId);
    const {schemeId, projectVersion} = parse(notificationSchemeAssignmentSchema, input);
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.requireProject(actor, 'notification.admin', projectId, client, undefined, 'write');
      const scheme = await client.query(`SELECT FROM (${schemeRows}) s WHERE id=$1`, [schemeId]);
      if ((await client.query('SELECT 1 FROM project_team_configurations WHERE project_id=$1 AND notification_scheme_id<>$2',
        [projectId,schemeId])).rowCount) throw new ApiError(409,'CONFLICT','Projects with project-local configuration use their own notification scheme');
      if (!scheme.rowCount) throw resourceNotFound();
      const current = await client.query<{version:number}>(
        'SELECT notification_scheme_version AS version FROM projects WHERE id=$1 FOR UPDATE', [projectId],
      );
      if (!current.rows[0]) throw resourceNotFound();
      if (projectVersion !== undefined && projectVersion !== current.rows[0].version) throw schemeConflict();
      const project = await client.query(
        `UPDATE projects SET notification_scheme_id=$2,notification_rules='{}',
         notification_scheme_version=notification_scheme_version+1 WHERE id=$1`, [projectId, schemeId],
      );
      if (!project.rowCount) throw resourceNotFound();
      tx.publish({type:'notification.scheme.changed',payload:{schemeId,projectId,operation:'assigned'}});
      return this.project(projectId, client);
    });
  }
}

@Controller('notifications/schemes')
@Require('notification.admin')
export class NotificationSchemeAdministration {
  constructor(@Inject(NotificationSchemes) private readonly schemes: NotificationSchemes) {}

  @Get()
  list(@ApiQuery(pageSchema) query: unknown) {
    return this.schemes.list(query);
  }

  @Get('fields/:kind')
  @UnscopedParams('kind')
  @ApiResponse(recipientFieldPage)
  fields(@ApiParam('kind', notificationFieldRecipientKindSchema) kind: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.schemes.fields(kind, query);
  }

  @Post()
  copy(@ApiQuery(empty) query: unknown, @ApiBody(notificationSchemeCopySchema) body: unknown) {
    parse(empty, query);
    return this.schemes.copy(body);
  }

  @Patch(':schemeId')
  @UnscopedParams('schemeId')
  update(@Param('schemeId') id: string, @ApiQuery(empty) query: unknown, @ApiBody(notificationSchemePatchSchema) body: unknown) {
    parse(empty, query);
    return this.schemes.update(id, body);
  }
}

@Controller('projects/:targetProjectId/notification-scheme/assignment')
@Require('notification.admin')
export class NotificationSchemeAssignment {
  constructor(@Inject(NotificationSchemes) private readonly schemes: NotificationSchemes) {}

  @Put()
  @UnscopedParams('targetProjectId')
  assign(@Req() req: ActorRequest, @Param('targetProjectId') id: string, @ApiQuery(empty) query: unknown, @ApiBody(notificationSchemeAssignmentSchema) body: unknown) {
    parse(empty, query);
    return this.schemes.assign(req.actor, id, body);
  }
}

@Catch(ApiError)
class NotificationSchemeScopeFilter extends ApiFilter {
  catch(error: ApiError, host: ArgumentsHost) {
    return super.catch(error.getStatus() === 404 ? resourceNotFound() : error,host);
  }
}

@UseFilters(NotificationSchemeScopeFilter)
@Controller('projects/:projectId/notification-scheme')
@Require('notification.manage', 'projectId')
export class ProjectNotificationSchemes {
  constructor(
    @Inject(NotificationSchemes) private readonly schemes: NotificationSchemes,
    @Inject(Projects) private readonly projects: Projects,
    @Inject(Directory) private readonly directory: Directory,
  ) {}

  @Get()
  project(@Param('projectId') id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.schemes.project(id);
  }

  @Get('context')
  context(@Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(empty) query: unknown) {
    parse(empty, query);
    return this.projects.detail(req.actor, id, undefined, 'notification.manage');
  }

  @Get('directory/:kind')
  @UnscopedParams('kind')
  options(@Req() req: ActorRequest, @Param('projectId') id: string,
    @ApiParam('kind', notificationDirectoryKindSchema) kind: string, @ApiQuery(searchPageSchema) query: unknown) {
    return this.directory.list(req.actor, parse(notificationDirectoryKindSchema, kind), query, id);
  }

  @Get('fields/:kind')
  @UnscopedParams('kind')
  @ApiResponse(recipientFieldPage)
  fields(@ApiParam('projectId', idSchema) id: string, @ApiParam('kind', notificationFieldRecipientKindSchema) kind: string,
    @ApiQuery(searchPageSchema) query: unknown) {
    return this.schemes.fields(kind, query, parse(idSchema,id));
  }

  @Patch()
  update(
    @Req() req: ActorRequest, @Param('projectId') id: string, @ApiQuery(empty) query: unknown, @ApiBody(projectNotificationSchemePatchSchema) body: unknown,
  ) {
    parse(empty, query);
    return this.schemes.customize(req.actor, id, body);
  }
}

const notificationSchemeResult = z.object({
  id:idSchema,name:z.string(),version:taskcupNumber().int(),rules:taskcupRecord(z.string(),z.string().array()),recipientNames:taskcupRecord(z.string(),z.string()),
}).strict();

@RestV3('notificationscheme')
@Require('notification.admin')
export class RestNotificationSchemes {
  constructor(@Inject(NotificationSchemes) private readonly schemes: NotificationSchemes) {}

  @Get()
  @ApiResponse(restPageSchema(notificationSchemeResult))
  async list(@ApiQuery(restPageQuery) query: unknown) {
    const page = parse(restPageQuery,query);
    return restPage(await this.schemes.list(restPageInput(page)),page.maxResults);
  }

  @Get(':notificationSchemeId')
  @UnscopedParams('notificationSchemeId')
  @ApiResponse(notificationSchemeResult)
  get(@ApiParam('notificationSchemeId',idSchema) id: unknown,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.read(parse(idSchema,id));
  }

  @Post()
  @ApiResponse(notificationSchemeResult)
  copy(@ApiQuery(emptyRestQuery) query: unknown,@ApiBody(notificationSchemeCopySchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.copy(body);
  }

  @Put(':notificationSchemeId')
  @UnscopedParams('notificationSchemeId')
  @ApiResponse(notificationSchemeResult)
  update(@ApiParam('notificationSchemeId',idSchema) id: unknown,@ApiQuery(emptyRestQuery) query: unknown,
    @ApiBody(notificationSchemePatchSchema) body: unknown) {
    parse(emptyRestQuery,query);
    return this.schemes.update(parse(idSchema,id),body);
  }
}

@RestV3('project/:projectIdOrKey/notificationscheme')
@RestProjectScopeErrors()
@Require('notification.manage','projectIdOrKey')
export class RestProjectNotificationScheme {
  constructor(@Inject(NotificationSchemes) private readonly schemes: NotificationSchemes) {}

  @Get()
  @ApiResponse(notificationSchemeResult)
  async get(@Req() req: ActorRequest,@ApiQuery(emptyRestQuery) query: unknown) {
    parse(emptyRestQuery,query);
    return (await this.schemes.project(req.scope!.projectId!)).scheme;
  }
}
