import {idSchema, workflowCoreFields, type Issue, type IssueTransition, type Screen, type WorkflowEdge} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {IssueConnection} from '../issues';
import {screenVisibleFields} from '../screens';

function supportsTransition(field: string) {
  return (workflowCoreFields as readonly string[]).includes(field) || idSchema.safeParse(field).success;
}

export async function referencedWorkflowScreens(client: IssueConnection, edges: readonly WorkflowEdge[]) {
  const ids = [...new Set(edges.flatMap(edge => edge.screenId ?? []))];
  if (!ids.length) return new Map<string, Screen>();
  const {rows} = await client.query<Screen>(
    'SELECT id,name,description,tabs,required,version FROM issue_screens WHERE id=ANY($1::uuid[])', [ids],
  );
  return new Map(rows.map(screen => [screen.id, screen]));
}

export async function validateWorkflowScreens(client: IssueConnection, edges: readonly WorkflowEdge[]) {
  const screens = await referencedWorkflowScreens(client, edges);
  for (const edge of edges) {
    if (!edge.screenId) continue;
    const screen = screens.get(edge.screenId);
    if (!screen) throw new ApiError(400, 'INVALID_INPUT', 'Unknown transition screen');
    if (screen.required.some(field => !supportsTransition(field)))
      throw new ApiError(400, 'INVALID_INPUT', 'The screen requires fields unavailable during transitions');
    if (edge.resolution && screen.tabs.some(tab => tab.fields.includes('resolutionId')))
      throw new ApiError(400, 'INVALID_INPUT', 'Choose a resolution screen field or a resolution post-function');
  }
}

export async function reusableTransitionScreens(
  client: IssueConnection, issue: Pick<Issue, 'projectId' | 'typeId'>, edges: readonly WorkflowEdge[],
) {
  const definitions = await referencedWorkflowScreens(client, edges);
  if (!definitions.size) return new Map<string, NonNullable<IssueTransition['screen']>>();
  const visible = await screenVisibleFields(client, issue.projectId, issue.typeId, [...definitions.values()]);
  return new Map([...definitions].map(([id, definition]) => {
    const available = (field: Screen['tabs'][number]['fields'][number]) => visible.has(field) && supportsTransition(field);
    const tabs = definition.tabs.map(tab => ({...tab, fields: tab.fields.filter(available)}));
    return [id, {id, tabs, name: definition.name, fields: tabs.flatMap(tab => tab.fields),
      required: definition.required.filter(available)}];
  }));
}
