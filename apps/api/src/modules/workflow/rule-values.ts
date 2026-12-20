import {canonicalJson, workflowCoreFields, workflowReadOnlyRuleFields, workflowRuleExtensionFields, type Actor, type Issue, type IssuePatch} from '@taskcup/shared';
import type {AccessService} from '../../core';
import {readRegisteredIssueFields, type IssueConnection} from '../issues';

type Current = Omit<Issue, 'actions' | 'descriptionDocument'>;
const core = new Set<string>([...workflowCoreFields, ...workflowReadOnlyRuleFields]);
const extensions = new Set<string>(workflowRuleExtensionFields);
const multiFields = new Set(['components', 'fixVersions', 'affectedVersions']);
export const isCustomRuleField = (field: string) => !core.has(field) && !extensions.has(field);
export const isWorkflowExtensionField = (field: string) => extensions.has(field);
export const workflowExtensionInput = (field: string, value: unknown) =>
  value === null && multiFields.has(field) ? [] : value;

export async function readWorkflowRuleValues(
  client: IssueConnection, issue: Current, fields: readonly string[], actor: Actor, access: AccessService,
) {
  const values = new Map<string, unknown>();
  if (!fields.length) return values;
  const properties = {...issue, resolutionId: issue.resolution?.id ?? null} as Record<string, unknown>;
  const custom = [...new Set(fields.filter(isCustomRuleField))];
  for (const field of fields) if (core.has(field)) values.set(field, properties[field] ?? null);
  const registered = [...new Set(fields.filter(isWorkflowExtensionField))];
  if (registered.length) {
    const stored = await readRegisteredIssueFields(issue, registered, actor, client, access);
    for (const [field, value] of stored) {
      const normalized = field === 'components' && Array.isArray(value)
        ? value.map((component: {id: string}) => component.id) : workflowExtensionInput(field, value);
      values.set(field, normalized);
    }
  }
  if (custom.length) {
    const projects = access.accessibleProjects(actor, 'project.view', 'read');
    const params = [issue.id, custom, issue.projectId, issue.typeId].map((_, index) => '$' + (projects.values.length + index + 1));
    const [issueId, ids, projectId, typeId] = params;
    // A rule holds for the value of a field the source of the project hides. A value nobody vouches for is left out.
    const {rows} = await client.query<{id: string; value: unknown}>(
      `SELECT d.id,v.value FROM customfield_definitions d
       LEFT JOIN customfield_values v ON v.field_id=d.id AND v.issue_id=${issueId}
       WHERE d.id=ANY(${ids}::uuid[]) AND customfield_configured(d,${projectId},${typeId})
         AND customfield_value_known(d.id,${issueId},${projectId})
         AND (d.kind<>'project' OR v.issue_id IS NULL OR v.text_value IN (SELECT allowed.id::text FROM (${projects.sql}) allowed))`,
      [...projects.values, issue.id, custom, issue.projectId, issue.typeId],
    );
    for (const {id, value} of rows) values.set(id, value);
  }
  return values;
}

export function proposedWorkflowValue(values: ReadonlyMap<string, unknown>, patch: IssuePatch | undefined, field: string) {
  const update = isCustomRuleField(field) ? patch?.extensions?.customFields
    : isWorkflowExtensionField(field) ? patch?.extensions : patch;
  return update && Object.hasOwn(update, field) ? (update as Record<string, unknown>)[field] ?? null : values.get(field) ?? null;
}

export const proposesField = (patch: IssuePatch | undefined, field: string) => Object.hasOwn(patch?.extensions?.customFields ?? {}, field);

export const sameWorkflowValue = (first: unknown, second: unknown) => canonicalJson(first ?? null) === canonicalJson(second ?? null);
