import {Controller, Delete, Get, Header, HttpCode, Inject, Injectable, Post, Req} from '@nestjs/common';
import {
  idSchema, searchPageSchema, siteConfigurationPageSchema, siteFieldNarrowedSchema, siteUsageSchema, type Actor,
  type SiteConfigurationItem, type SiteUsage,
} from '@taskcup/shared';
import {z} from 'zod';
import {AccessService, Database, parse, Require, UnscopedParams, type ActorRequest} from '../../core';
import {ApiAdditionalResponse, ApiBody, ApiParam, ApiQuery, ApiResponse} from '../../core/api-schema';
import {queryPage} from '../../core/pagination';
import {selectablePerson} from '../../core/selectable-people';
import {CustomFieldDefinitions, fieldContextCanNarrow, fieldIsUnused} from '../customfields';
import {readableSharing, storedFieldUses, visibleFieldUses} from '../query';

type Fragment = {sql: string; values: readonly unknown[]};
type Configuration = Pick<SiteConfigurationItem, 'id' | 'name' | 'kind'>;
type ConfigurationUsage = Omit<SiteConfigurationItem, 'name'>;
const emptyQuery = z.object({}).strict();
const configurationQuery = searchPageSchema.extend({cleanup: z.literal('true').optional()});

function cleanupCoverage(access: AccessService, actor: Actor, params: unknown[]) {
  const complete = bind(access.completeIssueCoverage(actor), params);
  const editors = bind(access.accessibleProjects(actor, 'customfields.manage', 'action'), params);
  return {
    unqualified: `SELECT id FROM projects WHERE id NOT IN (${complete})`,
    editors: `SELECT id FROM (${editors}) allowed`,
  };
}

function fieldRights(field: string, denied: string, editors: string, applicableOnly = false) {
  return `(${field}.id IS NOT NULL AND
    (${field}.owner_project_id IS NULL OR ${field}.owner_project_id IN (${editors})) AND
    NOT EXISTS (SELECT FROM (${denied}) p WHERE ${applicableOnly ? 'customfield_applies('+field+',p.id,NULL)' :
      field+'.owner_project_id IS NULL OR p.id='+field+'.owner_project_id'}))`;
}

function eligibleField(field: string, denied: string, editors: string, blocked: string) {
  return `CASE WHEN NOT ${fieldRights(field,denied,editors)} OR ${field}.id=ANY(${blocked}::uuid[]) THEN false ELSE ${fieldIsUnused(field)} END`;
}

function bind(fragment: Fragment, values: unknown[]) {
  const offset = values.length;
  values.push(...fragment.values);
  return fragment.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (offset + Number(index)));
}

@Injectable()
export class AdminSettingsAnalytics {
  constructor(@Inject(Database) private readonly db: Database, @Inject(AccessService) private readonly access: AccessService) {}

  async usage(actor: Actor): Promise<SiteUsage> {
    const params: unknown[] = [];
    const projects = bind(this.access.accessibleProjects(actor, 'project.view', 'read'), params);
    const boards = bind(this.access.accessibleProjects(actor, 'board.view', 'read'), params);
    const issues = bind(this.access.visibleIssues(actor), params);
    const share = readableSharing(this.access, actor, 'd');
    const dashboards = bind({sql: share.predicate, values: share.values}, params);
    const {rows: [insights]} = await this.db.pool.query<SiteUsage>(`
      WITH projects_visible AS (
        SELECT p.archived FROM projects p JOIN (${projects}) visible ON visible.id=p.id
      ), people AS (
        SELECT count(*)::int AS "activeUsers", count(*) FILTER (
          WHERE u.last_login_at>=statement_timestamp()-interval '30 days' OR EXISTS (
            SELECT FROM sessions s WHERE s.user_id=u.id AND s.last_seen_at>=statement_timestamp()-interval '30 days'
          )
        )::int AS "activeUsers30d"
        FROM users u WHERE ${selectablePerson('u')} AND NOT u.service_account
      )
      SELECT people.*,
        (SELECT count(*)::int FROM projects_visible) AS projects,
        (SELECT count(*)::int FROM projects_visible WHERE archived) AS "archivedProjects",
        (SELECT count(*)::int FROM (${issues}) visible) AS issues,
        (SELECT count(*)::int FROM boards b JOIN (${boards}) visible ON visible.id=b.project_id) AS boards,
        (SELECT count(*)::int FROM dashboards d WHERE ${dashboards}) AS dashboards
      FROM people`, params);
    return insights!;
  }

