import {idSchema, type NewIssue, type IssuePatch, type IssueType, type Screen} from '@taskcup/shared';
import {ApiError} from '../../core';
import {hasScreenValue, screenVisibleFields} from '../screens';
import {submittedIssueExtensionFields} from './extensions';
import type {IssueConnection} from './reader';

const directFields = new Set([
  'title', 'description', 'typeId', 'statusId', 'priorityId', 'assigneeId', 'parentId',
  'labels', 'dueDate', 'securityLevelId', 'resolutionId',
]);

export function submittedScreenFields(
  operation: 'create' | 'update', fields: Omit<NewIssue, 'extensions'> | IssuePatch, extensions: Record<string, unknown>,
) {
  return [
    ...Object.entries(fields).flatMap(([field, value]) => value !== undefined && directFields.has(field) ? [field] : []),
    ...submittedIssueExtensionFields(extensions, operation),
  ];
}

type WriteScreen = Pick<Screen, 'tabs'> | {fields: readonly string[]};

export function fieldsOnScreen(screen: Pick<Screen, 'tabs'>) {
  return screen.tabs.flatMap(tab => tab.fields);
}

export function requireFieldsOnScreen(
  fields: readonly string[], screen: WriteScreen | null | undefined, implicit: readonly string[] = [],
) {
  if (!screen) return;
  const listed = new Set('tabs' in screen ? fieldsOnScreen(screen) : screen.fields);
  for (const field of implicit) listed.add(field);
  const field = fields.find(key => !listed.has(key));
  if (field !== undefined)
    throw new ApiError(400, 'SCREEN_FIELD_UNAVAILABLE', 'Field is unavailable on this screen', {field});
}

const storedFields: Record<string, string> = {
  title: 'i.title', description: 'coalesce(i.description_doc, to_jsonb(i.description))', typeId: 'i.type_id', statusId: 'i.status_id',
  priorityId: 'i.priority_id', assigneeId: 'i.assignee_id', authorId: 'i.author_id', parentId: 'i.parent_id',
  labels: 'i.labels', dueDate: 'i.due_date', securityLevelId: 'effective_issue_security_level(i.security_level_id)',
  resolutionId: 'i.resolution_id', createdAt: 'i.created_at', updatedAt: 'i.updated_at', resolvedAt: 'i.resolved_at',
  storyPoints: 'i.story_points', startDate: 'i.start_date', environment: 'i.environment', creator: 'coalesce(i.creator_id,i.author_id)',
  targetDates: 'CASE WHEN i.target_start IS NOT NULL AND i.target_end IS NOT NULL THEN true END',
  epicName: 'i.epic_name', epicColor: 'i.epic_color', epicStatus: 'i.epic_status',
  components: 'nullif(EXISTS (SELECT FROM issue_components WHERE issue_id=i.id),false)',
  category: 'nullif(EXISTS (SELECT FROM issue_categories WHERE issue_id=i.id),false)',
  goals: 'nullif(EXISTS (SELECT FROM goal_issue_links WHERE issue_id=i.id),false)',
  fixVersions: "nullif(EXISTS (SELECT FROM release_issue_versions WHERE issue_id=i.id AND field='fixVersions'),false)",
  affectedVersions: "nullif(EXISTS (SELECT FROM release_issue_versions WHERE issue_id=i.id AND field='affectedVersions'),false)",
};

export async function requireScreenValues(
  client: IssueConnection, issueId: string, projectId: string, type: Pick<IssueType, 'id' | 'epic'>, screen: Screen,
) {
  if (!screen.required.length) return;
  const applicable = type.epic ? screen.required.filter(field => field !== 'parentId')
    : screen.required.filter(field => !['epicName', 'epicColor', 'epicStatus'].includes(field));
  const available = await screenVisibleFields(client, projectId, type.id, [], applicable);
  const required = applicable.filter(field => available.has(field));
  const custom = required.filter(field => idSchema.safeParse(field).success);
  const builtIn = required.filter(field => Object.hasOwn(storedFields, field));
  const values = new Map<string, unknown>();
  if (builtIn.length) {
    const {rows: [row]} = await client.query<Record<string, unknown>>(
      'SELECT ' + builtIn.map(field => storedFields[field] + ' AS "' + field + '"').join(',') + ' FROM issues i WHERE i.id=$1', [issueId],
    );
    for (const [field, value] of Object.entries(row ?? {})) values.set(field, value);
  }
  if (custom.length) {
    const {rows} = await client.query<{field_id: string; value: unknown}>(
      'SELECT field_id,value FROM customfield_values WHERE issue_id=$1 AND field_id=ANY($2::uuid[])', [issueId, custom],
    );
    for (const row of rows) values.set(row.field_id, row.value);
  }
  const missing = required.find(field => !hasScreenValue(values.get(field)));
  if (missing)
    throw new ApiError(422, 'SCREEN_FIELD_REQUIRED', 'Complete the required screen field', {field: missing});
}
