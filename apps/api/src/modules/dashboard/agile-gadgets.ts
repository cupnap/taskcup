import type { Actor, DashboardWidget, DashboardWidgetData } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import { type AccessService, ApiError } from '../../core';
import type { BoardConfig, BoardSprints } from '../boards';
import { visibleIssues } from '../issues';
import type { QueryService } from '../query';
import { findVersion, kanbanPendingIssue, releaseProgressScope } from '../releases';
import { dashboardProjects, missingProject, selectedProjects } from './project-selection';
import { burndown, readMemberships, readReportColumns, readSprints, reportEstimation, sprintGroups } from '../report';

type Prepare = Parameters<Parameters<QueryService['matchSnapshot']>[1]>[1];
type WidgetRow = DashboardWidgetData['rows'][number];
type GadgetResult = Pick<DashboardWidgetData, 'rows' | 'projectIds' | 'truncated'>;

type Services = { access: AccessService; config: BoardConfig; sprints: BoardSprints };
type BoardWidget = Extract<DashboardWidget, {kind: 'daysRemaining' | 'sprintHealth' | 'sprintBurndown' | 'agileWallboard'}>;
type ReleaseWidget = Extract<DashboardWidget, {kind: 'roadMap' | 'versionReport'}>;
type Board = Awaited<ReturnType<BoardConfig['readable']>>;
type BoardMatch = Awaited<ReturnType<BoardConfig['matchedRows']>>;
type Sprint = {
  sprintId: string; name: string; status: 'planned' | 'active' | 'completed';
  endDate: string | null; daysRemaining: number | null;
};
type BoardContext = { board: Board; matched?: BoardMatch; sprint?: Sprint };

const versionsLimit = 100;
const cardsPerColumn = 20;
const missingSprint = () => new ApiError(404, 'NOT_FOUND', 'Sprint not found');
const missingVersion = () => new ApiError(404, 'NOT_FOUND', 'Version not found');

const isBoardGadget = (widget: DashboardWidget): widget is BoardWidget =>
  widget.kind === 'daysRemaining' || widget.kind === 'sprintHealth' || widget.kind === 'sprintBurndown' || widget.kind === 'agileWallboard';

async function readBoard(client: PoolClient, actor: Actor, widget: BoardWidget, services: Services): Promise<BoardContext> {
  const {access, config, sprints} = services;
  const board = await config.readable(actor, widget.boardId, client);
  const report = widget.kind === 'sprintHealth' || widget.kind === 'sprintBurndown';
  if (report) {
    if (board.filterId) {
      if (!await access.canInAnyProject(actor, 'report.view', 'read', client))
        throw new ApiError(403, 'FORBIDDEN', 'Permission denied');
    } else await access.requireProject(actor, 'report.view', board.projectId, client, undefined, 'read');
  }
  if (board.kind !== 'scrum' && widget.kind !== 'agileWallboard')
    throw new ApiError(400, 'SCRUM_BOARD_REQUIRED', 'Choose a Scrum board for this gadget');
  if (board.kind !== 'scrum' && widget.sprintId) throw missingSprint();
  if (board.filterId && actor.readProjectId) {
    const {reader} = await config.filterContext(actor, board, client);
    if (reader.readProjectId !== actor.readProjectId) throw new ApiError(404, 'NOT_FOUND', 'Board not found');
  }
  const matched = board.filterId ? await config.matchedRows(actor, board, client) : undefined;
  if (board.kind !== 'scrum') return {board, matched};
  const ids = await sprints.visibleIds(actor, board, client, widget.sprintId ? undefined : 'active', widget.sprintId, matched);
  if (!ids.length) {
    if (widget.sprintId) throw missingSprint();
    return {board, matched};
  }
  const {rows: [sprint]} = await client.query<Sprint>(
    `SELECT id AS "sprintId",name,status,end_date::text AS "endDate",
      CASE WHEN end_date IS NULL THEN NULL WHEN status='completed' OR end_date<=current_date THEN 0 ELSE
        (end_date-current_date)/7*5+(
          SELECT count(*)::int FROM generate_series(1,(end_date-current_date)%7) g(days)
          WHERE extract(isodow FROM current_date+g.days)<=5
        ) END AS "daysRemaining"
      FROM board_sprints WHERE id=$1`, [ids[0]],
  );
  return {board, matched, sprint};
}

