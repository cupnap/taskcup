import {isCustomTextField, type customFieldDefinitionSchema, type CustomFieldDefinition, type PluginFieldType, type PluginFieldTypeRef} from '@taskcup/shared';
import type {z} from 'zod';
import {ApiError, type Transaction} from '../../core';
import type {IssueConnection} from '../issues';
import {requirePluginFieldType} from './plugin-types';
import {queueComputedFieldBackfill} from './transfer';
import {invalid} from './validation';

type Input = z.infer<typeof customFieldDefinitionSchema>;
const sameSet = (left: string[], right: string[]) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
const changed = (fieldId: string, projectId: string | null, actorId: string, operation: 'created' | 'updated') =>
  ({type: 'customfields.definition.changed' as const, payload: {fieldId, projectId: projectId ?? undefined, actorId, operation}});

// An app field keeps its app type, and a change must start from the revision its editor saw.
export function requirePluginFieldPatch(old: CustomFieldDefinition, expectedRevision: number | undefined, requested?: PluginFieldTypeRef) {
  const {pluginType, pluginRevision} = old;
  if (pluginType && expectedRevision!==pluginRevision)
    throw new ApiError(409,'PLUGIN_FIELD_CHANGED','The app field definition has changed');
  if (requested && (!pluginType || requested.pluginKey!==pluginType.pluginKey || requested.key!==pluginType.key))
    invalid('The app field type cannot be changed');
}

// The app type of the saved field must stay available to every project the field serves.
export async function savedPluginFieldType(client: IssueConnection, old: CustomFieldDefinition | undefined, input: Input, projectId: string | null) {
  const projects = projectId ? [projectId] : input.projectIds;
  let pluginType = old?.pluginType ?? null;
  if (pluginType && !projectId && !sameSet(input.projectIds, old!.projectIds))
    await requirePluginFieldType(client,pluginType,projects);
  if (!old && input.pluginType) pluginType = await requirePluginFieldType(client,input.pluginType,projects);
  if (pluginType && pluginType.kind!==input.kind) invalid('The storage type must match the app field type');
  return pluginType;
}

// A calculated app field has no manual default; a code or badge display, or an app editor, keeps text plain.
export function definitionRenderer(pluginType: PluginFieldType | null, input: Input) {
  if (pluginType?.valueExpression && input.defaultValue!=null)
    invalid('A calculated app field cannot have a manual default');
  const usesTextDisplay = pluginType?.display === 'code' || pluginType?.display === 'badge' || !!pluginType?.edit && isCustomTextField(input.kind);
  if (usesTextDisplay && input.renderer === 'rich') invalid('This app field uses a plain text display');
  return isCustomTextField(input.kind) ? input.renderer ?? (usesTextDisplay ? 'plain' : 'rich') : null;
}

// A queued renderer conversion announces the change itself when it finishes.
export async function announcePluginFieldUpdate(tx: Transaction, actorId: string, projectId: string | null,
  pluginType: PluginFieldType | null, old: CustomFieldDefinition, updated: CustomFieldDefinition, input: Input) {
  if (!pluginType) return;
  tx.publish(changed(old.id, projectId, actorId, 'updated'));
  if (pluginType.valueExpression && (!sameSet(input.projectIds, old.projectIds) || !sameSet(input.typeIds, old.typeIds)))
    await queueComputedFieldBackfill(tx,actorId,projectId,updated);
}

export async function announcePluginFieldCreated(tx: Transaction, actorId: string, projectId: string | null,
  pluginType: PluginFieldType | null, created: CustomFieldDefinition) {
  if (pluginType) tx.publish(changed(created.id, projectId, actorId, 'created'));
  await queueComputedFieldBackfill(tx,actorId,projectId,created);
}
