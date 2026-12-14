import type { AppLocale, QueryExportColumn } from '@taskcup/shared';
import { ApiError } from '../../core';
import {constantText, localeSql} from '../../core/issue-constant-text';
import type { compileTql } from './compiler';
import {queryLanguage} from './errors';
import { queryFieldAt, type QueryFieldCatalog, type QueryFieldContext, type QueryFieldPredicate } from './fields';

type Projection = { sql: string; localizedSql?: (locale: AppLocale) => string; join?: string; date?: 'day' | 'time' };
type NamedProjection<Name extends string = string> = Projection & {name: Name};
export const coreExportColumns: readonly QueryExportColumn[] = [
  'key', 'title', 'number', 'status', 'type', 'priority', 'assignee', 'author', 'labels',
  'updatedAt', 'createdAt', 'resolvedAt', 'dueDate',
];

function catalogueColumn(alias: string, join: string, translations = alias): Projection {
  const localizedSql = (locale?: AppLocale) => constantText(alias, localeSql(locale), 'name', translations);
  return {get sql() {return localizedSql(queryLanguage());}, localizedSql, join};
}

const fields: Record<QueryExportColumn, Projection> & Record<string, Projection> = {
  key: { sql: 'q.key' },
  title: { sql: 'q.title' },
  number: { sql: 'i.number' },
  status: catalogueColumn('s', 'JOIN issue_statuses s ON s.id=i.status_id'),
  type: catalogueColumn('t', 'JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue tc ON tc.id=t.catalogue_id', 'tc'),
  priority: catalogueColumn('p', 'JOIN issue_priorities p ON p.id=i.priority_id'),
  assignee: { sql: 'a.name', join: 'LEFT JOIN users a ON a.id=i.assignee_id' },
  author: { sql: 'u.name', join: 'JOIN users u ON u.id=i.author_id' },
  labels: { sql: 'i.labels' },
  updatedAt: { sql: 'i.updated_at' },
  createdAt: { sql: 'i.created_at' },
  resolvedAt: { sql: 'i.resolved_at' },
  dueDate: { sql: 'i.due_date::text', date: 'day' },
  project: {sql: 'export_project.key', join: 'JOIN projects export_project ON export_project.id=i.project_id'},
  creator: {sql: 'export_creator.name', join: 'JOIN users export_creator ON export_creator.id=i.creator_id'},
  resolution: {
    sql: 'export_resolution.name',
    localizedSql: locale => constantText('export_resolution', localeSql(locale)),
    join: 'LEFT JOIN issue_resolutions export_resolution ON export_resolution.id=i.resolution_id',
  },
  storyPoints: {sql: 'i.story_points::float8'},
  securityLevel: {sql: 'export_security.name', join: 'LEFT JOIN permission_levels export_security ON export_security.id=i.security_level_id'},
  archivedAt: {sql: 'i.archived_at'},
};

export function resolveIssueColumns<Name extends string>(
  columns: readonly Name[],
  catalog: QueryFieldCatalog,
  allowedProjects: QueryFieldPredicate['allowedProjects'],
  context: QueryFieldContext,
): NamedProjection<Name>[] {
  return columns.map((name) => {
    if (Object.hasOwn(fields, name)) return {name, ...fields[name]!};
    const field = queryFieldAt(catalog, name, false)?.column;
    if (!field) throw new ApiError(404, 'NOT_FOUND', 'Search column not found');
    const expression = typeof field.expression === 'function' ? field.expression(allowedProjects, context) : field.expression;
    const sql = field.date === 'day' ? '(' + expression + ')::text' : expression;
    const join = typeof field.join === 'function' ? field.join(context.audience) : field.join;
    return {name, sql, join, date: field.date};
  });
}

export function selectProjection(
  columns: readonly NamedProjection[], source: string, includeId = false, relations?: ReadonlyMap<string, string>,
  locale?: AppLocale,
) {
  const details = columns.some(({name}) => name !== 'key' && name !== 'title');
  const joins = [...new Set(columns.flatMap(({join}) => join ? [join] : []))].join(' ');
  const withSql = relations?.size ? 'WITH ' + [...relations]
    .map(([name, sql]) => name + ' AS MATERIALIZED (' + sql + ')').join(',') + ' ' : '';
  return (
    withSql + 'SELECT ' +
    (includeId ? 'q.id,' : '') +
    columns.map(({name, sql, localizedSql}) => (locale && localizedSql ? localizedSql(locale) : sql)
      + ' AS "' + name.replaceAll('"', '""') + '"').join(',') +
    ' FROM (' +
    source +
    ') q ' +
    (details ? 'JOIN issues i ON i.id=q.id ' : '') +
    joins
  );
}

export function selectIssueColumns(columns: QueryExportColumn[], source: string, locale?: AppLocale) {
  return selectProjection(columns.map((name) => ({name, ...fields[name]})), source, false, undefined, locale);
}

export function queryMatchOrder(plan: Pick<ReturnType<typeof compileTql>, 'order'>) {
  const order = plan.order.map((o) => 'q.' + o.column + ' ' + o.direction + ' NULLS ' + o.nulls);
  order.push('q.id ' + plan.order.at(-1)!.direction);
  return order.join(',');
}
