import {documentToText, type RichDocument, type Actor, type CustomFieldDefinition, type CustomFieldKind} from '@taskcup/shared';
import {AccessService} from '../../core';
import type {IssueConnection} from '../issues';

export const definitionColumns = `id,name,kind,owner_project_id AS "ownerProjectId",
  project_ids AS "projectIds",type_ids AS "typeIds",required,options,default_value AS "defaultValue",
  description,help_text AS "helpText",plugin_type AS "pluginType",plugin_revision AS "pluginRevision",
  CASE WHEN kind IN ('text','textarea') THEN coalesce(renderer,'rich') END AS renderer`;
export const contextColumns = `id,name,project_ids AS "projectIds",type_ids AS "typeIds",options,default_value AS "defaultValue"`;

// Consumers join customfield_values on field_id and issue_id after applying issue visibility.
export const customFieldStorage = {
  text: {column: 'text_value', comparison: 'text', prefixLength: 256},
  textarea: {column: 'text_value', comparison: 'text', prefixLength: 256},
  select: {column: 'text_value', comparison: 'text', prefixLength: 256},
  version: {column: 'text_value', comparison: 'text', prefixLength: 256},
  versions: {column: 'list_value', comparison: 'array'},
  url: {column: 'text_value', comparison: 'text', prefixLength: 256},
  readonly: {column: 'text_value', comparison: 'text', prefixLength: 256},
  radio: {column: 'text_value', comparison: 'text', prefixLength: 256},
  group: {column: 'text_value', comparison: 'text', prefixLength: 256},
  project: {column: 'text_value', comparison: 'text', prefixLength: 256},
  number: {column: 'number_value', comparison: 'number'},
  date: {column: 'date_value', comparison: 'date'},
  datetime: {column: 'time_value', comparison: 'timestamp'},
  user: {column: 'user_value', comparison: 'uuid'},
  users: {column: 'list_value', comparison: 'array'},
  labels: {column: 'list_value', comparison: 'array'},
  multiselect: {column: 'list_value', comparison: 'array'},
  checkboxes: {column: 'list_value', comparison: 'array'},
  cascade: {column: 'list_value', comparison: 'array'},
  groups: {column: 'list_value', comparison: 'array'},
  'hidden-switch': {column: 'text_value', comparison: 'text'},
} as const satisfies Record<CustomFieldKind, {column: string; comparison: string; prefixLength?: number}>;

export function fieldValueColumn(value: string | string[] | number | boolean | RichDocument, kind: CustomFieldKind) {
  if (typeof value === 'object' && !Array.isArray(value)) return documentToText(value);
  return kind === 'hidden-switch' ? String(value) : value;
}

export function effectiveFieldsSql(project: string, type: string, lock = false, includeInternal = false) {
  const internal = includeInternal ? ` OR (d.kind='hidden-switch' AND customfield_applies(d,${project},${type}))` : '';
  return `SELECT d.id,d.name,d.kind,d.owner_project_id AS "ownerProjectId",
    coalesce(c.project_ids,d.project_ids) AS "projectIds",coalesce(c.type_ids,d.type_ids) AS "typeIds",
    coalesce(r.required,d.required) AS required,coalesce(c.options,d.options) AS options,
    CASE WHEN c.id IS NULL THEN d.default_value ELSE c.default_value END AS "defaultValue",
    coalesce(r.description,d.description) AS description, d.help_text AS "helpText", d.plugin_type AS "pluginType",
    d.plugin_revision AS "pluginRevision",
    c.id AS "contextId",coalesce(r.renderer,CASE WHEN d.kind IN ('text','textarea') THEN coalesce(d.renderer,'rich') END) AS renderer
    FROM customfield_definitions d
    LEFT JOIN LATERAL (
      SELECT id,project_ids,type_ids,options,default_value FROM customfield_contexts c
      WHERE c.field_id=d.id AND customfield_context_matches(c.project_ids,c.type_ids,${project},${type})
      ORDER BY id LIMIT 1
    ) c ON ${type} IS NOT NULL OR NOT customfield_context_matches(d.project_ids,d.type_ids,${project},${type})
    LEFT JOIN customfield_configuration_rules r
      ON r.field_id=d.id AND r.configuration_id=customfield_configuration(${project},${type})
    WHERE (customfield_visible(d,${project},${type})${internal})${lock ? ' ORDER BY d.id FOR SHARE OF d' : ''}`;
}

export async function applicableFields(client: IssueConnection, projectId: string, typeId: string, lock = false, includeInternal = false) {
  return (
    await client.query<CustomFieldDefinition>(effectiveFieldsSql('$1::uuid', '$2::uuid', lock, includeInternal), [projectId, typeId])
  ).rows;
}

export async function customFieldRegistry(
  client: IssueConnection,
  access: AccessService,
  actor: Actor,
  projectId: string,
  typeId: string,
) {
  await access.requireProject(actor, 'issue.view', projectId, client);
  const fields = await applicableFields(client, projectId, typeId);
  return fields.map((field) => ({...field, storage: customFieldStorage[field.kind]}));
}