async function readSprintReport(
  client: PoolClient, actor: Actor, widget: Extract<BoardWidget, {kind: 'sprintHealth' | 'sprintBurndown'}>,
  context: BoardContext & {sprint: Sprint}, access: AccessService,
): Promise<WidgetRow[]> {
  const {board, matched, sprint} = context;
  if (widget.kind === 'sprintBurndown' && sprint.status === 'completed') return [];
  const projectId = board.filterId ? null : board.projectId;
  const {rows: [clock]} = await client.query<{zone: string; now: number}>(
    `SELECT current_setting('TimeZone') AS zone, floor(extract(epoch FROM transaction_timestamp())*1000)::float8 AS now`,
  );
  const now = clock!.now;
  const selected = await readSprints(client, [sprint.sprintId], clock!.zone);
  const info = selected[0]!;
  const {estimation} = reportEstimation(board.presentation?.estimation, widget.kind === 'sprintBurndown' ? widget.unit : undefined);
  const columns = await readReportColumns(client, board.id);
  const members = (await readMemberships(client, access, actor, selected, now, projectId, matched,
    columns, estimation, widget.kind === 'sprintBurndown', true)).get(sprint.sprintId) ?? [];
  const start = info.start ?? now;
  if (widget.kind === 'sprintBurndown') {
    const end = info.stop ?? now;
    const idealStart = info.start === null ? start : info.plannedStart ?? start;
    const idealEnd = info.start === null ? end : Math.max(idealStart, info.target ?? end);
    const unit = widget.unit ?? 'issues';
    return burndown(members, start, end, idealEnd, unit, idealStart)
      .map(point => ({...point, sprintId: sprint.sprintId, name: sprint.name, unit}));
  }

  const {done, incomplete, totals} = sprintGroups(members, start);
  const {rows: [counts]} = await client.query<{inProgress: number; blocked: number}>(
    `WITH unfinished AS NOT MATERIALIZED (SELECT id,status_id,flagged FROM issues WHERE id=ANY($1::uuid[])),
      later AS (
        SELECT DISTINCT ON (h.issue_id,h.field) h.issue_id,h.field,h.old_value
        FROM issue_history h JOIN unfinished i ON i.id=h.issue_id
        WHERE h.field IN ('statusId','flagged') AND h.created_at>to_timestamp($2::float8/1000)
        ORDER BY h.issue_id,h.field,h.created_at,h.id
      )
      SELECT count(*) FILTER (WHERE status.category='in_progress')::int AS "inProgress",
        count(*) FILTER (WHERE coalesce((flag.old_value #>> '{}')::boolean,i.flagged)
          AND status.category<>'done')::int AS blocked
      FROM unfinished i LEFT JOIN later transition ON transition.issue_id=i.id AND transition.field='statusId'
      LEFT JOIN later flag ON flag.issue_id=i.id AND flag.field='flagged'
      LEFT JOIN issue_statuses status ON status.id=coalesce((transition.old_value #>> '{}')::uuid,i.status_id)`,
    [incomplete.map(({id}) => id), info.stop],
  );
  const committed = Math.min(totals.committed, Number.MAX_VALUE);
  const completed = Math.min(totals.completed, Number.MAX_VALUE);
  const total = Math.min(totals.completed + totals.incomplete, Number.MAX_VALUE);
  const retained = new Set([...done, ...incomplete].filter(({subtask}) => !subtask).map(({id}) => id));
  const byEntry = new Map<string, number>();
  for (const member of members) {
    if (retained.has(member.issue.id) && !byEntry.has(member.issue.id) &&
      (member.left === null || member.left > start || member.outcome === 'done_at_completion' || member.outcome === 'carried_over'))
      byEntry.set(member.issue.id, member.startPoints ?? 0);
  }
  const retainedEstimates = Math.min([...byEntry.values()].reduce((sum, points) => sum + points, 0), Number.MAX_VALUE);
  const scopeChange = committed > 0 ? (retainedEstimates / committed - 1) * 100 : null;
  return [{
    ...sprint, todo: incomplete.length - counts!.inProgress, inProgress: counts!.inProgress, done: done.length,
    blocked: counts!.blocked, committed, completed, total,
    scopeChange: scopeChange !== null && Number.isFinite(scopeChange) ? scopeChange : null,
  }];
}

