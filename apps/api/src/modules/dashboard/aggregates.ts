import {constantText, localeSql} from '../../core/issue-constant-text';
import {projectDirectoryPeople} from '../../core/guest-access';
import type {Actor, AppLocale, DashboardField, DashboardWidget, DashboardWidgetData} from '@taskcup/shared';
import {statisticsFieldId} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {currentOptionNames} from '../customfields';
import type {QueryService} from '../query';
import {customStatisticsReferences} from './statistics-fields';

type Plan = Awaited<ReturnType<Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1]>>;
type WidgetRow = DashboardWidgetData['rows'][number];
type Aggregate =
  | (Pick<Extract<DashboardWidget, {kind: 'distribution'}>, 'id' | 'kind' | 'field'> & {progress?: boolean})
  | Pick<Extract<DashboardWidget, {kind: 'matrix'}>, 'id' | 'kind' | 'first' | 'second'>
  | Pick<Extract<DashboardWidget, {kind: 'createdResolved'}>, 'id' | 'kind' | 'days' | 'interval'>
  | Extract<DashboardWidget, {kind: 'labels' | 'heatMap' | 'workloadPie'}>;

type WorkloadMeasure = Extract<DashboardWidget, {kind: 'workloadPie'}>['measure'];
const workloadValue = {original: 'm.worklog_original', remaining: 'm.worklog_remaining', spent: 'm.workload_seconds'};

const groupsPerChart = 100;
type DimensionAccess = {language?:string;guest:boolean};
const fields = {
  status: { column: 'status_id', table: 'issue_statuses' },
  priority: { column: 'priority_id', table: 'issue_priorities' },
  type: { column: 'type_id', table: 'issue_types' },
  assignee: { column: 'assignee_id', table: 'users' },
};

const readablePerson = (alias:string,guest:boolean) => guest
  ? ` AND ${alias}.id IN (SELECT user_id FROM readable_people)` : '';

function customDimension(fieldId: string, key: string, values: unknown[], guest:boolean) {
  const parameter = '$' + values.push(fieldId);
  return `LEFT JOIN (
    SELECT DISTINCT typed.id,CASE
      WHEN d.kind IN ('select','multiselect','radio','checkboxes','cascade') THEN option.name
      WHEN d.kind IN ('user','users') THEN u.name
      WHEN d.kind IN ('group','groups') THEN g.name
      WHEN d.kind='project' THEN reference_project.name
      ELSE entry.value END AS value
    FROM matched typed JOIN readable_custom_types allowed ON allowed.type_id=typed.type_id AND allowed.field_id=${parameter}
    JOIN customfield_definitions d ON d.id=allowed.field_id
    JOIN customfield_values v ON v.field_id=d.id AND v.issue_id=typed.id
    CROSS JOIN LATERAL unnest(coalesce(v.list_value,ARRAY[v.value #>> '{}'])) entry(value)
    LEFT JOIN current_option_names option ON option.field_id=d.id AND option.id=entry.value
    LEFT JOIN users u ON u.id=CASE WHEN d.kind IN ('user','users') THEN entry.value::uuid END${readablePerson('u',guest)}
    LEFT JOIN permission_groups g ON g.id=CASE WHEN d.kind IN ('group','groups') THEN entry.value::uuid END
    LEFT JOIN projects reference_project ON reference_project.id=CASE WHEN d.kind='project' THEN entry.value::uuid END
      AND reference_project.id IN (SELECT id FROM readable_project_refs)
  ) ${key}_label ON ${key}_label.id=m.id`;
}

