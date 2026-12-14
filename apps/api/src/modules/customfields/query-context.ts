import {customFieldChoices, type CustomFieldDefinition, type CustomFieldKind} from '@taskcup/shared';
import type {QueryField, QueryFieldPredicate} from '../query';
import {customFieldStorage} from './registry';

type Context = Pick<CustomFieldDefinition, 'projectIds' | 'typeIds' | 'options'> & {typeProjects: string[]};
type ScopedOption = CustomFieldDefinition['options'][number] & Omit<Context, 'options'>;
export type Definition = CustomFieldDefinition & {
  contexts: Context[];
  typeProjects: string[];
  formerOptions: ScopedOption[];
  ownerProjectKey: string | null;
};
export const isSelection = (kind: CustomFieldKind) => customFieldChoices.some((choice) => choice === kind);
export const isList = (kind: CustomFieldKind) => customFieldStorage[kind].comparison === 'array';
export const isPerson = (kind: CustomFieldKind) => kind === 'user' || kind === 'users';
export function fieldKind(kind: CustomFieldKind): QueryField['kind'] {
  if (kind === 'number') return 'number';
  if (kind === 'date' || kind === 'datetime') return 'date';
  if (isPerson(kind)) return 'user';
  if (isList(kind)) return 'labels';
  return 'string';
}

// All these IDs come from PostgreSQL uuid columns or uuid[] contexts.
export const sqlId = (id: string) => "'" + id + "'::uuid";
export function inContext(field: Definition) {
  // Resolve the scheme once per issue type, independent of the number of matching issues.
  return `(i.type_id IN (
    WITH field_types AS MATERIALIZED (
      SELECT t.id FROM customfield_definitions d JOIN issue_types t
        ON (d.owner_project_id IS NULL OR t.project_id=d.owner_project_id)
      WHERE d.id=${sqlId(field.id)} AND customfield_visible(d,t.project_id,t.id)
    ) SELECT id FROM field_types
  )) IS TRUE`;
}
function accessible(field: Context, projects: ReadonlySet<string>, types?: ReadonlyMap<string, ReadonlySet<string>>) {
  return projects.size > 0 &&
    (!field.projectIds.length || field.projectIds.some((id) => projects.has(id))) &&
    (!field.typeIds.length || (types
      ? [...types].some(([project, available]) =>
        (!field.projectIds.length || field.projectIds.includes(project)) && field.typeIds.some((id) => available.has(id)))
      : field.typeProjects.some((id) => projects.has(id))));
}
export function scopeDefinition(field: Definition, projects: ReadonlySet<string>, types?: ReadonlyMap<string, ReadonlySet<string>>) {
  if (field.ownerProjectId && !projects.has(field.ownerProjectId)) return [];
  const contexts = field.contexts.filter((context) => accessible(context, projects, types));
  const baseline = accessible(field, projects, types);
  if (!baseline && !contexts.length) return [];
  return [{
    ...field, contexts,
    options: [...(baseline ? field.options : []), ...contexts.flatMap((context) => context.options)],
    formerOptions: field.formerOptions.filter((option) => accessible({...option, options: []}, projects, types)),
  }];
}

export const storage = (field: Definition) => customFieldStorage[field.kind].column;
export const fieldRows = (field: Definition) => 'customfield_values v WHERE v.field_id=' + sqlId(field.id);
export const restrictValues = (filter?: string, issueIds?: string) =>
  [filter && '(' + filter + ')', issueIds && 'v.issue_id=ANY(' + issueIds + ')'].filter(Boolean).join(' AND ');
export const matchingValues = (field: Definition, condition: string, issueIds?: string) =>
  'SELECT v.issue_id FROM ' + fieldRows(field) + ' AND ' + restrictValues(condition, issueIds);
export function current(field: Definition, where?: string, issueIds?: string, byIssue = false) {
  const condition = where ?? ('v.' + storage(field) + ' IS NOT NULL');
  const match = byIssue && !issueIds
    ? 'EXISTS (SELECT FROM (SELECT v.* FROM ' + fieldRows(field) +
      ' AND v.issue_id=i.id LIMIT 1) v WHERE ' + condition + ')'
    : '(i.id IN (' + matchingValues(field, condition, issueIds) + ')) IS TRUE';
  return '(' + inContext(field) + ' AND ' + match + ')';
}

export type ProjectsScope = QueryFieldPredicate['allowedProjects'];
export const projectIds = (allowed: ProjectsScope) => 'SELECT p.id FROM (' + allowed('project.view') + ') p';