const membershipSample = 4096;

async function visibleMembership(
  client: PoolClient, visible: string, membership: (parameter: string) => string, id: string, bind: (value: unknown) => string,
) {
  const {rows} = await client.query<{issue_id: string}>(membership('$1') + ' LIMIT ' + membershipSample, [id]);
  if (rows.length < membershipSample) {
    // Bind the candidate IDs so issue visibility is evaluated in one query.
    // A correlated lookup restarts permission subplans for each candidate.
    return `SELECT i.* FROM (${visible}) i WHERE i.id=ANY(${bind(rows.map(row => row.issue_id))}::uuid[])`;
  }
  const members = membership(bind(id));
  // A wide membership can intersect in one hash or merge pass.
  return `SELECT matched.* FROM (
    SELECT i.*,m.issue_id FROM (${visible}) i FULL JOIN (${members}) m ON m.issue_id=i.id OFFSET 0
  ) matched WHERE matched.id IS NOT NULL AND matched.issue_id IS NOT NULL`;
}

const sprintMembers = (sprint: string) =>
  `SELECT issue_id FROM board_sprint_history WHERE sprint_id=${sprint} AND left_at IS NULL`;

async function wallboard(client: PoolClient, actor: Actor, access: AccessService, {board, matched, sprint}: BoardContext): Promise<GadgetResult> {
  const scope = matched ? undefined : visibleIssues(access, actor);
  const values: unknown[] = scope ? [...scope.values] : [];
  const bind = (value: unknown) => '$' + values.push(value);
  const visible = matched ? matched(bind) : scope!.sql;
  const boardId = bind(board.id);
  const project = matched ? undefined : bind(board.projectId);
  // The project board can classify its released items in one pass. A composed
  // board can contain sparse matches anywhere, where indexed probes cost less.
  const pending = project ? `i.id NOT IN (
    SELECT m.issue_id FROM release_versions v JOIN release_issue_versions m ON m.version_id=v.id
    WHERE v.project_id=${project} AND m.field='fixVersions'
      AND EXISTS (SELECT FROM release_versions WHERE project_id=${project} AND (released OR archived))
    GROUP BY m.issue_id HAVING bool_and(v.released OR v.archived)
  )` : kanbanPendingIssue;
  const scrum = board.kind === 'scrum';
  const activeSprint = scrum && sprint?.status === 'active' ? sprint.sprintId : undefined;
  const placed = scrum ? (activeSprint ? 'TRUE' : 'FALSE')
    : `(i.status_id<>ALL(ARRAY(SELECT status_id FROM mapped WHERE position=(SELECT max(position) FROM columns))) OR ${pending})`;
  const visibleCards = `SELECT i.id,i.board_rank,i.status_id FROM visible i
    WHERE ${placed} ${project ? 'AND i.project_id='+project : ''}
      AND i.type_id=ANY(ARRAY(SELECT id FROM types))
      AND (i.type_id<>ALL(ARRAY(SELECT id FROM types WHERE subtask)) OR i.parent_id IN (SELECT id FROM visible))`;
  const candidates = activeSprint ? await visibleMembership(client, visibleCards, sprintMembers, activeSprint, bind) : visibleCards;
  // The Kanban path can stop its ordered status scans after finding a preview.
  const materialized = scrum ? 'MATERIALIZED' : 'NOT MATERIALIZED';
  const {rows} = await client.query<WidgetRow>(
    `WITH visible AS NOT MATERIALIZED (${visible}), columns AS MATERIALIZED (
        SELECT id,name,position FROM board_columns WHERE board_id=${boardId} AND NOT backlog
      ), mapped AS MATERIALIZED (
        SELECT m.status_id,m.column_id,c.position FROM board_column_statuses m JOIN columns c ON c.id=m.column_id
        WHERE m.board_id=${boardId}
      ), types AS MATERIALIZED (
        SELECT id,subtask FROM issue_types WHERE NOT epic ${project ? 'AND project_id='+project : ''}
      ), candidates AS ${materialized} (
        ${candidates}
      ), status_totals AS (
        SELECT status_id,count(*)::int AS count FROM candidates
        WHERE status_id=ANY(ARRAY(SELECT status_id FROM mapped)) GROUP BY status_id
      ), totals AS (
        SELECT m.column_id,sum(t.count)::int AS count FROM status_totals t JOIN mapped m USING(status_id) GROUP BY m.column_id
      ), top_by_status AS MATERIALIZED (
        SELECT m.column_id,card.id,card.board_rank FROM mapped m CROSS JOIN LATERAL (
          SELECT id,board_rank FROM candidates WHERE status_id=m.status_id ORDER BY board_rank,id LIMIT ${cardsPerColumn}
        ) card
      )
      SELECT c.id AS "columnId",c.name AS "column",i.title,p.key||'-'||i.number AS key,i.project_id AS "projectId",
        coalesce(t.count,0) AS count
      FROM columns c LEFT JOIN totals t ON t.column_id=c.id LEFT JOIN LATERAL (
        SELECT id,board_rank FROM top_by_status WHERE column_id=c.id ORDER BY board_rank,id LIMIT ${cardsPerColumn}
      ) drawn ON true
      LEFT JOIN issues i ON i.id=drawn.id LEFT JOIN projects p ON p.id=i.project_id
      ORDER BY c.position,drawn.board_rank,drawn.id`, values,
  );
  const projectIds = new Set(rows.flatMap(row => typeof row.projectId === 'string' ? [row.projectId] : []));
  if (!matched) projectIds.add(board.projectId);
  return {rows, projectIds: [...projectIds], truncated: rows.some(row => Number(row.count) > cardsPerColumn)};
}