function dimension(field: DashboardField, key: string, values: unknown[], {language,guest}:DimensionAccess) {
  const fieldId = statisticsFieldId(field);
  if (fieldId || field === 'labels') {
    return {
      value: key + '_label.value', key, join: '', name: 'grouped.' + key, rank: '', color: '',
      expand: fieldId ? customDimension(fieldId, key, values,guest) : `LEFT JOIN LATERAL unnest(m.labels) ${key}_label(value) ON true`,
    };
  }
  const {column, table} = fields[field as keyof typeof fields];
  const catalogue = key + '_catalogue';
  const catalogueJoin = field === 'type' && language
    ? ` LEFT JOIN issue_type_catalogue ${catalogue} ON ${catalogue}.id=${key}.catalogue_id` : '';
  const personFilter = field==='assignee' ? readablePerson(key,guest) : '';
  return {
    catalogueJoin, personFilter, value: 'm.' + column, key, expand: '', table,
    join: `LEFT JOIN ${table} ${key} ON ${key}.id=grouped.${key}` + personFilter + catalogueJoin,
    name: field === 'assignee' ? key + '.name' : constantText(key, language, 'name', field === 'type' ? catalogue : key),
    rank: field === 'assignee' ? '' : `, min(${key}.position) AS "${key}Rank"`,
    color: field === 'status' && key === 'label'
      ? `, (array_agg(${key}.color ORDER BY ${key}.position,${key}.id))[1] AS color` : '',
  };
}
function dimensions(columns: {field: DashboardField; key: string}[], values: unknown[], access:DimensionAccess,
  measure?: WorkloadMeasure, progress = false) {
  const groups = columns.map(({field, key}) => dimension(field, key, values, access));

  const output = groups.map(({name, key}) => `${name} AS ${key}`).join(',');
  const keys = groups.map(({key}) => key).join(',');
  const labels = groups.map((_, index) => index + 1).join(',');
  const metadata = groups.map(({rank, color}) => rank + color).join('');
  const completed = progress ? `, sum(grouped.completed)::int AS completed,
    string_to_array(string_agg(array_to_string(grouped.samples,','),','),',') AS samples` : '';
  const resolved = progress ? `, count(*) FILTER (WHERE m.resolved_at IS NOT NULL) AS completed,
    (array_agg(m.id))[1:5] AS samples` : '';
  const amount = measure ? 'sum(' + workloadValue[measure] + ')' : 'count(*)';
  const workSource = measure === 'spent'
    ? `(SELECT m.*,work.seconds AS workload_seconds FROM matched m
         FULL JOIN visible_spent work ON work.issue_id=m.id OFFSET 0) m`
    : 'matched m';
  const workWhere = measure === 'spent' ? 'WHERE m.id IS NOT NULL AND m.workload_seconds IS NOT NULL' : '';
  const having = measure ? 'HAVING sum(grouped.count)>0' : '';
  return `SELECT ${output}, sum(grouped.count)::float8 AS count${metadata}${completed} FROM (
    SELECT ${groups.map(({value, key}) => `${value} AS ${key}`).join(',')}, ${amount} AS count${resolved}
    FROM ${workSource} ${groups.map(({expand}) => expand).join(' ')} ${workWhere}
    GROUP BY ${keys}
  ) grouped ${groups.map(({join}) => join).join(' ')}
  GROUP BY ${labels} ${having}
  ORDER BY count DESC, ${keys} LIMIT ${groupsPerChart + 1}`;
}

function timeline(days: number, interval: 'day' | 'week') {
  const bounds = `current_date - (${days} - 1)`;
  const day = (field: string) => `CASE WHEN ${field} >= (${bounds})::timestamptz AND ${field} < (current_date+1)::timestamptz
    THEN date_trunc('${interval}',${field}::timestamp)::date END`;
  return `WITH dated AS (
    SELECT ${day('created_at')} AS opened,${day('resolved_at')} AS closed FROM matched
  ), daily AS (
    SELECT CASE WHEN grouping(opened)=0 THEN opened ELSE closed END AS day,
      CASE WHEN grouping(opened)=0 THEN count(opened)::int ELSE 0 END AS created,
      CASE WHEN grouping(closed)=0 THEN count(closed)::int ELSE 0 END AS resolved
    FROM dated GROUP BY GROUPING SETS ((opened),(closed))
  ), totals AS (
    SELECT day,sum(created)::int AS created,sum(resolved)::int AS resolved FROM daily WHERE day IS NOT NULL GROUP BY day
  )
  SELECT to_char(d.day,'YYYY-MM-DD') AS day, coalesce(t.created,0) AS created, coalesce(t.resolved,0) AS resolved
  FROM generate_series(date_trunc('${interval}',(${bounds})::timestamp), date_trunc('${interval}',current_date::timestamp),
    interval '1 ${interval}') d(day) LEFT JOIN totals t ON t.day=d.day ORDER BY d.day`;
}

function labelProgress() {
  // Issues commonly share the same label set. Aggregate it before expanding
  // multi-valued labels so stale planner statistics cannot force one expansion per issue.
  return `WITH packed AS MATERIALIZED (
    SELECT labels,count(*) AS count,count(*) FILTER (WHERE resolved_at IS NOT NULL) AS completed,
      (array_agg(id))[1:5] AS samples
    FROM matched GROUP BY labels
  )
  SELECT item.label,sum(packed.count)::int AS count,sum(packed.completed)::int AS completed,
    string_to_array(string_agg(array_to_string(packed.samples,','),','),',') AS samples
  FROM packed LEFT JOIN LATERAL unnest(packed.labels) item(label) ON true
  GROUP BY item.label ORDER BY count DESC,item.label LIMIT ${groupsPerChart+1}`;
}

