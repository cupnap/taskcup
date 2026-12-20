import type {Actor, WorkflowApprovalRound, WorkflowScheme} from '@taskcup/shared';
import {ApiError, type AccessService} from '../../core';
import {heldRuleFields, type ClosedField, type HeldFields} from '../customfields';
import type {IssueConnection} from '../issues';
import {approvalFieldIds} from './approval-sources';

export const noHeldFields: HeldFields = new Map();
export const issueHeldFields = async (client: IssueConnection, {id, projectId}: {id: string; projectId: string}) =>
  (await heldRuleFields(client, projectId, [id])).get(id)!;

// Only a scheme that asks people for fields has anything to leave out once a field is hidden.
export const asksForFields = (scheme: WorkflowScheme) =>
  scheme.workflows.some(flow => flow.transitions.some(edge => edge.requiredFields?.length || edge.screenFields?.length));

// A person cannot fill a field that is hidden, so nobody is asked for it. Every other rule stays and is held against the stored value.
export function withoutClosedInput(scheme: WorkflowScheme, closed: ReadonlyMap<string, ClosedField>): WorkflowScheme {
  if (!closed.size) return scheme;
  const open = (field: string) => !closed.has(field);
  return {...scheme, workflows: scheme.workflows.map(flow => ({...flow, transitions: flow.transitions.map(edge => ({...edge,
    ...(edge.requiredFields && {requiredFields: edge.requiredFields.filter(open)}),
    ...(edge.screenFields && {screenFields: edge.screenFields.filter(open)}),
  }))}))};
}

const administers = (access: AccessService, client: IssueConnection, actor: Actor, projectId: string) =>
  access.can(actor, 'customfields.manage', {projectId}, client, 'read');

// The refusal of a rule over a field that waits for an administrator. Only an administrator of the project reads which field it is.
export async function closedFieldsError(access: AccessService, client: IssueConnection, actor: Actor, projectId: string,
  status: 409 | 422, fields: readonly ClosedField[]) {
  if (!await administers(access, client, actor, projectId))
    return new ApiError(status, 'WORKFLOW_FIELD_CLOSED', 'The workflow depends on a field that the source closed. Contact a project administrator.');
  const names = [...new Set(fields.map(({name}) => name))];
  return new ApiError(status, 'WORKFLOW_FIELD_CLOSED',
    {template: 'The workflow depends on fields that the source closed: {value}', value: names.join(', ')}, {closedFields: names});
}

// An empty round names the fields that should choose its approvers to an administrator. Others learn only that there are some.
export async function nameClosedApprovalFields(access: AccessService, client: IssueConnection, actor: Actor, projectId: string,
  rounds: {round: WorkflowApprovalRound; workflowId: string; statusId: string}[]) {
  const empty = rounds.filter(({round}) => round.needsApprovers);
  const held = await heldRuleFields(client, projectId, empty.map(({round}) => round.issueId));
  if (![...held.values()].some(fields => fields.size)) return;
  const {rows: [scheme]} = await client.query<{live: WorkflowScheme}>('SELECT live FROM workflow_schemes WHERE project_id=$1', [projectId]);
  const named = await administers(access, client, actor, projectId);
  for (const {round, workflowId, statusId} of empty) {
    const step = scheme?.live.workflows.find(flow => flow.id === workflowId)?.approvals?.find(item => item.statusId === statusId);
    const names = step ? approvalFieldIds(step).flatMap(id => held.get(round.issueId)!.get(id)?.name ?? []) : [];
    if (names.length) round.closedFields = named ? [...new Set(names)] : [];
  }
}