async function releaseContext(client: PoolClient, actor: Actor, widget: Extract<ReleaseWidget, {kind: 'versionReport'}>, {access, config}: Services) {
  const {projectId} = widget;
  await access.requireProject(actor, 'project.view', projectId, client, undefined, 'read');
  await access.requireProject(actor, 'report.view', projectId, client, undefined, 'read');
  const version = await findVersion(client, projectId, widget.versionId);
  if (version.archived) throw missingVersion();
  if (widget.boardId) {
    const board = await config.readable(actor, widget.boardId, client);
    if (!board.filterId && board.projectId !== projectId) throw new ApiError(404, 'NOT_FOUND', 'Board not found');
    if (board.kind !== 'scrum') throw new ApiError(400, 'SCRUM_BOARD_REQUIRED', 'Choose a Scrum board for this gadget');
    return board;
  }
}

function releaseRows(rows: WidgetRow[], projectIds: string[]) {
  return {rows: rows.slice(0, versionsLimit), projectIds, truncated: rows.length > versionsLimit};
}

async function roadMap(client: PoolClient, actor: Actor, widget: Extract<ReleaseWidget, {kind: 'roadMap'}>, {access}: Services) {
  const scope = dashboardProjects(access, actor, selectedProjects(widget));
  const {rows: projects} = await client.query<{id: string}>('SELECT id FROM (' + scope.sql + ') p', scope.values);
  const projectIds = projects.map(({id}) => id);
  if (!projectIds.length) throw missingProject();
  const {rows} = await client.query<WidgetRow & {id: string; projectId: string}>(
    `SELECT v.id,v.project_id AS "projectId",p.key AS "projectKey",v.name,v.release_date::text AS "releaseDate"
      FROM release_versions v JOIN projects p ON p.id=v.project_id
      WHERE v.project_id=ANY($1::uuid[]) AND NOT v.archived AND NOT v.released
        AND v.release_date BETWEEN current_date AND current_date+$2::integer
      ORDER BY v.release_date,v.name,v.id LIMIT ${versionsLimit + 1}`, [projectIds, widget.days],
  );
  const groups = new Map<string, string[]>();
  for (const {id, projectId} of rows.slice(0, versionsLimit)) {
    const group = groups.get(projectId) ?? [];
    group.push(id);
    groups.set(projectId, group);
  }
  if (!groups.size) return releaseRows(rows, projectIds);
  const values: unknown[] = [];
  const progressSql = [...groups].map(([projectId, ids]) => {
    const scope = releaseProgressScope(access, actor, projectId);
    const offset = values.length;
    values.push(...scope.values, ids);
    return '(' + scope.select('$' + (scope.values.length + 1)).replace(/\$(\d+)/g,
      (_, index: string) => '$' + (offset + Number(index))) + ')';
  }).join(' UNION ALL ');
  const {rows: counts} = await client.query<{id: string; todo: number; inProgress: number; done: number}>(progressSql, values);
  const progress = new Map(counts.map(({id, ...data}) => [id, data]));
  return releaseRows(rows.map(row => ({...row, ...(progress.get(row.id) ?? {todo: 0, inProgress: 0, done: 0})})), projectIds);
}

