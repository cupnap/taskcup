import type {TimeTrackingReport, UserWorkloadReport, VersionWorkloadReport, WorklogFields, WorklogReportSubtasks} from '@taskcup/shared';
import {ApiError, projectRoleHoldersSql, visibleIssues} from '../../core';
import {queryPage} from '../../core/pagination';
import {findVersion, fixVersionIssueIds, missingVersion} from '../releases';
import {registerReportProvider, type ReportProviderContext} from '../report';
import {readWorklogFields} from './estimates';
import {worklogIssueTotalsReady, worklogTimeColumns, worklogTimeJoins} from './read-model';
import {readWorklogSettings} from './settings';

type Scope = {sql: string; values: readonly unknown[]};
const byNumber = {keys: [{column: 'number'}], id: {column: 'id'}} as const;
const byProject = {keys: [{column: 'key'}], id: {column: 'id'}} as const;
function issueColumns() {
  const {original, remaining, spent} = worklogTimeColumns(worklogIssueTotalsReady());
  return `i.id,i.project_id,i.status_id,i.number,${original} AS worklog_original,
    ${remaining} AS worklog_remaining,${spent} AS worklog_spent`;
}

function shift(sql: string, count: number) {
  return sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (Number(position) + count));
}

async function requireTimeTracking({client}: ReportProviderContext) {
  if (!(await readWorklogSettings(client)).enabled)
    throw new ApiError(409, 'WORKLOG_DISABLED', 'Time tracking is disabled');
}

function reportProjectIssues({actor, access, boardIssues, projectId}: ReportProviderContext) {
  if (boardIssues) return {scope: boardIssues, project: 'i.project_id'};
  const visible = visibleIssues(access, actor);
  const project = '$' + (visible.values.length + 1);
  return {
    scope: {
      sql: visible.forProject?.(project) ?? `SELECT * FROM (${visible.sql}) i WHERE i.project_id=${project}`,
      values: [...visible.values, projectId],
    },
    project,
  };
}

async function projectIssues(
  context: ReportProviderContext, versionId?: string, subtasks: WorklogReportSubtasks = 'all', columns = issueColumns(),
): Promise<{issues: Scope; subtaskSelection?: Scope}> {
  const {actor, access, projectId, client} = context;
  const {scope: visible, project} = reportProjectIssues(context);
  const values = [...visible.values];
  const source = `FROM (${visible.sql}) i`;
  const base = `${source} ${worklogTimeJoins(worklogIssueTotalsReady())}`;
  const boardSubtasks = context.boardIssues && {sql: `SELECT i.id ${source}`, values: [...values]};
  if (!versionId) return {issues: {sql: 'SELECT ' + columns + ' ' + base, values}, subtaskSelection: boardSubtasks};
  let versionProject = projectId;
  if (context.multiProject) {
    const {rows: [found]} = await client.query<{id: string}>(
      `SELECT v.project_id AS id FROM release_versions v WHERE v.id=$${values.length + 1}
        AND v.project_id IN (SELECT i.project_id ${source})`, [...values, versionId],
    );
    if (!found) throw missingVersion();
    versionProject = found.id;
  }
  if (!await access.can(actor, 'project.view', {projectId: versionProject}, client, 'read')) throw missingVersion();
  const version = await findVersion(client, versionProject, versionId);
  const versionParam = '$' + values.push(version.id);
  const assigned = `(i.id IN (${fixVersionIssueIds(project, versionParam)})) IS TRUE`;
  const issues = {sql: 'SELECT ' + columns + ' ' + base + ' WHERE ' + assigned, values};
  if (subtasks === 'all') return {issues, subtaskSelection: boardSubtasks};
  const selected = subtasks === 'sameVersion' ? assigned
    : `(${assigned} OR (i.id IN (${fixVersionIssueIds(project)})) IS NOT TRUE)`;
  return {issues, subtaskSelection: {sql: `SELECT i.id ${source} WHERE ${selected}`, values}};
}

function relatedSubtasks(
  context: ReportProviderContext, values: unknown[], selection?: Scope, includeTime = false,
) {
  const {scope: visible} = reportProjectIssues(context);
  const related = shift(visible.sql, values.length);
  values.push(...visible.values);
  let filter = '';
  if (selection) {
    filter = ` AND i.id IN (${shift(selection.sql, values.length)})`;
    values.push(...selection.values);
  }
  return `FROM (${related}) i JOIN issue_types t ON t.id=i.type_id AND t.subtask
    ${includeTime ? worklogTimeJoins(worklogIssueTotalsReady()) : ''}
    WHERE i.parent_id IS NOT NULL
      AND (i.parent_id IN (SELECT id FROM matches)) IS TRUE${filter}`;
}

