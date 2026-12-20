import {type PluginProcessRef, type SharedWorkflowExport, type WorkflowPostFunction, type WorkflowScheme} from '@taskcup/shared';
import {ApiError} from '../../core';
import type {IssueConnection} from '../issues';
import {mapWorkflowFields, workflowCustomFields} from './scheme-mapping';

type Reference = {id: string; name: string};
type Field = Reference & {kind: string};
type References = NonNullable<SharedWorkflowExport['references']>;

async function describeReferences(client: IssueConnection, scheme: WorkflowScheme): Promise<References> {
  const types = [...new Set(scheme.workflows.flatMap(workflow => workflow.typeIds))];
  const edges = scheme.workflows.flatMap(workflow => workflow.transitions);
  const fields = [...workflowCustomFields(scheme)];
  const resolutions = [...new Set(edges.flatMap(edge => [
    ...(edge.resolution ? [edge.resolution] : []),
    ...(edge.postFunctions ?? []).flatMap(rule =>
      rule.kind === 'set-field' && rule.field === 'resolutionId' && typeof rule.value === 'string' ? [rule.value] : []),
  ]))];
  const screens = [...new Set(edges.flatMap(edge => edge.screenId ?? []))];
  return {
    ...(screens.length && {screens: (await client.query<Reference>(
      'SELECT id,name FROM issue_screens WHERE id=ANY($1::uuid[]) ORDER BY id', [screens],
    )).rows}),
    types: (await client.query<Reference>(
      'SELECT id,name FROM issue_type_catalogue WHERE id=ANY($1::uuid[]) ORDER BY id', [types],
    )).rows,
    fields: (await client.query<Field>(
      'SELECT id,name,kind FROM customfield_definitions WHERE id=ANY($1::uuid[]) ORDER BY id', [fields],
    )).rows,
    resolutions: (await client.query<Reference>(
      'SELECT id,name FROM issue_resolutions WHERE id::text=ANY($1::text[]) ORDER BY id', [resolutions],
    )).rows,
  };
}

export async function exportWorkflow(
  client: IssueConnection, name: string, description: string, scheme: WorkflowScheme,
): Promise<SharedWorkflowExport> {
  const withoutInstallation = (rules:PluginProcessRef[]) => rules.map(({installationId:_installation,...rule})=>rule);
  const workflows=scheme.workflows.map(flow=>({...flow,transitions:flow.transitions.map(edge=>({
    ...edge,
    ...(edge.pluginConditions && {pluginConditions:withoutInstallation(edge.pluginConditions)}),
    ...(edge.pluginValidators && {pluginValidators:withoutInstallation(edge.pluginValidators)}),
    ...(edge.pluginPostFunctions && {pluginPostFunctions:withoutInstallation(edge.pluginPostFunctions)}),
  }))}));
  return {format: 'taskcup-workflow', version: 1, name, description, scheme:{...scheme,workflows},
    references: await describeReferences(client, scheme)};
}

function remap<Ref extends Reference>(saved: Ref[], current: Ref[], comparable: (candidate: Ref) => string) {
  const identities = new Map(current.map(entry => [entry.id, comparable(entry)]));
  const byName = new Map<string, string[]>();
  for (const candidate of current) {
    const key = comparable(candidate);
    const matches = byName.get(key) ?? [];
    matches.push(candidate.id);
    byName.set(key, matches);
  }
  const mapped = new Map<string, string>();
  for (const entry of saved) {
    const key = comparable(entry);
    const matches = byName.get(key);
    const previous = mapped.get(entry.id);
    const replacement = identities.get(entry.id) === key ? entry.id : matches?.length === 1 ? matches[0] : undefined;
    if (!replacement || (previous && previous !== replacement))
      throw new ApiError(400, 'WORKFLOW_IMPORT_REFERENCE', 'A workflow reference is missing or ambiguous', {name: entry.name});
    mapped.set(entry.id, replacement);
  }
  return mapped;
}

export async function importWorkflow(client: IssueConnection, input: SharedWorkflowExport): Promise<WorkflowScheme> {
  const {references, scheme} = input;
  if (!references) return scheme;
  const types = remap(references.types, (await client.query<Reference>(
    'SELECT id,name FROM issue_type_catalogue WHERE retired_at IS NULL AND team_project_id IS NULL',
  )).rows, entry => entry.name);
  const fields = remap(references.fields, (await client.query<Field>(
    'SELECT id,name,kind FROM customfield_definitions WHERE owner_project_id IS NULL',
  )).rows, entry => entry.name + '/' + entry.kind);
  const resolutions = remap(references.resolutions, (await client.query<Reference>(
    'SELECT id,name FROM issue_resolutions WHERE retired_at IS NULL',
  )).rows, entry => entry.name);
  const screens = references.screens?.length ? remap(references.screens, (await client.query<Reference>(
    'SELECT id,name FROM issue_screens',
  )).rows, entry => entry.name) : undefined;
  const resolved = (rule: WorkflowPostFunction): WorkflowPostFunction =>
    rule.kind === 'set-field' && rule.field === 'resolutionId' && typeof rule.value === 'string'
      ? {...rule, value: resolutions.get(rule.value) ?? rule.value} : rule;
  return mapWorkflowFields({
    ...scheme,
    workflows: scheme.workflows.map(flow => ({
      ...flow,
      typeIds: flow.typeIds.map(typeId => types.get(typeId) ?? typeId),
      transitions: flow.transitions.map(edge => ({
        ...edge,
        ...(edge.screenId && {screenId: screens?.get(edge.screenId) ?? edge.screenId}),
        ...(edge.resolution && {resolution: resolutions.get(edge.resolution) ?? edge.resolution}),
        ...(edge.postFunctions && {postFunctions: edge.postFunctions.map(resolved)}),
      })),
    })),
  }, id => fields.get(id) ?? id);
}