async function versionReport(client: PoolClient, actor: Actor, widget: Extract<ReleaseWidget, {kind: 'versionReport'}>, services: Services) {
  const board = await releaseContext(client, actor, widget, services);
  const matched = board?.filterId && await services.config.matchedRows(actor, board, client);
  const scope = matched ? undefined : visibleIssues(services.access, actor);
  const values: unknown[] = scope ? [...scope.values] : [];
  const bind = (value: unknown) => '$' + values.push(value);
  const visible = matched ? matched(bind) : scope!.sql;
  const project = bind(widget.projectId);
  const version = bind(widget.versionId);
  const boardId = board && bind(board.id);
  const columnBounds = boardId
    ? `, bounds AS (SELECT min(position) AS first,max(position) AS last
        FROM board_columns WHERE board_id=${boardId} AND NOT backlog)` : '';
  const statusJoins = boardId
    ? `JOIN board_column_statuses mapping ON mapping.board_id=${boardId} AND mapping.status_id=i.status_id
        JOIN board_columns c ON c.id=mapping.column_id AND NOT c.backlog CROSS JOIN bounds b`
    : 'JOIN issue_statuses s ON s.id=i.status_id';
  const category = boardId
    ? "CASE WHEN c.position=b.last THEN 'done' WHEN c.position=b.first THEN 'todo' ELSE 'in_progress' END"
    : 's.category';
  const assignedTo = (parameter: string) =>
    `SELECT issue_id FROM release_issue_versions WHERE version_id=${parameter} AND field='fixVersions'`;
  const matchingIssues = `SELECT i.id,i.status_id,i.story_points,i.created_at FROM (${visible}) i
    WHERE i.project_id=${project} AND i.type_id<>ALL(ARRAY(SELECT id FROM issue_types WHERE project_id=${project} AND subtask))`;
  const members = await visibleMembership(client, matchingIssues, assignedTo, widget.versionId, bind);
  const cap = Number.MAX_VALUE + '::numeric';
  const prediction = (rate: string) =>
    `CASE WHEN NOT released AND coalesce(completed,0)>0 AND completed>=estimate*0.1
       AND elapsed>=0 AND remaining_days*${rate}<=DATE '9999-12-31'-current_date
       THEN (current_date+ceil(remaining_days*${rate})::integer)::text
       WHEN released THEN release_date::text END`;
  const {rows} = await client.query<WidgetRow>(
    `WITH selected AS MATERIALIZED (
       SELECT id,project_id,name,start_date,release_date,released FROM release_versions
       WHERE project_id=${project} AND NOT archived AND id=${version}
     ) ${columnBounds}, status_totals AS (
       SELECT status_id,count(*)::int AS issue_count,coalesce(sum(story_points::numeric),0) AS estimate,
         min(created_at)::date AS earliest
       FROM (${members}) i GROUP BY status_id
     ), progress AS (
       SELECT ${version}::uuid AS id,sum(i.issue_count) FILTER (WHERE (${category})='todo')::int AS todo,
         sum(i.issue_count) FILTER (WHERE (${category})='in_progress')::int AS "inProgress",
         sum(i.issue_count) FILTER (WHERE (${category})='done')::int AS done,
         coalesce(sum(i.estimate),0) AS estimate,
         coalesce(sum(i.estimate) FILTER (WHERE (${category})='done'),0) AS completed,
         min(i.earliest) AS earliest
       FROM status_totals i ${statusJoins}
     ), estimates AS (
       SELECT v.*,p.todo,p."inProgress",p.done,p.estimate,p.completed,
         current_date-coalesce(v.start_date,p.earliest,current_date) AS elapsed,
         greatest(p.estimate-p.completed,0)*greatest(1,current_date-coalesce(v.start_date,p.earliest,current_date)) /
           nullif(p.completed,0) AS remaining_days
       FROM selected v LEFT JOIN progress p USING (id)
     )
     SELECT id,project_id AS "projectId",name,release_date::text AS "releaseDate",
       coalesce(todo,0) AS todo,coalesce("inProgress",0) AS "inProgress",coalesce(done,0) AS done,
       least(coalesce(estimate,0),${cap})::float8 AS "totalEstimate",
       least(coalesce(completed,0),${cap})::float8 AS "completedEstimate",
       ${prediction('1')} AS "projectedDate", ${prediction('(1/1.1)')} AS "optimisticDate",
       ${prediction('(1/0.9)')} AS "pessimisticDate"
       FROM estimates`, values,
  );
  const projectIds = [widget.projectId];
  if (board && board.projectId !== widget.projectId &&
    await services.access.can(actor, 'board.view', {projectId: board.projectId}, client, 'read'))
    projectIds.push(board.projectId);
  return releaseRows(rows, projectIds);
}

