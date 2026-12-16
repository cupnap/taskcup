import type { Actor, BoardEstimation, ReportIssue, SprintExitOutcome, SprintStatus } from '@taskcup/shared';
import type { PoolClient } from 'pg';
import type { AccessService } from '../../core';
import { boardEstimateSql, sprintHistoryProject } from '../boards';
import { visibleIssues } from '../issues';
import { isBoardDone, type Column } from './board-columns';
import type { Membership } from './calculations';
import { estimateField, estimateHistoryPredicate, historicalEstimate } from './estimation';
import { statusRevisions, valueAt, type IssueChange } from './history';

export type SprintInfo = {
  id: string; name: string; status: SprintStatus; importedCompletion?:boolean;
  start: number | null; stop: number | null; plannedStart: number | null; target: number | null;
};

type SprintRow = ReportIssue & {
  sprintId: string; entered: number; left: number | null;
  startPoints: number | null; endPoints: number | null; outcome: SprintExitOutcome | null;
  doneAtExit: boolean | null; importedInterval:boolean; statusId: string; statusAtExit: string; history: IssueChange[];
  estimateAllowed: boolean; laterEstimate: {before: unknown} | null;
};

function timeline(row: SprintRow, start: number, columns: ReadonlyMap<string, Column>, estimation: BoardEstimation) {
  const entry = Math.max(start, row.entered);
  const legacyResolution = row.history.some(change => change.field === 'statusId')
    ? [] : row.history.filter(change => change.field === 'resolvedAt');
  const statuses = statusRevisions(row.history, row.statusAtExit);
  const entryStatus = valueAt(statuses, entry)!;
  const startDone = legacyResolution.length ? legacyResolution[0]!.before !== null
    : columns.has(entryStatus) ? isBoardDone(columns, entryStatus) : row.doneAtExit ?? false;
  const changes: Membership['changes'] = statuses.slice(1).map(({at,value}) => ({at, done:isBoardDone(columns,value)}));
  for (const {at, after} of legacyResolution) changes.push({at, done: after !== null});
  const field = estimateField(estimation);
  for (const change of row.history) {
    if (row.estimateAllowed && (change.field === field || change.field === 'customFields')) {
      changes.push({at: change.at, points: historicalEstimate(change.after, estimation)});
    }
  }
  changes.sort((a,b) => a.at - b.at);
  return { startDone, changes };
}

export function readSprints(client: PoolClient, sprintIds: string[], zone: string) {
  return client.query<SprintInfo>(
    `SELECT id,name,status,imported_completion AS "importedCompletion",
      floor(extract(epoch FROM started_at)*1000)::float8 AS start,
      floor(extract(epoch FROM completed_at)*1000)::float8 AS stop,
      extract(epoch FROM (start_date::timestamp AT TIME ZONE $2))::float8*1000 AS "plannedStart",
      extract(epoch FROM ((end_date+1)::timestamp AT TIME ZONE $2))::float8*1000-1 AS target
      FROM board_sprints WHERE id=ANY($1::uuid[]) AND deleted_at IS NULL
      ORDER BY completed_at DESC,id LIMIT 7`, [sprintIds, zone],
  ).then(({rows}) => rows);
}

export function reportProjectPredicate(access: AccessService, actor: Actor, projectId: string | null,
  bind: (value: unknown) => string, target = 'i.project_id',
) {
  if (projectId) return target + '=' + bind(projectId);
  const allowed = access.accessibleProjects(actor, 'report.view', 'read');
  const parameters = allowed.values.map(bind);
  const projects = allowed.sql.replace(/\$(\d+)/g, (_, index: string) => parameters[Number(index) - 1]!);
  return `${target} IN (SELECT id FROM (${projects}) report_projects)`;
}

