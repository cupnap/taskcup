import {formatWorklogDuration, worklogEstimateSchema, worklogMaxSeconds, type Actor, type IssueSummary, type WorklogAdjustment,
  type WorklogFields, type WorklogSettings} from '@taskcup/shared';
import {ApiError, visibleIssues, type AccessService, type Transaction} from '../../core';
import {recordIssueChanges, registerIssueExtension, type IssueConnection} from '../issues';
import {worklogIssueTotalsReady, worklogTimeColumns, worklogTimeJoins} from './read-model';
import {enabledWorklogSettings, parseWorklogDuration, readWorklogSettings} from './settings';
import {aggregateTimeSql, visibleSubtaskTotals, worklogSubtaskRollup, worklogVisibleSubtaskJoin} from './totals';

type Estimates = {originalEstimate: number | null; remainingEstimate: number | null};
type EstimateField = keyof Estimates;
const nullEstimates: Estimates = {originalEstimate: null, remainingEstimate: null};

export async function readEstimates(client: IssueConnection, issueId: string): Promise<Estimates> {
  const {rows: [row]} = await client.query<Estimates>(
    `SELECT original_seconds AS "originalEstimate",remaining_seconds AS "remainingEstimate"
      FROM worklog_estimates WHERE issue_id=$1`, [issueId],
  );
  return row ?? nullEstimates;
}

// The caller either created or locked the issue before reading and replacing estimates.
async function saveEstimates(client: IssueConnection, issueId: string, state: Estimates) {
  const {originalEstimate, remainingEstimate} = state;
  if (originalEstimate === null && remainingEstimate === null) {
    await client.query('DELETE FROM worklog_estimates WHERE issue_id=$1', [issueId]);
    return;
  }
  await client.query(
    `INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds) VALUES($1,$2,$3)
     ON CONFLICT(issue_id) DO UPDATE SET original_seconds=excluded.original_seconds,remaining_seconds=excluded.remaining_seconds`,
    [issueId, originalEstimate, remainingEstimate],
  );
}

export async function adjustEstimate(
  tx: Transaction, issue: IssueSummary, actor: Actor, settings: WorklogSettings,
  adjustment: WorklogAdjustment = {mode: 'auto'}, delta: number, manualDirection: 1 | -1,
  restriction: string | null,
) {
  if (adjustment.mode === 'leave' || (adjustment.mode === 'auto' && delta === 0)) return false;
  const before = await readEstimates(tx.client, issue.id);
  const current = before.remainingEstimate;
  if (current === null && adjustment.mode === 'auto') return false;
  const next = adjustment.mode === 'set' ? parseWorklogDuration(adjustment.seconds, settings)
    : Math.max(0, (current ?? 0) + (adjustment.mode === 'manual'
      ? manualDirection * parseWorklogDuration(adjustment.seconds, settings) : -delta));
  if (next > worklogMaxSeconds) throw new ApiError(400, 'INVALID_INPUT', 'Remaining estimate exceeds the supported duration');
  if (next === current) return false;
  await saveEstimates(tx.client, issue.id, {...before, remainingEstimate: next});
  await recordIssueChanges(tx, issue, actor.id, [{field: 'remainingEstimate', before: current, after: next}], restriction);
  return true;
}

async function estimateChange(
  tx: Transaction, issue: IssueSummary, field: EstimateField, value: string | number | null,
) {
  const settings = await enabledWorklogSettings(tx.client);
  const before = await readEstimates(tx.client, issue.id);
  const time = value === null ? null : parseWorklogDuration(value, settings);
  const after = {...before, [field]: time};
  if (field === 'originalEstimate' && before.originalEstimate !== time &&
      before.remainingEstimate === before.originalEstimate) {
    const {rowCount} = await tx.client.query(
      'SELECT 1 FROM worklog_entries WHERE issue_id=$1 LIMIT 1', [issue.id],
    );
    if (!rowCount) after.remainingEstimate = time;
  }
  const changes = (['originalEstimate', 'remainingEstimate'] as const).flatMap(key => before[key] === after[key] ? []
    : [{field: key, before: before[key], after: after[key]}]);
  if (changes.length) await saveEstimates(tx.client, issue.id, after);
  return changes;
}

type TimeRow = Estimates & {issueId: string; timeSpent: number | null; workRatio: number | null;
  aggregateOriginalEstimate: number | null; aggregateRemainingEstimate: number | null; aggregateTimeSpent: number | null};

