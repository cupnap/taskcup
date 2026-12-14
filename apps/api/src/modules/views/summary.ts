import {Inject, Injectable} from '@nestjs/common';
import type {Actor, ViewsSummary as Summary, ViewsSummaryQuery} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {AccessService, Database} from '../../core';
import {constantText, localeSql} from '../../core/issue-constant-text';

export const projectZone = (viewer: string) => `(SELECT coalesce(time_zone,admin_site_setting_text('timeZone'),'UTC')
  FROM users WHERE id=${viewer})`;

export function summaryFilters(input: ViewsSummaryQuery, bind: (value: unknown) => string, zone: () => string) {
  const conditions: string[] = [];
  for (const [key, column] of [
    ['statusId', 'status_id'], ['priorityId', 'priority_id'], ['typeId', 'type_id'],
  ] as const) {
    if (input[key]) conditions.push(`i.${column}=${bind(input[key])}::uuid`);
  }
  if (input.assigneeId) conditions.push(input.assigneeId === 'unassigned'
    ? 'i.assignee_id IS NULL' : `i.assignee_id=${bind(input.assigneeId)}::uuid`);
  if (input.parentId) conditions.push(`i.parent_id IN (
    SELECT parent.id FROM visible parent WHERE parent.id=${bind(input.parentId)}::uuid)`);
  if (input.from || input.through) {
    const start = input.from ? bind(input.from) + '::date' : undefined;
    const end = input.through ? bind(input.through) + '::date' : undefined;
    const lower = (column: string) => start ? `${column}>=${start}` : 'true';
    const upper = (column: string) => end ? `${column}<=${end}` : 'true';
    const timeZone = zone();
    conditions.push('(' + ['created_at', 'updated_at', 'due_date'].map(column => {
      const day = column === 'due_date' ? 'i.due_date' : `(i.${column} AT TIME ZONE ${timeZone})::date`;
      return `(${lower(day)} AND ${upper(day)})`;
    }).join(' OR ') + ')');
  }
  return conditions.length ? ' AND ' + conditions.join(' AND ') : '';
}

type SummaryRow = {
  group: 'overview' | 'status' | 'priority' | 'type' | 'assignee' | 'epics';
  id: string | null;
  name: string | null;
  color: string | null;
  key: string | null;
  count: number;
  done: number;
  created: number;
  updated: number;
  due: number;
};