export async function readMemberships(
  client: PoolClient, access: AccessService, actor: Actor, sprints: readonly SprintInfo[],
  now: number, projectId: string | null, bindRows: ((bind: (value: unknown) => string) => string) | undefined,
  columns: ReadonlyMap<string, Column>, estimation: BoardEstimation, replayStatus: boolean, replayLegacyResolution = false,
) {
  const scope = visibleIssues(access, actor, true);
  const values: unknown[] = bindRows ? [] : [...scope.values];
  const bind = (value: unknown) => '$' + values.push(value);
  const visible = bindRows ? bindRows(bind) : scope.sql;
  const report = reportProjectPredicate(access, actor, projectId, bind, sprintHistoryProject('h','s'));
  const ids = bind(sprints.map(({id}) => id));
  const measure = boardEstimateSql(estimation, access.accessibleProjects(actor, 'issue.view', 'read'), bind);
  const usesEstimateHistory = estimation.mode === 'originalEstimate' || estimation.mode === 'number';
  const estimatePredicate = usesEstimateHistory
    ? `${estimateHistoryPredicate(estimation, bind, 'v')} AND ${measure.allowed}` : 'false';
  const statusPredicate = replayStatus
    ? `v.field IN ('statusId'${estimation.mode === 'storyPoints' ? ",'storyPoints'" : ''}${replayLegacyResolution ? ",'resolvedAt'" : ''})`
    : 'false';
  const laterEstimate = usesEstimateHistory ? `LEFT JOIN LATERAL (
    SELECT jsonb_build_object('before',v.old_value) AS event
    FROM issue_history v WHERE v.issue_id=i.id AND (${estimatePredicate})
      AND v.created_at>h.left_at ORDER BY v.created_at,v.id LIMIT 1
  ) next_estimate ON true` : '';
  // A known member without an entry interval or exit outcome would turn a
  // partial sum into a false sprint total. Restrict this check to visible work.
  const complete=sprints.some(s=>s.importedCompletion)?`AND s.id NOT IN (
    SELECT DISTINCT m.sprint_id FROM board_imported_sprint_members m JOIN visible pending ON pending.id=m.issue_id
    JOIN board_sprints closed ON closed.id=m.sprint_id AND closed.imported_completion
    WHERE m.sprint_id=ANY(${ids}::uuid[]) AND pending.project_id=closed.project_id AND pending.archived_at IS NULL
      AND pending.trash_root IS NULL AND NOT EXISTS (SELECT FROM board_sprint_history known
        WHERE known.sprint_id=m.sprint_id AND known.issue_id=m.issue_id AND known.imported_interval
          AND known.exit_outcome IN ('done_at_completion','carried_over'))
  )`:'';
  const {rows} = await client.query<SprintRow>(
    `WITH visible AS NOT MATERIALIZED (${visible})
      SELECT i.id, p.key || '-' || i.number AS key, i.title,h.subtask,${measure.expression} AS points,
        ${measure.allowed} AS "estimateAllowed",
        ${usesEstimateHistory ? 'next_estimate.event' : 'NULL::jsonb'} AS "laterEstimate",
        h.sprint_id AS "sprintId",
        floor(extract(epoch FROM h.entered_at)*1000)::float8 AS entered,
        floor(extract(epoch FROM h.left_at)*1000)::float8 AS "left",
        h.start_points AS "startPoints", h.end_points AS "endPoints", h.exit_outcome AS outcome,
        h.done_at_exit AS "doneAtExit",h.imported_interval AS "importedInterval", i.status_id AS "statusId",
        coalesce(later.old_status,i.status_id::text) AS "statusAtExit",
        coalesce(ch.history,'[]'::jsonb) AS history
      FROM board_sprint_history h JOIN visible i ON i.id=h.issue_id
      JOIN projects p ON p.id=i.project_id
      JOIN board_sprints s ON s.id=h.sprint_id
      ${measure.joins} ${laterEstimate}
      LEFT JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
          'at',floor(extract(epoch FROM v.created_at)*1000),'field',v.field,'before',v.old_value,'after',v.new_value
        ) ORDER BY v.created_at,v.id) AS history
        FROM issue_history v WHERE v.issue_id=i.id AND ((${statusPredicate}) OR (${estimatePredicate}))
          AND v.created_at >= greatest(h.entered_at,s.started_at)
          AND v.created_at <= coalesce(h.left_at,s.completed_at,transaction_timestamp())
      ) ch ON ${replayStatus || usesEstimateHistory ? 'TRUE' : 'FALSE'}
      LEFT JOIN LATERAL (
        SELECT v.old_value #>> '{}' AS old_status
        FROM issue_history v WHERE v.issue_id=i.id AND v.field='statusId' AND v.created_at>h.left_at
        ORDER BY v.created_at,v.id LIMIT 1
      ) later ON true
      WHERE h.sprint_id=ANY(${ids}::uuid[]) AND (NOT s.imported_completion OR h.imported_interval) ${complete} AND ${report} AND i.archived_at IS NULL AND i.trash_root IS NULL
      ORDER BY h.entered_at,h.id`, values,
  );
  const selected = new Map(sprints.map(sprint => [sprint.id, sprint]));
  const result = new Map<string, Membership[]>(),insufficient=new Set<string>();
  for (const row of rows) {
    const { sprintId, id, key, title, subtask, points } = row;
    const sprint = selected.get(sprintId)!;
    const start = sprint.start ?? now;
    const currentDone = isBoardDone(columns, row.statusId);
    const doneAtExit = !row.importedInterval && row.left !== null && columns.has(row.statusAtExit)
      ? isBoardDone(columns, row.statusAtExit) : row.doneAtExit;
    // An exit classification alone cannot reconstruct a historical burn chart.
    if (replayStatus && row.importedInterval && !row.history.some(change=>change.field==='statusId')) {
      insufficient.add(sprintId);
      continue;
    }
    const status = replayStatus ? timeline(row, start, columns, estimation) : {startDone: currentDone, changes: []};
    const endEstimate = row.laterEstimate ? historicalEstimate(row.laterEstimate.before, estimation) : points;
    const firstEstimate = usesEstimateHistory
      ? row.history.find(({field}) => field === estimateField(estimation) || field === 'customFields') : undefined;
    const startEstimate = firstEstimate ? historicalEstimate(firstEstimate.before, estimation) : endEstimate;
    const member: Membership = {
      issue: {id,key,title,subtask,points},
      entered: row.entered, left: row.left,
      startPoints: estimation.mode === 'storyPoints' && sprint.status !== 'planned' ? row.startPoints : startEstimate,
      endPoints: estimation.mode === 'storyPoints' ? row.endPoints : endEstimate,
      outcome: row.outcome, doneAtExit, currentDone,
      ...status,
    };
    const existing = result.get(sprintId);
    if (existing) existing.push(member);
    else result.set(sprintId,[member]);
  }
  for (const id of insufficient) result.delete(id);
  return result;
}