const doneStatus = "i.status_id IN (SELECT id FROM issue_statuses WHERE category='done')";

async function timeTotals(context: ReportProviderContext, issues: Scope, versionId?: string, subtasks?: Scope) {
  const {client} = context;
  const values: unknown[] = [...issues.values];
  const ready = worklogIssueTotalsReady();
  const durations = ({original, remaining, spent} = worklogTimeColumns(true)) =>
    `coalesce(sum(${original}),0)::float8 AS "originalEstimate",
     coalesce(sum(${remaining}),0)::float8 AS "remainingEstimate",
     coalesce(sum(${spent}),0)::float8 AS "timeSpent"`;
  const counts = `count(*)::int AS count,count(*) FILTER (WHERE ${doneStatus})::int AS done`;
  const sql = versionId
    ? `WITH matches AS MATERIALIZED (${issues.sql}),
          included AS (SELECT id FROM matches UNION SELECT i.id ${relatedSubtasks(context, values, subtasks)})
        SELECT counts.*,sums.* FROM (SELECT ${counts} FROM matches i) counts CROSS JOIN (
          SELECT ${durations(worklogTimeColumns(ready))} FROM included JOIN issues i USING(id)
          ${worklogTimeJoins(ready)}
        ) sums`
    : `SELECT ${counts},${durations()} FROM (${issues.sql}) i`;
  // The summary consumes the entire selection, independently of the sorted page.
  await client.query('SET LOCAL enable_indexscan=off');
  const {rows: [row]} = await client.query<Omit<TimeTrackingReport['totals'], 'accuracy'>>(sql, values);
  const {originalEstimate, remainingEstimate, timeSpent} = row!;
  return {...row!, accuracy: timeSpent + remainingEstimate - originalEstimate};
}

function compareTime(fields: WorklogFields | undefined) {
  const originalEstimate = fields?.originalEstimate ?? null;
  const remainingEstimate = fields?.remainingEstimate ?? null;
  const timeSpent = fields?.timeSpent ?? 0;
  const aggregateOriginalEstimate = fields?.aggregateOriginalEstimate ?? null;
  const aggregateRemainingEstimate = fields?.aggregateRemainingEstimate ?? null;
  const aggregateTimeSpent = fields?.aggregateTimeSpent ?? 0;
  return {
    originalEstimate, remainingEstimate, timeSpent,
    accuracy: originalEstimate === null ? null : timeSpent + (remainingEstimate ?? 0) - originalEstimate,
    aggregateOriginalEstimate, aggregateRemainingEstimate, aggregateTimeSpent,
    aggregateAccuracy: aggregateOriginalEstimate === null ? null : aggregateTimeSpent + (aggregateRemainingEstimate ?? 0) - aggregateOriginalEstimate,
  };
}

registerReportProvider('timeTracking', async (context, {versionId, sort, issues, subtasks, ...page}) => {
  await requireTimeTracking(context);
  const {db, client, actor, access} = context;
  const {issues: selection, subtaskSelection} = await projectIssues(context, versionId, subtasks);
  const scope = issues === 'all' ? selection : {
    sql: `SELECT i.* FROM (${selection.sql}) i
      WHERE i.worklog_original IS NOT NULL AND i.worklog_remaining>0`,
    values: selection.values,
  };
  const order = sort === 'number' ? byNumber : {
    keys: [{column: 'remaining', direction: sort === 'leastComplete' ? 'desc' : 'asc', nulls: 'last'}, ...byNumber.keys],
    id: byNumber.id,
  } as const;
  type SortRow = {id: string; number: number; remaining?: number | null};
  // The project indexes can stop at the page boundary. In particular, an
  // imported project can otherwise sort every issue for the estimate order.
  const indexed = worklogIssueTotalsReady() && !context.boardIssues && !versionId;
  if (indexed) await client.query('SET LOCAL enable_sort=off');
  const result = await queryPage<SortRow>(db, {
    sql: `SELECT i.id,i.number
      ${sort === 'number' ? '' : ',i.worklog_remaining AS remaining'}
      FROM (${scope.sql}) i`,
    values: scope.values,
    cursorContext: JSON.stringify(['worklog.timeTracking', context.projectId, !!context.boardIssues, versionId, issues, subtasks, sort]),
  }, page, order, client);
  if (indexed) await client.query('SET LOCAL enable_sort=DEFAULT');
  const ids = result.items.map(({id}) => id);
  type Identity = Pick<TimeTrackingReport['items'][number], 'id' | 'key' | 'title' | 'done'>;
  const details = new Map(ids.length ? (await client.query<Identity>(
    `SELECT i.id,p.key||'-'||i.number AS key,i.title,${doneStatus} AS done
      FROM issues i JOIN projects p ON p.id=i.project_id WHERE i.id=ANY($1::uuid[])`, [ids],
  )).rows.map(row => [row.id, row]) : []);
  const fields = await readWorklogFields(client, access, actor, ids, subtaskSelection);
  const totals = await timeTotals(context, scope, versionId, subtaskSelection);
  return {
    kind: 'timeTracking', versionId: versionId ?? null, totals, nextCursor: result.nextCursor,
    items: ids.map(id => ({...details.get(id)!, ...compareTime(fields.get(id))})),
  };
});