export async function validateAgileGadget(client: PoolClient, actor: Actor, widget: DashboardWidget, services: Services) {
  if (isBoardGadget(widget)) await readBoard(client, actor, widget, services);
  if (widget.kind === 'versionReport') await releaseContext(client, actor, widget, services);
}

export async function agileGadget(
  client: PoolClient, actor: Actor, widget: DashboardWidget, services: Services, prepare?: Prepare,
): Promise<GadgetResult | undefined> {
  if (widget.kind === 'roadMap') return roadMap(client, actor, widget, services);
  if (widget.kind === 'versionReport') return versionReport(client, actor, widget, services);
  if (!isBoardGadget(widget)) return undefined;
  const context = await readBoard(client, actor, widget, services);
  let scope = context.board.filterId ? [] : [context.board.projectId];
  if (context.board.filterId && prepare) {
    const {q, reader} = await services.config.filterContext(actor, context.board, client);
    const selected = (await prepare(q ?? '', reader)).selectProjects(services.access.accessibleProjects(reader));
    const {rows} = await client.query<{id: string}>(selected.sql, selected.values);
    scope = rows.map(({id}) => id);
  }
  if (widget.kind === 'agileWallboard') {
    const board = await wallboard(client, actor, services.access, context);
    return {...board, projectIds: [...new Set([...scope, ...board.projectIds])]};
  }
  if (!context.sprint) return {rows: [], projectIds: scope};
  const {sprint} = context;
  const rows = widget.kind === 'daysRemaining' ? sprint.status === 'active' ? [sprint] : []
    : await readSprintReport(client, actor, widget, {...context, sprint}, services.access);
  return {rows, projectIds: scope};
}
