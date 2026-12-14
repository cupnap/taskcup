import {worklogTimeColumns, worklogTimeJoins} from './read-model';

export const worklogSubtaskRollup = 'LEFT JOIN worklog_subtask_totals ws ON ws.issue_id=i.id';
export const worklogVisibleSubtaskJoin = 'LEFT JOIN worklog_visible_subtasks vs ON vs.issue_id=i.id';

function childTimeTotals(visible: string, parent: string, selection: string, ready: boolean) {
  const {original, remaining, spent} = worklogTimeColumns(ready, 'child');
  return `SELECT count(*) AS child_count,
      sum(${original}) AS original_seconds,sum(${remaining}) AS remaining_seconds,
      sum(${spent})::bigint AS spent_seconds
    FROM (${visible}) child JOIN issue_types t ON t.id=child.type_id AND t.subtask
    ${worklogTimeJoins(ready, 'child', true)}
    WHERE child.parent_id=${parent}
      AND (${original} IS NOT NULL OR ${remaining} IS NOT NULL OR ${spent} IS NOT NULL)
      ${selection}`;
}

export function visibleSubtaskTotals(visible: string, parents: string, selection: string, ready: boolean) {
  if (!ready) return `SELECT page.id AS issue_id,vs.*
    FROM unnest(${parents}::uuid[]) page(id)
    CROSS JOIN LATERAL (${childTimeTotals(visible, 'page.id', selection, false)}) vs`;
  return `SELECT ws.issue_id,vs.*
    FROM worklog_subtask_totals ws
    CROSS JOIN LATERAL (${childTimeTotals(visible, 'ws.issue_id', selection, true)}) vs
    WHERE ws.issue_id=ANY(${parents}::uuid[]) AND ws.child_count>0`;
}

const columns = {OriginalEstimate: 'original', RemainingEstimate: 'remaining', TimeSpent: 'spent'} as const;
export type AggregateTime = keyof typeof columns;

function childTotal(column: string) {
  return `CASE WHEN ws.child_count=vs.child_count THEN
    CASE WHEN ws.${column}_count>0 THEN ws.${column}_seconds END
    ELSE vs.${column}_seconds END`;
}

export function aggregateTimeSql(field: AggregateTime, filtered: boolean, ready: boolean) {
  const column = columns[field];
  const child = filtered || !ready ? `vs.${column}_seconds` : childTotal(column);
  const own = worklogTimeColumns(ready)[column];
  const sum = `coalesce(${own}+coalesce(${child},0),${child})`;
  return ready ? `CASE WHEN ws.issue_id IS NULL THEN ${own} ELSE ${sum} END` : sum;
}

export function childTotalsByIssue(visible: string, ready: boolean, parents?: string) {
  if (!ready) {
    const {original, remaining, spent} = worklogTimeColumns(false, 'child');
    return `SELECT jsonb_object_agg(rollup.parent_id::text, jsonb_build_array(
        rollup.original_seconds,rollup.remaining_seconds,rollup.spent_seconds)) AS totals
      FROM (
        SELECT child.parent_id,sum(${original}) AS original_seconds,
          sum(${remaining}) AS remaining_seconds,sum(${spent})::bigint AS spent_seconds
        FROM (${visible}) child JOIN issue_types t ON t.id=child.type_id AND t.subtask
        ${worklogTimeJoins(false, 'child', !!parents)}
        WHERE child.parent_id IS NOT NULL
          ${parents ? 'AND child.parent_id=ANY(' + parents + '::uuid[])' : ''}
          AND (${original} IS NOT NULL OR ${remaining} IS NOT NULL OR ${spent} IS NOT NULL)
        GROUP BY child.parent_id
      ) rollup`;
  }
  // Subtasks share their parent's project. Seek both keys so a live-issue
  // index led by project_id cannot scan every project for each parent.
  return `WITH tracked_parents AS MATERIALIZED (
      SELECT * FROM worklog_subtask_totals WHERE child_count>0
      ${parents ? 'AND issue_id=ANY(' + parents + '::uuid[])' : ''}
    )
    SELECT jsonb_object_agg(ws.issue_id::text,
      jsonb_build_array(${childTotal('original')},${childTotal('remaining')},${childTotal('spent')})) AS totals
    FROM tracked_parents ws
    CROSS JOIN LATERAL (SELECT project_id FROM issues WHERE id=ws.issue_id OFFSET 0) parent
    CROSS JOIN LATERAL (${childTimeTotals(visible, 'ws.issue_id', 'AND child.project_id=parent.project_id', true)}) vs`;
}

export function aggregateTimeFromMap(field: AggregateTime, relation: string, ready: boolean) {
  const index = Object.keys(columns).indexOf(field);
  const child = `(((SELECT totals FROM ${relation})->i.id::text)->>${index})::bigint`;
  // A numeric addition is NULL only when neither side contributes. Zero is
  // a valid estimate and stays distinguishable from an unset estimate.
  const own = worklogTimeColumns(ready)[columns[field]];
  if (!ready) return `coalesce(${own}+coalesce(${child},0),${child})`;
  return `CASE WHEN (i.id IN (SELECT issue_id FROM worklog_subtask_totals WHERE child_count>0)) IS NOT TRUE THEN ${own}
    WHEN ${own} IS NULL THEN ${child} ELSE ${own}+coalesce(${child},0) END`;
}
