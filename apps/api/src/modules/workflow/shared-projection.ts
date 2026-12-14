import {randomUUID} from 'node:crypto';
import type {SharedWorkflowImpact, WorkflowCondition, WorkflowScheme, WorkflowState, WorkflowValidator} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {IssueConnection, StatusPlacement} from '../issues';
import {selectWorkflow} from './policy';

type TypeBinding = {id: string; catalogueId: string; name: string; available: boolean};
export type WorkflowTransfer = {projectId: string; placements: StatusPlacement[]};
export type ProjectWorkflow = WorkflowState & {
  projectId: string;
  sharedSchemeId: string | null;
  sharedStatusIds: Record<string, string>;
  migrationId: string | null;
};
type ReplacementMap = {moves: Record<string, string>; typeMoves: Record<string, Record<string, string>>};

export function projectWorkflowTypes(scheme: WorkflowScheme, types: TypeBinding[]) {
  const localTypes = new Map(types.filter(type => type.available).map(type => [type.catalogueId, type.id]));
  return scheme.workflows.flatMap(flow => {
    const typeIds = flow.typeIds.flatMap(typeId => localTypes.get(typeId) ?? []);
    return !flow.typeIds.length || typeIds.length ? [{...flow, typeIds}] : [];
  });
}

export async function workflowTypeBindings(client: IssueConnection, projectId: string) {
  const {rows} = await client.query<TypeBinding>(
    'SELECT id,catalogue_id AS "catalogueId",name,available FROM issue_types WHERE project_id=$1 ORDER BY id', [projectId],
  );
  return rows;
}

export function validateWorkflowMoves(
  before: WorkflowScheme, next: WorkflowScheme, input: ReplacementMap, typeIds: ReadonlySet<string>,
) {
  const sources = new Set(before.statuses.map(status => status.id));
  const targets = new Set(next.statuses.map(status => status.id));
  if (Object.keys(input.typeMoves).some(id => !typeIds.has(id)) ||
      [input.moves, ...Object.values(input.typeMoves)].some(moves =>
        Object.entries(moves).some(([source, target]) => !sources.has(source) || !targets.has(target)))) {
    throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Unknown work type, source or replacement status');
  }
}

function statusBindings(current: ProjectWorkflow, next: WorkflowScheme, sameScheme: boolean) {
  const bindings = new Map<string, string>();
  if (sameScheme) {
    for (const {id} of next.statuses) {
      const local = current.sharedStatusIds[id];
      if (local) bindings.set(id, local);
    }
  }
  const used = new Set(bindings.values());
  const previousByName = new Map(current.live.statuses.map(status => [status.name, status.id]));
  for (const {id, name} of next.statuses) {
    if (bindings.has(id)) continue;
    const matching = previousByName.get(name);
    const local = matching && !used.has(matching) ? matching : randomUUID();
    used.add(local);
    bindings.set(id, local);
  }
  return bindings;
}

export function projectWorkflowDefinition(scheme: WorkflowScheme, types: TypeBinding[], projectStatusIds: Record<string, string>) {
  const local = (id: string) => projectStatusIds[id]!;
  function condition(rule: WorkflowCondition): WorkflowCondition {
    if (rule.kind === 'previous-status') return {...rule, statusId: local(rule.statusId)};
    if (rule.kind === 'subtasks-in-status') return {...rule, statusIds: rule.statusIds.map(local)};
    return rule;
  }
  function validator(rule: WorkflowValidator): WorkflowValidator {
    return rule.kind === 'previous-status' ? {...rule, statusId: local(rule.statusId)} : rule;
  }
  return {
    statuses: scheme.statuses.map(status => ({...status, id: local(status.id)})),
    workflows: projectWorkflowTypes(scheme, types).map(flow => ({
      ...flow, initialStatusId: local(flow.initialStatusId), statusIds: flow.statusIds.map(local),
      transitions: flow.transitions.map(edge => ({
        ...edge, from: edge.from === null ? null : local(edge.from), to: local(edge.to),
        ...(edge.conditions && {conditions: edge.conditions.map(condition)}),
        ...(edge.validators && {validators: edge.validators.map(validator)}),
      })),
      ...(flow.approvals && {approvals: flow.approvals.map(step => ({
        ...step, statusId: local(step.statusId), approvedStatusId: local(step.approvedStatusId), declinedStatusId: local(step.declinedStatusId),
      }))}),
    })),
  } satisfies WorkflowScheme;
}

export async function projectWorkflowPlan(
  client: IssueConnection, current: ProjectWorkflow, next: WorkflowScheme, sameScheme: boolean,
  {moves, typeMoves}: ReplacementMap,
) {
  const {projectId} = current;
  const types = await workflowTypeBindings(client, projectId);
  const bindings = statusBindings(current, next, sameScheme);
  const sourceIds = new Map(Object.entries(current.sharedStatusIds).map(([id, localStatusId]) => [localStatusId, id]));
  const nextById = new Map(next.statuses.map(status => [status.id, status]));
  const result = {
    scheme: projectWorkflowDefinition(next, types, Object.fromEntries(bindings)),
    bindings: Object.fromEntries(bindings),
    requirements: [] as SharedWorkflowImpact['requirements'],
    placements: [] as StatusPlacement[],
  };
  const nextByLocal = new Map(result.scheme.statuses.map(status => [status.id, status]));
  const candidates = types.flatMap(type => {
    const enabled = selectWorkflow(result.scheme, type.id);
    return current.live.statuses.flatMap(status => {
      const keep = enabled.statusIds.includes(status.id);
      if (keep && (status.category === 'done') === (nextByLocal.get(status.id)?.category === 'done')) return [];
      return [{type, status, keep}];
    });
  });
  if (!candidates.length) return result;
  const {rows} = await client.query<{typeId: string; statusId: string}>(
    `SELECT c."typeId",c."statusId"
     FROM jsonb_to_recordset($2::jsonb) c("typeId" uuid,"statusId" uuid)
     WHERE EXISTS (SELECT 1 FROM issues i WHERE i.project_id=$1 AND i.type_id=c."typeId" AND i.status_id=c."statusId")`,
    [projectId, JSON.stringify(candidates.map(({type, status}) => ({typeId: type.id, statusId: status.id})))],
  );
  const occupied = new Set(rows.map(row => row.typeId + '/' + row.statusId));
  for (const {type, status, keep} of candidates) {
    if (!occupied.has(type.id + '/' + status.id)) continue;
    const flow = selectWorkflow(next, type.available ? type.catalogueId : '');
    const typeId = sameScheme ? type.catalogueId : type.id;
    const statusId = (sameScheme ? sourceIds.get(status.id) : null) ?? status.id;
    const to = keep ? status.id : bindings.get(typeMoves[typeId]?.[statusId] ?? moves[statusId] ?? '');
    if (!to) {
      result.requirements.push({
        projectId, typeId, typeName: type.name, statusId, statusName: status.name,
        options: flow.statusIds.map(id => ({id, name: nextById.get(id)!.name})),
      });
      continue;
    }
    if (!selectWorkflow(result.scheme, type.id).statusIds.includes(to))
      throw new ApiError(409, 'WORKFLOW_INVALID_MOVE', 'Replacement is unavailable for this issue type');
    const done = nextByLocal.get(to)!.category === 'done';
    result.placements.push({typeId: type.id, fromId: status.id, toId: to, done, leavesDone: status.category === 'done' && !done});
  }
  return result;
}