function aggregateSql(widget: Aggregate, values: unknown[], access:DimensionAccess) {
  if (widget.kind === 'distribution') return widget.progress && widget.field === 'labels'
    ? labelProgress() : dimensions([{ field: widget.field, key: 'label' }], values, access, undefined, widget.progress);
  if (widget.kind === 'heatMap') return dimensions([{ field: widget.field, key: 'label' }], values, access);
  if (widget.kind === 'labels') {
    // Count repeated label arrays once before expanding them into individual labels.
    return `SELECT label,sum(matches.count)::float8 AS count
      FROM (SELECT labels,count(*) AS count FROM matched GROUP BY labels) matches
      CROSS JOIN LATERAL unnest(matches.labels) AS entry(label)
      GROUP BY label ORDER BY count DESC,label LIMIT ${groupsPerChart + 1}`;
  }
  if (widget.kind === 'workloadPie') return dimensions([{ field: widget.field, key: 'label' }], values, access, widget.measure);
  if (widget.kind === 'matrix') {
    // Matching dimensions form a diagonal, including when one issue has several labels.
    if (widget.first === widget.second) {
      const rank = ['status','priority','type'].includes(widget.first) ? ', "firstRank", "firstRank" AS "secondRank"' : '';
      return `SELECT first, first AS second, count${rank} FROM (${dimensions([{ field: widget.first, key: 'first' }], values, access)}) cells`;
    }
    return dimensions([{ field: widget.first, key: 'first' }, { field: widget.second, key: 'second' }], values, access);
  }
  return timeline(widget.days, widget.interval);
}

function aggregateColumns(widgets: Aggregate[]) {
  const columns = new Set<string>();
  function dimension(field: DashboardField) {
    if (field === 'labels') columns.add('labels');
    else if (statisticsFieldId(field)) {
      columns.add('id');
      columns.add('type_id');
    } else columns.add(fields[field as keyof typeof fields].column);
  }
  for (const widget of widgets) {
    switch (widget.kind) {
      case 'createdResolved':
        columns.add('created_at');
        columns.add('resolved_at');
        break;
      case 'matrix':
        dimension(widget.first);
        dimension(widget.second);
        break;
      case 'labels':
        columns.add('labels');
        break;
      case 'workloadPie':
        dimension(widget.field);
        if (widget.measure === 'spent') columns.add('id');
        else columns.add('worklog_' + widget.measure);
        break;
      case 'distribution':
        dimension(widget.field);
        if (widget.progress) {
          columns.add('id');
          columns.add('resolved_at');
        }
        break;
      default:
        dimension(widget.field);
    }
  }
  return [...columns].map(column => 'i.' + column).join(',');
}

function axis(rows: WidgetRow[], key: 'first' | 'second', order: Intl.Collator) {
  const ranks = new Map<string | null, number>();
  for (const row of rows) {
    const value = row[key] as string | null;
    ranks.set(value, Math.min(ranks.get(value) ?? Infinity, Number(row[key + 'Rank'] ?? Infinity)));
  }
  return [...ranks.keys()].sort((a,b) => {
    if (a === null) return 1;
    if (b === null) return -1;
    return ranks.get(a)! - ranks.get(b)! || order.compare(a,b);
  });
}

function aggregateData(widget: Aggregate, data: Pick<DashboardWidgetData,'id' | 'rows'>, order: Intl.Collator):
  Omit<DashboardWidgetData, 'projectIds'> {
  if (widget.kind === 'createdResolved') {
    let createdTotal = 0;
    let resolvedTotal = 0;
    data.rows = data.rows.sort((a,b) => String(a.day).localeCompare(String(b.day))).map(row => ({
      ...row, createdTotal: createdTotal += Number(row.created), resolvedTotal: resolvedTotal += Number(row.resolved),
    }));
    return data;
  }
  const truncated = data.rows.length > groupsPerChart;
  const rows = data.rows.slice(0, groupsPerChart);
  if (widget.kind === 'matrix') return {
    id: data.id, truncated, axes: {first:axis(rows,'first',order), second:axis(rows,'second',order)},
    rows: rows.map(({first,second,count}) => ({first:first!,second:second!,count:count!})),
  };
  return {
    id: data.id, truncated,
    rows: rows.map(({label,count,color,completed,samples}): WidgetRow => {
      const row: WidgetRow = {label:label ?? null,count:count!};
      if (color) row.color = color;
      if (completed !== undefined) row.completed = completed;
      if (Array.isArray(samples)) row.samples = samples.slice(0,5);
      return row;
    }),
  };
}

type StatisticalProjects = {sql: string; values: readonly unknown[]};

function statisticalContext(projects: StatisticalProjects, values: unknown[], fieldIds: string[]) {
  const references = projects.sql.replace(/\$(\d+)/g, (_, index: string) => '$' + (values.length + Number(index)));
  values.push(...projects.values);
  const fields = '$' + values.push(fieldIds) + '::uuid[]';
  return `readable_project_refs AS MATERIALIZED (${references}),
    current_option_names AS MATERIALIZED (${currentOptionNames('= ANY(' + fields + ')')}),
    readable_custom_types AS MATERIALIZED (
      SELECT d.id AS field_id,t.id AS type_id FROM customfield_definitions d CROSS JOIN issue_types t
      WHERE d.id=ANY(${fields}) AND customfield_visible(d,t.project_id,t.id)
    )`;
}