const unresolved = 'NOT (' + doneStatus + ') AND i.resolution_id IS NULL';

registerReportProvider('userWorkload', async (context, {userId, ...page}) => {
  await requireTimeTracking(context);
  const {actor, client, db, access} = context;
  const visible = visibleIssues(access, actor);
  const source = context.boardIssues ?? visible;
  const values: unknown[] = [...source.values];
  const requested = '$' + values.push(userId);
  // Keep the assignee lookup on its index before applying the archive filter.
  const {rows: candidates} = await client.query<{project_id:string}>(context.boardIssues
    ? `SELECT DISTINCT i.project_id FROM (${source.sql}) i WHERE i.assignee_id=${requested}`
    : `SELECT DISTINCT project_id FROM (
        SELECT project_id,archived_at FROM issues WHERE assignee_id=$1 AND assignee_id IS NOT NULL AND deleted_at IS NULL OFFSET 0
      ) assigned WHERE archived_at IS NULL`,
  context.boardIssues ? values : [userId]);
  const projects = access.accessibleProjects(actor, 'report.view', 'read', ['report.view'], 'SELECT unnest($4::uuid[])');
  const allowed = shift(projects.sql, values.length);
  const projectIds = '$' + values.push(...projects.values, candidates.map(({project_id}) => project_id)) + '::uuid[]';
  const scope = `WITH allowed AS MATERIALIZED (
    SELECT id FROM (${allowed}) grants WHERE id=ANY(${projectIds})
  )`;
  const issueScope = context.boardIssues?.sql ?? (candidates.length===1
    ? visible.forProject?.('('+projectIds+')[1]')
    : visible.forProjects?.(projectIds)) ?? visible.sql;
  const ready = worklogIssueTotalsReady();
  const assignments = `SELECT i.id,i.project_id,i.status_id,i.resolution_id,${worklogTimeColumns(ready).remaining} AS worklog_remaining
    FROM (${issueScope}) i ${worklogTimeJoins(ready)}
    WHERE i.assignee_id=${requested} AND (i.project_id IN (SELECT id FROM allowed)) IS TRUE`;
  if (userId !== actor.id) {
    const members = access.accessibleProjects(actor, 'report.view', 'read');
    const memberProjects = shift(members.idsSql ?? members.sql, values.length);
    const memberScope = context.multiProject ? `p.id IN (SELECT project_id FROM (${source.sql}) matched) AND ` : '';
    const check = await client.query(
      `${scope} SELECT 1 FROM users u WHERE u.id=${requested} AND
        (EXISTS (SELECT 1 FROM (${assignments}) v) OR EXISTS (
          SELECT 1 FROM (${memberProjects}) p WHERE ${memberScope}u.id IN (${projectRoleHoldersSql('p.id')})))`,
      [...values, ...members.values],
    );
    if (!check.rowCount) throw new ApiError(404, 'NOT_FOUND', 'Assignee not found');
  }

  const load = `FROM (${assignments}) i WHERE ${unresolved}`;
  const aggregates = `count(*)::int AS count,coalesce(sum(i.worklog_remaining),0)::float8 AS "remainingEstimate"`;
  type Row = UserWorkloadReport['items'][number] & {totalCount: number; totalRemaining: number};
  const grouped = `${scope}
    SELECT p.id,p.key,p.name,w.count,w."remainingEstimate",
      sum(w.count) OVER ()::int AS "totalCount",sum(w."remainingEstimate") OVER () AS "totalRemaining" FROM (
      SELECT i.project_id,${aggregates} ${load} GROUP BY i.project_id
    ) w CROSS JOIN LATERAL (SELECT id,key,name FROM projects WHERE id=w.project_id LIMIT 1) p`;
  const result = await queryPage<Row>(db, {
    sql: grouped, values,
    cursorContext: JSON.stringify(['worklog.userWorkload', context.projectId, !!context.boardIssues, userId]),
  }, page, byProject, client);
  const first = result.items[0];
  const totals = first ? {count: first.totalCount, remainingEstimate: first.totalRemaining} :
    (await client.query<UserWorkloadReport['totals']>(`${scope} SELECT ${aggregates} ${load}`, values)).rows[0]!;
  const items = result.items.map(({totalCount: _count, totalRemaining: _remaining, ...item}) => item);
  return {kind: 'userWorkload', userId, ...result, items, totals};
});

