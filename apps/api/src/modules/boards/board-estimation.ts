import type { Actor, BoardEstimation, BoardIssue } from '@taskcup/shared';
import { ApiError, type AccessService } from '../../core';
import type { IssueConnection } from '../issues';

type ProjectScope = {sql: string; values: readonly unknown[]};
type Bind = (value: unknown) => string;

function numericFieldTypes(fieldId: string, projects: ProjectScope, bind: Bind) {
  const field = bind(fieldId);
  const parameters = projects.values.map(bind);
  const visible = projects.sql.replace(/\$(\d+)/g, (_, offset: string) => parameters[Number(offset) - 1]!);
  const types = `SELECT t.id FROM issue_types t JOIN customfield_definitions d ON d.id=${field}::uuid AND d.kind='number'
    WHERE t.project_id IN (SELECT id FROM (${visible}) estimation_projects) AND customfield_visible(d,t.project_id,t.id)`;
  return {field, types};
}

export function boardEstimateSql(estimation: BoardEstimation | undefined, projects: ProjectScope, bind: Bind) {
  switch (estimation?.mode) {
    case 'originalEstimate':
      return {expression: 'i.worklog_original', joins: '', allowed: 'true'};
    case 'issueCount':
      return {expression: '1', joins: '', allowed: 'true'};
    case 'number': {
      const {field, types} = numericFieldTypes(estimation.fieldId, projects, bind);
      const allowed = 'estimate_types.id IS NOT NULL';
      return {expression: 'board_estimate.number_value', allowed, joins: `
        LEFT JOIN (WITH field_types AS MATERIALIZED (${types}) SELECT id FROM field_types)
          estimate_types ON estimate_types.id=i.type_id
        LEFT JOIN customfield_values board_estimate
          ON board_estimate.issue_id=i.id AND board_estimate.field_id=${field}::uuid AND ${allowed}`};
    }
    default:
      return {expression: 'i.story_points', joins: '', allowed: 'true'};
  }
}

export async function validateBoardEstimation(
  client: IssueConnection, access: AccessService, actor: Actor, projectId: string | null, estimation: BoardEstimation | undefined,
) {
  if (estimation?.mode !== 'number') return;
  const projects = projectId ? {sql: 'SELECT $1::uuid AS id', values: [projectId]}
    : access.accessibleProjects(actor, 'issue.view', 'read');
  const values: unknown[] = [];
  const {types} = numericFieldTypes(estimation.fieldId, projects, value => '$' + values.push(value));
  if (!(await client.query(types + ' LIMIT 1', values)).rowCount)
    throw new ApiError(404, 'NOT_FOUND', 'Numeric estimation field not found');
}

export async function presentBoardEstimates(
  client: IssueConnection, access: AccessService, actor: Actor, estimation: BoardEstimation | undefined, items: BoardIssue[],
) {
  if (!estimation || estimation.mode === 'storyPoints' || !items.length) return;
  const cards = items.flatMap(item => [item, ...(item.subtasks ?? [])]);
  if (estimation.mode === 'originalEstimate' || estimation.mode === 'issueCount') {
    for (const card of cards) card.estimate = estimation.mode === 'issueCount' ? 1 : card.timeTracking?.originalEstimate ?? null;
    return;
  }
  const values: unknown[] = [cards.map(({id}) => id)];
  const {joins, expression} = boardEstimateSql(estimation, access.accessibleProjects(actor, 'issue.view', 'read'),
    value => '$' + values.push(value));
  const {rows} = await client.query<{id: string; estimate: number | null}>(
    `SELECT i.id,${expression} AS estimate FROM unnest($1::uuid[]) requested(id)
     JOIN LATERAL (SELECT id,type_id FROM issues WHERE id=requested.id LIMIT 1) i ON true
     ${joins}`, values,
  );
  const estimates = new Map(rows.map(({id, estimate}) => [id, estimate]));
  for (const card of cards) card.estimate = estimates.get(card.id) ?? null;
}
