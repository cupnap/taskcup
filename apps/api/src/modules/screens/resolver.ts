import {
  documentReferences, documentToText, idSchema, screenCoreFields, type RichDocument, type Screen, type ScreenField, type ScreenLayout, type ScreenOption,
} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError} from '../../core';

type Connection = Pick<PoolClient, 'query'>;
type Operation = 'create' | 'edit' | 'view';
type Screens = Record<Operation, Screen | null>;

export const issueScreenColumns = {
  create: 'to_jsonb(sc_create) AS "create"',
  edit: 'to_jsonb(sc_edit) AS edit',
  view: 'to_jsonb(sc_view) AS view',
};

export function issueScreenJoins(project: string, type: string) {
  return `LEFT JOIN project_screen_schemes sc_project ON sc_project.project_id=${project}
    LEFT JOIN issue_type_screen_schemes sc_types ON sc_types.id=sc_project.scheme_id
    LEFT JOIN issue_types sc_type ON sc_type.project_id=sc_project.project_id AND sc_type.id=${type}
    LEFT JOIN issue_type_screen_mappings sc_map ON sc_map.type_scheme_id=sc_types.id AND sc_map.type_id=sc_type.catalogue_id
    LEFT JOIN issue_screen_schemes sc_ops ON sc_ops.id=coalesce(sc_map.screen_scheme_id,sc_types.default_scheme_id)
    LEFT JOIN issue_screens sc_create ON sc_create.id=coalesce(sc_ops.create_screen_id,sc_ops.default_screen_id)
    LEFT JOIN issue_screens sc_edit ON sc_edit.id=coalesce(sc_ops.edit_screen_id,sc_ops.default_screen_id)
    LEFT JOIN issue_screens sc_view ON sc_view.id=coalesce(sc_ops.view_screen_id,sc_ops.default_screen_id)`;
}

export async function screenIssueType(client: Connection, projectId: string, typeId?: string) {
  const {rows: [type]} = await client.query<{id: string; catalogueId: string; subtask: boolean}>(
    `SELECT id,catalogue_id AS "catalogueId",subtask FROM issue_types WHERE project_id=$1 AND available
      AND (CASE WHEN $2::uuid IS NULL THEN is_default ELSE id=$2 OR catalogue_id=$2 END)`,
    [projectId, typeId ?? null],
  );
  if (!type) throw new ApiError(404, 'NOT_FOUND', 'Issue type not found');
  return type;
}

export async function resolveIssueScreens(client: Connection, projectId: string, typeId: string): Promise<Screens> {
  const {rows: [screens]} = await client.query<Screens>(
    `SELECT ${Object.values(issueScreenColumns).join(',')}
     FROM (VALUES ($1::uuid,$2::uuid)) selected(project_id,type_id)
     ${issueScreenJoins('selected.project_id', 'selected.type_id')}`, [projectId, typeId],
  );
  return screens!;
}

export async function resolveScreenLayout(client: Connection, projectId: string, typeId: string): Promise<ScreenLayout> {
  const {rows: [layout]} = await client.query<ScreenLayout>(
    'SELECT version,fields FROM issue_screen_layouts WHERE project_id=$1 AND type_id=$2', [projectId, typeId],
  );
  return layout ?? {version: 0, fields: []};
}

export async function projectScreenFieldOptions(
  client: Connection, projectId: string, typeId: string, ids?: readonly string[],
): Promise<ScreenOption[]> {
  const {rows} = await client.query<ScreenOption>(
    `SELECT d.id,d.name FROM customfield_definitions d WHERE customfield_visible(d,$1,$2)
       AND ($3::uuid[] IS NULL OR d.id=ANY($3::uuid[])) ORDER BY d.name,d.id`, [projectId, typeId, ids ?? null],
  );
  return [...screenCoreFields.map(id => ({id, name: id})), ...rows];
}

export async function screenVisibleFields(
  client: Connection, projectId: string, typeId: string, screens: readonly (Screen | null)[], other: readonly ScreenField[] = [],
) {
  const candidates = new Set([...screens.flatMap(screen => screen?.tabs.flatMap(tab => tab.fields) ?? []), ...other]);
  const ids = [...candidates].filter(field => idSchema.safeParse(field).success);
  return new Set<ScreenField>(ids.length
    ? (await projectScreenFieldOptions(client, projectId, typeId, ids)).map(({id}) => id)
    : screenCoreFields);
}

export function visibleIssueScreen(screen: Screen | null, visible: ReadonlySet<ScreenField>) {
  if (!screen) return null;
  return {
    ...screen,
    tabs: screen.tabs.map(tab => ({...tab, fields: tab.fields.filter(field => visible.has(field))})),
    required: screen.required.filter(field => visible.has(field)),
  };
}

export function hasScreenValue(value: unknown) {
  if (value == null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === 'object' && 'type' in value && value.type === 'doc' &&
      'content' in value && Array.isArray(value.content)) {
    const document = value as RichDocument;
    const {mentionIds, mediaIds, tasks} = documentReferences(document);
    return Boolean(mentionIds.length || mediaIds.length || tasks.length || documentToText(document).trim());
  }
  return true;
}