registerReportProvider('versionWorkload', async (context, {versionId, subtasks, ...page}) => {
  await requireTimeTracking(context);
  const {client, db} = context;
  const remaining = worklogTimeColumns(worklogIssueTotalsReady()).remaining;
  const columns = `i.id,i.project_id,i.status_id,i.assignee_id,i.resolution_id,i.number,${remaining} AS worklog_remaining`;
  const {issues: selection, subtaskSelection} = await projectIssues(context, versionId, subtasks, columns);
  const values: unknown[] = [...selection.values];
  const scope = subtasks === 'sameVersion' ? selection.sql
    : `WITH matches AS MATERIALIZED (${selection.sql})
       SELECT * FROM matches UNION ALL SELECT ${columns} ${relatedSubtasks(context, values, subtaskSelection, true)}
       AND (i.id IN (SELECT id FROM matches)) IS NOT TRUE`;
  const matching = `FROM (${scope}) i WHERE ${unresolved}`;
  const project = context.boardIssues ? 'i.project_id' : '$' + (values.length + 1);
  type Item = VersionWorkloadReport['items'][number];
  type Row = Omit<Item, 'assignee' | 'title'> & {
    number: number; assigneeId: string | null;
    groupCount: number; groupRemaining: number; totalCount: number; totalRemaining: number;
  };
  // The totals consume the entire selected version. Read matching heap pages
  // in physical order even when pre-import statistics favor an index walk.
  await client.query("SELECT set_config('work_mem','16MB',true),set_config('enable_indexscan','off',true)");
  const result = await queryPage<Row>(db, {
    sql: `SELECT i.id,(SELECT key FROM projects WHERE id=${project})||'-'||i.number AS key,i.number,
      i.worklog_remaining AS "remainingEstimate",i.assignee_id AS "assigneeId",
      (count(*) OVER grouped)::int AS "groupCount",coalesce(sum(i.worklog_remaining) OVER grouped,0)::float8 AS "groupRemaining",
      count(*) OVER ()::int AS "totalCount",coalesce(sum(i.worklog_remaining) OVER (),0)::float8 AS "totalRemaining"
      ${matching} WINDOW grouped AS (PARTITION BY i.assignee_id)`,
    values: context.boardIssues ? values : [...values, context.projectId],
    cursorContext: JSON.stringify(['worklog.versionWorkload', context.projectId, !!context.boardIssues, versionId, subtasks]),
  }, page, byNumber, client);
  const first = result.items[0];
  const totals = first ? {count: first.totalCount, remainingEstimate: first.totalRemaining} :
    (await client.query<VersionWorkloadReport['totals']>(
      `SELECT count(*)::int AS count,coalesce(sum(i.worklog_remaining),0)::float8 AS "remainingEstimate" ${matching}`, values,
    )).rows[0]!;
  type Detail = Pick<Item, 'id' | 'title' | 'assignee'>;
  const details = new Map(result.items.length ? (await client.query<Detail>(
    `SELECT i.id,i.title,CASE WHEN u.id IS NOT NULL THEN jsonb_build_object('id',u.id,'name',u.name) END AS assignee
      FROM issues i LEFT JOIN users u ON u.id=i.assignee_id WHERE i.id=ANY($1::uuid[])`,
    [result.items.map(({id}) => id)],
  )).rows.map(detail => [detail.id, detail]) : []);
  const groups = new Map<string | null, VersionWorkloadReport['assignees'][number]>();
  const items = result.items.map(({number: _number, assigneeId, groupCount, groupRemaining,
    totalCount: _count, totalRemaining: _remaining, ...item}) => {
    const {title, assignee} = details.get(item.id)!;
    groups.set(assigneeId, {assignee, count: groupCount, remainingEstimate: groupRemaining});
    return {...item, title, assignee};
  });
  return {kind: 'versionWorkload', versionId, totals, nextCursor: result.nextCursor, items, assignees: [...groups.values()]};
});