export async function readWorklogFields(
  client: IssueConnection, access: AccessService, actor: Actor, issueIds: readonly string[],
  subtasks?: {sql: string; values: readonly unknown[]},
): Promise<Map<string, WorklogFields>> {
  if (!issueIds.length) return new Map();
  const ready = worklogIssueTotalsReady();
  // Only issues with their own time or a subtask rollup can have time fields. Most cards have neither,
  // and the visibility query below costs several milliseconds to plan for every board response.
  const timed = ready ? (await client.query<{id:string;project_id:string}>(
    `SELECT i.id,i.project_id FROM issues i WHERE i.id=ANY($1::uuid[]) AND (i.worklog_original IS NOT NULL
      OR i.worklog_remaining IS NOT NULL OR i.worklog_spent IS NOT NULL
      OR EXISTS (SELECT FROM worklog_subtask_totals ws WHERE ws.issue_id=i.id))`, [issueIds])).rows : undefined;
  if (timed?.length === 0) return new Map();
  const visible = visibleIssues(access, actor);
  const ids = '$' + (visible.values.length + 1);
  const values: unknown[] = [...visible.values, timed?.map(({id}) => id) ?? issueIds];
  // A subtask shares its parent's project. Reuse the page's project scope
  // for both its own estimates and the visible child rollups.
  const readable = timed && visible.forProjects
    ? visible.forProjects('$' + values.push([...new Set(timed.map(({project_id}) => project_id))]) + '::uuid[]')
    : visible.sql;
  let subtaskFilter = '';
  if (subtasks) {
    const shifted = subtasks.sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (Number(position) + values.length));
    subtaskFilter = 'AND child.id IN (' + shifted + ')';
    values.push(...subtasks.values);
  }
  const {original, remaining, spent, ratio} = worklogTimeColumns(ready);
  const {rows} = await client.query<TimeRow>(
    `WITH readable AS NOT MATERIALIZED (${readable}), worklog_visible_subtasks AS (
        ${visibleSubtaskTotals('SELECT * FROM readable', ids, subtaskFilter + (ready ? `
        AND EXISTS (SELECT 1 FROM worklog_subtask_totals
          WHERE child_count>0 AND issue_id=ANY(${ids}::uuid[]))` : ''), ready)}
      )
      SELECT i.id AS "issueId",${original} AS "originalEstimate",${remaining} AS "remainingEstimate",
        ${spent}::float8 AS "timeSpent",${ratio}::float8 AS "workRatio",
        (${aggregateTimeSql('OriginalEstimate', !!subtasks, ready)})::float8 AS "aggregateOriginalEstimate",
        (${aggregateTimeSql('RemainingEstimate', !!subtasks, ready)})::float8 AS "aggregateRemainingEstimate",
        (${aggregateTimeSql('TimeSpent', !!subtasks, ready)})::float8 AS "aggregateTimeSpent"
      FROM (SELECT DISTINCT unnest(${ids}::uuid[]) AS id) page
      JOIN LATERAL (SELECT * FROM readable WHERE id=page.id LIMIT 1) i ON true
      ${ready ? worklogSubtaskRollup : worklogTimeJoins(false, 'i', true)} ${worklogVisibleSubtaskJoin}`,
    values,
  );
  const result = new Map<string, WorklogFields>();
  for (const {issueId, originalEstimate, remainingEstimate, timeSpent, workRatio,
    aggregateOriginalEstimate, aggregateRemainingEstimate, aggregateTimeSpent} of rows) {
    const hasOwn = originalEstimate !== null || remainingEstimate !== null || timeSpent !== null;
    if (!hasOwn && aggregateOriginalEstimate === null && aggregateRemainingEstimate === null && aggregateTimeSpent === null) continue;
    result.set(issueId, {
      ...(hasOwn && {originalEstimate, remainingEstimate, timeSpent: timeSpent ?? 0}),
      ...(workRatio !== null && {workRatio}),
      ...(aggregateOriginalEstimate !== null && {aggregateOriginalEstimate}),
      ...(aggregateRemainingEstimate !== null && {aggregateRemainingEstimate}),
      aggregateTimeSpent: aggregateTimeSpent ?? 0,
    });
  }
  return result;
}

export function registerWorklogIssueExtensions() {
  const presentations = new WeakMap<readonly IssueSummary[], Promise<Map<string, WorklogFields>>>();
  function present(key: keyof WorklogFields) {
    return async (issues: readonly IssueSummary[], actor: Actor, client: IssueConnection, access: AccessService) => {
      let snapshot = presentations.get(issues);
      if (!snapshot) {
        snapshot = readWorklogFields(client, access, actor, issues.map(({id}) => id));
        presentations.set(issues, snapshot);
      }
      const fields = await snapshot;
      return new Map(issues.flatMap(({id}) => {
        const value = fields.get(id)?.[key];
        return value === undefined ? [] : [[id, value]];
      }));
    };
  }
  for (const key of ['originalEstimate', 'remainingEstimate'] as const) {
    registerIssueExtension({
      key,
      create: {
        schema: worklogEstimateSchema.optional(),
        async save(tx, issue, value, actor) {
          if (value === undefined || value === null) return;
          await recordIssueChanges(tx, issue, actor.id, await estimateChange(tx, issue, key, value));
        },
      },
      update: {schema: worklogEstimateSchema, save: (tx, issue, value) => estimateChange(tx, issue, key, value)},
      history: {
        labelKey: 'worklog.' + key,
        async format(values, {actor, client}) {
          const settings = await readWorklogSettings(client);
          return values.map(value => typeof value === 'number' ? formatWorklogDuration(value, settings, actor.language ?? 'en') : null);
        },
      },
      present: present(key),
    });
  }
  for (const key of ['timeSpent', 'workRatio', 'aggregateOriginalEstimate', 'aggregateRemainingEstimate', 'aggregateTimeSpent'] as const)
    registerIssueExtension({key, present: present(key)});
}