  configuration(actor: Actor, page: z.output<typeof configurationQuery>) {
    return this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const uses = await storedFieldUses(client,this.access,actor);
      const blocked = [...uses.keys()];
      const params: unknown[] = [];
      const projectView = bind(this.access.accessibleProjects(actor, 'project.view', 'read'), params);
      const fieldProjects = bind(this.access.accessibleProjects(actor, 'customfields.manage', 'read'), params);
      const search = '$' + params.push(page.q ?? null);
      const fields = `SELECT d.id,d.name,'custom-field'::text AS kind FROM customfield_definitions d
        WHERE (d.owner_project_id IS NULL OR d.owner_project_id IN (
          SELECT visible.id FROM (${projectView}) visible JOIN (${fieldProjects}) editable ON editable.id=visible.id
        ))`;
      const cleanup = page.cleanup && cleanupCoverage(this.access, actor, params);
      const blockedParam = cleanup ? '$'+params.push(blocked) : '';
      const result = await queryPage<Configuration>(this.db, {
        sql: `SELECT c.* FROM (${cleanup
          ? fields + ' AND ' + eligibleField('d',cleanup.unqualified,cleanup.editors,blockedParam)
          : fields + `
          UNION ALL SELECT id,name,'custom-field-scheme' FROM customfield_schemes
          UNION ALL SELECT id,name,CASE kind WHEN 'type-schemes' THEN 'issue-type-scheme' ELSE 'priority-scheme' END FROM issue_config_schemes
          UNION ALL SELECT id,name,'permission-scheme' FROM permission_schemes
          UNION ALL SELECT id,name,'notification-scheme' FROM notification_schemes
          UNION ALL SELECT p.id,p.name,'workflow-scheme' FROM projects p JOIN (${projectView}) allowed ON allowed.id=p.id
            JOIN workflow_schemes w ON w.project_id=p.id`
        }) c WHERE (${search}::text IS NULL OR strpos(lower(c.name),lower(${search}))>0)`,
        values: params,
      }, page, {keys:[{column:'kind'}, {column:'name'}], id:{column:'id'}}, client);
      if (!result.items.length) return {...result, items: []};
      const usageParams: unknown[] = [JSON.stringify(result.items)];
      const projects = bind(this.access.accessibleProjects(actor, 'project.view', 'read'), usageParams);
      const issues = bind(this.access.visibleIssues(actor), usageParams);
      const coverage = cleanupCoverage(this.access, actor, usageParams);
      const blockedUsage = '$'+usageParams.push(blocked);
      const narrowBlocked = '$'+usageParams.push([...uses].filter(([,refs]) => refs.some(({projectId}) => !projectId)).map(([id]) => id));
      const {rows} = await client.query<Omit<ConfigurationUsage, 'lastValueUpdate' | 'issueCount' | 'narrowable'> & {lastValueUpdate: Date | null; issueCount: number | null; narrowable: boolean}>(`
        WITH selected AS (SELECT id,kind FROM jsonb_to_recordset($1) AS page(id uuid,kind text)),
        projects_visible AS MATERIALIZED (SELECT id FROM (${projects}) allowed),
        projects_without_coverage AS MATERIALIZED (${coverage.unqualified}),
        field_projects AS MATERIALIZED (${coverage.editors})
        SELECT s.id,s.kind,CASE s.kind
          WHEN 'custom-field' THEN stored.count>0
          WHEN 'custom-field-scheme' THEN EXISTS (
            SELECT FROM customfield_project_schemes x JOIN projects_visible p ON p.id=x.project_id WHERE x.scheme_id=s.id
          )
          WHEN 'issue-type-scheme' THEN EXISTS (
            SELECT FROM issue_config_projects x JOIN projects_visible p ON p.id=x.project_id WHERE x.type_scheme_id=s.id
          )
          WHEN 'priority-scheme' THEN EXISTS (
            SELECT FROM issue_config_projects x JOIN projects_visible p ON p.id=x.project_id WHERE x.priority_scheme_id=s.id
          )
          WHEN 'permission-scheme' THEN EXISTS (
            SELECT FROM projects x JOIN projects_visible p ON p.id=x.id WHERE x.permission_scheme_id=s.id
          )
          WHEN 'notification-scheme' THEN EXISTS (
            SELECT FROM projects x JOIN projects_visible p ON p.id=x.id WHERE x.notification_scheme_id=s.id
          )
          ELSE true END AS used,
          stored.count AS "issueCount",
          recent.updated_at AS "lastValueUpdate",
          ${eligibleField('d','SELECT id FROM projects_without_coverage','SELECT id FROM field_projects',blockedUsage)} AS "cleanupEligible",
          (CASE WHEN ${fieldRights('d','SELECT id FROM projects_without_coverage UNION ALL SELECT p.id FROM projects p WHERE p.id NOT IN (SELECT id FROM projects_visible)','SELECT id FROM field_projects',true)}
              AND NOT d.id=ANY(${narrowBlocked}::uuid[]) AND (stored.count>0 OR recent.updated_at IS NOT NULL OR d.id=ANY(${blockedUsage}::uuid[]))
             THEN ${fieldContextCanNarrow('d')} ELSE false END) AS narrowable
        FROM selected s LEFT JOIN customfield_definitions d ON s.kind='custom-field' AND d.id=s.id
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS count FROM customfield_values v JOIN (${issues}) i ON i.id=v.issue_id
          WHERE v.field_id=d.id AND customfield_visible(d,i.project_id,i.type_id)
        ) stored ON d.id IS NOT NULL
        LEFT JOIN LATERAL (
          SELECT history.created_at AS updated_at
          FROM issue_history history JOIN (${issues}) i ON i.id=history.issue_id
          WHERE history.field='customFields.'||d.id::text AND history.field LIKE 'customFields.%'
            AND customfield_visible(d,i.project_id,i.type_id)
            AND CASE WHEN jsonb_typeof(history.new_value)='string' AND pg_input_is_valid(history.new_value#>>'{}','jsonb')
              THEN (history.new_value#>>'{}')::jsonb#>'{0,value}' <> 'null'::jsonb ELSE false END
          ORDER BY history.created_at DESC LIMIT 1
        ) recent ON d.id IS NOT NULL`, usageParams);
      const statuses = new Map(rows.map(({kind,id,issueCount,lastValueUpdate,narrowable,...status}) => [kind + id, {
        ...status,
        ...(narrowable && {narrowable:true as const}),
        ...(kind === 'custom-field' && {issueCount: issueCount ?? 0, lastValueUpdate: lastValueUpdate?.toISOString() ?? null}),
      }]));
      return {...result, items:result.items.map(item => {
        const dependencies = item.kind==='custom-field' ? visibleFieldUses(uses.get(item.id)) : [];
        return {...item,...statuses.get(item.kind+item.id)!,...(dependencies.length && {dependencies})};
      })};
    });
  }
}