function readablePeopleContext(values:unknown[], reader?:Actor) {
  if (!reader?.guest) return '';
  const actor = '$' + values.push(reader.id);
  const project = '(SELECT project_id FROM policy_guests WHERE user_id=' + actor + ')';
  return `, readable_people AS MATERIALIZED (${projectDirectoryPeople(project)})`;
}

export function statisticsGroupRows(plan: Pick<Plan,'values' | 'selectMatches'>, field: DashboardField,
  value: string | undefined, projects: StatisticalProjects, reader:Actor,
) {
  const values = [...plan.values];
  const fieldId = statisticsFieldId(field);
  const context = fieldId ? ', ' + statisticalContext(projects,values,[fieldId]) : '';
  const people = readablePeopleContext(values,reader);
  const group = dimension(field,'g',values,{language:localeSql(reader.language),guest:!!people});
  const parameter = '$' + values.push(value ?? null);
  const label = group.table ? group.name : group.value;
  const named = group.table ? `LEFT JOIN ${group.table} g ON g.id=${group.value}` + group.personFilter + group.catalogueJoin : group.expand;
  const join = field === 'labels' ? '' : named;
  const predicate = field === 'labels'
    ? `CASE WHEN ${parameter}::text IS NULL THEN cardinality(m.labels)=0 OR array_position(m.labels,NULL) IS NOT NULL
       ELSE ${parameter}::text=ANY(m.labels) END`
    : `${label} IS NOT DISTINCT FROM ${parameter}::text`;
  const matched = plan.selectMatches('i.id,i.number,i.project_id,i.title,i.status_id,i.priority_id,i.assignee_id,i.type_id,i.labels');
  return {values, sql: `
    WITH matched AS NOT MATERIALIZED (${matched})${context}${people}
    SELECT m.id,m.number,p.key || '-' || m.number AS key,m.title
    FROM matched m ${join} JOIN projects p ON p.id=m.project_id
    WHERE ${predicate}`};
}

export async function aggregates(
  client: PoolClient, plan: Pick<Plan, 'values' | 'selectMatches'>, widgets: Aggregate[], projects: StatisticalProjects,
  locale?: AppLocale, reader?: Actor, projectIds: string[] = [],
) {
  const values = [...plan.values];
  const fieldIds = [...new Set(widgets.flatMap(widget => customStatisticsReferences(widget))
    .flatMap(field => statisticsFieldId(field) ?? []))];
  const context = statisticalContext(projects,values,fieldIds);
  const people = readablePeopleContext(values,reader);
  const access = {language:localeSql(locale),guest:!!people};
  const statements = widgets.map((widget, index) => {
    const parameter = '$' + values.push(widget.id);
    return `SELECT ${parameter}::uuid AS id, coalesce(jsonb_agg(to_jsonb(w${index})), '[]') AS rows
      FROM (${aggregateSql(widget, values, access)}) w${index}`;
  });
  const matched = plan.selectMatches(aggregateColumns(widgets));
  let spent = '';
  if (reader && widgets.some(widget => widget.kind === 'workloadPie' && widget.measure === 'spent')) {
    const actorId = '$' + values.push(reader.id);
    const scope = '$' + values.push(projectIds);
    spent = `, worklog_audience AS MATERIALIZED (
      SELECT id, permission_subjects(${actorId}, id, false) AS tokens FROM unnest(${scope}::uuid[]) AS projects(id)
    ), visible_spent AS MATERIALIZED (
      SELECT w.issue_id, sum(w.seconds) AS seconds FROM worklog_entries w
      JOIN worklog_audience a ON a.id=w.project_id
      WHERE w.restriction IS NULL OR w.restriction=ANY(a.tokens)
      GROUP BY w.issue_id
    )`;
  }
  const onePass = widgets.length === 1 && !fieldIds.length;
  const { rows } = await client.query<Pick<DashboardWidgetData, 'id' | 'rows'>>(
    `WITH matched AS ${onePass ? 'NOT MATERIALIZED' : 'MATERIALIZED'} (${matched}), ${context}${people}${spent} ${statements.join(' UNION ALL ')}`, values,
  );
  const order = new Intl.Collator(locale);
  return rows.map((data,index) => aggregateData(widgets[index]!,data,order));
}

export function isAggregate(widget: DashboardWidget): widget is Extract<DashboardWidget, {kind: Aggregate['kind']}> {
  return widget.kind === 'distribution' || widget.kind === 'matrix' || widget.kind === 'createdResolved'
    || widget.kind === 'labels' || widget.kind === 'heatMap' || widget.kind === 'workloadPie';
}