@Injectable()
export class ViewsSummary {
  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
  ) {}

  private async issueScope(client: PoolClient, actor: Actor, projectId: string) {
    const audience = actor.readProjectId ? undefined : this.access.issueVisibilityGroups(actor, projectId);
    if (!audience) {
      const scope = this.access.visibleIssues(actor);
      const values = [...scope.values, projectId];
      return {values, sql: `SELECT * FROM (${scope.sql}) i WHERE i.project_id=$${values.length}`};
    }
    const {rows: [grant]} = await client.query<{
      project_wide: boolean; author: boolean; assignee: boolean; security_levels: string[];
    }>(audience.sql, audience.values);
    if (!grant) return {values: [], sql: 'SELECT * FROM issues WHERE false'};
    const values: unknown[] = [projectId, grant.security_levels];
    if (!grant.project_wide) values.push(actor.id, grant.author, grant.assignee);
    const own = grant.project_wide ? '' : ' AND ($4 AND i.author_id=$3 OR $5 AND i.assignee_id=$3)';
    return {values, sql: `SELECT i.* FROM issues i
      WHERE i.project_id=$1 AND i.deleted_at IS NULL AND i.archived_at IS NULL
        AND (i.security_level_id IS NULL OR i.security_level_id=ANY($2::uuid[]))${own}`};
  }

  async read(actor: Actor, projectId: string, input: ViewsSummaryQuery): Promise<Summary> {
    const {rows} = await this.db.transaction(async ({client}) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      // Stale statistics can choose a full external sort before aggregation.
      // Prefer hash grouping while retaining bitmap scans for filtered projects.
      await client.query(`SET LOCAL enable_indexscan=off; SET LOCAL enable_sort=off;
        SET LOCAL work_mem='16MB'; SET LOCAL parallel_setup_cost=0; SET LOCAL parallel_tuple_cost=0`);
      const {rows: [clock]} = await client.query<{zone: string; today: string; horizon: string; week: Date; fortnight: Date}>(
        `SELECT zone,today::text,(today+7)::text AS horizon,
          statement_timestamp()-interval '7 days' AS week,statement_timestamp()-interval '14 days' AS fortnight
        FROM (SELECT zone,(statement_timestamp() AT TIME ZONE zone)::date AS today
          FROM (SELECT coalesce(${projectZone('$1')},'UTC') AS zone) preferences) boundaries`, [actor.id]);
      const scope = await this.issueScope(client, actor, projectId);
      const values: unknown[] = [...scope.values];
      const bind = (value: unknown) => '$' + values.push(value);
      const dates = clock!;
      const selection = summaryFilters(input, bind, () => bind(dates.zone) + '::text');
      const week = bind(dates.week);
      const fortnight = bind(dates.fortnight);
      const today = bind(dates.today);
      const horizon = bind(dates.horizon);
      const language = localeSql(actor.language);
      return client.query<SummaryRow>(`WITH
      visible AS NOT MATERIALIZED (${scope.sql}),
      -- Compress issues by their dimensions before rolling up display counts.
      issue_counts AS (
        SELECT i.status_id,i.priority_id,i.type_id,i.assignee_id,i.parent_id,
          count(*) AS count,
          count(*) FILTER (WHERE i.status_category_changed_at>=${week}) AS week_changes,
          count(*) FILTER (WHERE i.status_category_changed_at>=${fortnight}) AS fortnight_changes,
          count(*) FILTER (WHERE i.created_at>=${week}) AS created,
          count(*) FILTER (WHERE i.updated_at>=${week}) AS updated,
          count(*) FILTER (WHERE i.due_date BETWEEN ${today} AND ${horizon}) AS due
        FROM visible i WHERE true${selection}
        GROUP BY i.status_id,i.priority_id,i.type_id,i.assignee_id,i.parent_id
      ),
      groups AS (
        SELECT i.status_id,i.priority_id,i.type_id,i.assignee_id,i.parent_id,
          grouping(i.status_id,i.priority_id,i.type_id,i.assignee_id,i.parent_id) AS mask,
          coalesce(sum(i.count),0)::int AS count,
          coalesce(sum(i.week_changes) FILTER (WHERE status.category='done'),0)::int AS completed,
          coalesce(sum(i.count) FILTER (WHERE status.category='done'),0)::int AS done,
          coalesce(sum(CASE WHEN status.category='done' THEN i.fortnight_changes ELSE i.count END),0)::int AS in_status,
          coalesce(sum(i.created),0)::int AS created,
          coalesce(sum(i.updated),0)::int AS updated,
          coalesce(sum(i.due) FILTER (WHERE status.category<>'done'),0)::int AS due
        FROM issue_counts i JOIN issue_statuses status ON status.id=i.status_id
        GROUP BY GROUPING SETS ((),(i.status_id),(i.priority_id),(i.type_id),(i.assignee_id),(i.parent_id))
      )
      SELECT 'overview' AS "group",NULL::uuid AS id,NULL::text AS name,NULL::text AS color,NULL::text AS key,
        count,completed AS done,created,updated,due FROM groups WHERE mask=31
      UNION ALL SELECT 'status',s.id,${constantText('s', language)},s.color,NULL,g.in_status,0,0,0,0
        FROM groups g JOIN issue_statuses s ON s.id=g.status_id WHERE g.mask=15 AND g.in_status>0
      UNION ALL SELECT 'priority',p.id,${constantText('p', language)},p.color,NULL,g.count,0,0,0,0
        FROM groups g JOIN issue_priorities p ON p.id=g.priority_id WHERE g.mask=23
      UNION ALL SELECT 'type',t.id,${constantText('t', language, 'name', 'tc')},NULL,NULL,g.count,0,0,0,0
        FROM groups g JOIN issue_types t ON t.id=g.type_id
        JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id WHERE g.mask=27
      UNION ALL SELECT 'assignee',u.id,u.name,NULL,NULL,g.count-g.done,0,0,0,0
        FROM groups g LEFT JOIN users u ON u.id=g.assignee_id WHERE g.mask=29 AND g.count>g.done
      UNION ALL SELECT 'epics',i.id,i.title,NULL,p.key || '-' || i.number,g.count,g.done,0,0,0
        FROM groups g JOIN LATERAL (SELECT i.id,i.title,i.number,i.type_id,i.project_id
          FROM visible i WHERE i.id=g.parent_id OFFSET 0) i ON true
        JOIN issue_types t ON t.id=i.type_id AND t.epic JOIN projects p ON p.id=i.project_id
        WHERE g.mask=30 AND g.parent_id IS NOT NULL
      ORDER BY "group",count DESC,name NULLS LAST,id`, values);
    });
    const summary: Summary = {
      total: 0, overview: {created: 0, updated: 0, completed: 0, due: 0},
      status: [], priority: [], type: [], assignee: [], epics: [],
    };
    for (const {group, id, name, color, key, count, done, created, updated, due} of rows) {
      switch (group) {
        case 'overview':
          summary.total = count;
          summary.overview = {created, updated, completed: done, due};
          break;
        case 'status': summary.status.push({id: id!, name: name!, count, color: color!}); break;
        case 'priority': summary.priority.push({id: id!, name: name!, count, color}); break;
        case 'type': summary.type.push({id: id!, name: name!, count}); break;
        case 'assignee': summary.assignee.push({id, name, count}); break;
        case 'epics': summary.epics.push({id: id!, name: name!, key: key!, count, done}); break;
      }
    }
    return summary;
  }
}