@Controller('admin/settings')
export class AdminSettingsAnalyticsController {
  constructor(
    @Inject(AdminSettingsAnalytics) private readonly analytics: AdminSettingsAnalytics,
    @Inject(CustomFieldDefinitions) private readonly definitions: CustomFieldDefinitions,
  ) {}

  @Get('usage') @Require('admin-settings.inspect') @ApiResponse(siteUsageSchema)
  @Header('Cache-Control', 'no-store')
  usage(@Req() req: ActorRequest, @ApiQuery(emptyQuery) input: unknown) {
    parse(emptyQuery, input);
    return this.analytics.usage(req.actor);
  }

  @Get('configuration') @Require('admin-settings.inspect') @ApiResponse(siteConfigurationPageSchema)
  @Header('Cache-Control', 'no-store')
  configuration(@Req() req: ActorRequest, @ApiQuery(configurationQuery) input: unknown) {
    return this.analytics.configuration(req.actor, parse(configurationQuery, input));
  }

  @Post('configuration/fields/:fieldId/narrow') @Require('admin-settings.manage') @HttpCode(200)
  @UnscopedParams('fieldId') @ApiResponse(siteFieldNarrowedSchema) @ApiAdditionalResponse(409)
  narrow(@Req() req: ActorRequest, @ApiParam('fieldId',idSchema) fieldId: unknown,
    @ApiBody(emptyQuery) body: unknown, @ApiQuery(emptyQuery) query: unknown) {
    parse(emptyQuery,body);
    parse(emptyQuery,query);
    return this.definitions.narrowContext(req.actor,parse(idSchema,fieldId));
  }

  @Delete('configuration/fields/:fieldId') @Require('admin-settings.manage')
  @UnscopedParams('fieldId') @HttpCode(204) @ApiAdditionalResponse(409)
  clean(@Req() req: ActorRequest, @ApiParam('fieldId', idSchema) fieldId: unknown, @ApiQuery(emptyQuery) input: unknown) {
    parse(emptyQuery, input);
    return this.definitions.removeUnused(req.actor, parse(idSchema, fieldId));
  }
}
