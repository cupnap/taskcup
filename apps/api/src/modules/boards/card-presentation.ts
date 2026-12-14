import {idSchema, type Action, type Actor, type BoardCardField, type BoardCover, type BoardIssue, type QueryColumn} from '@taskcup/shared';
import {ApiError, type AccessService} from '../../core';
import {attachmentContentVisible, registerIssueExtension, visibleIssues, type IssueConnection} from '../issues';
import type {QueryService} from '../query';
import type {BoardRecord} from './config';

const columnAliases = new Map<string, QueryColumn>([
  ['reporter', 'author'], ['components', 'component'], ['fixVersions', 'fixVersion'],
]);
const fieldActions = new Map<string, Action>([
  ['components', 'components.view'], ['fixVersions', 'project.view'],
]);
const worklogFields = new Set(['originalEstimate', 'remainingEstimate']);

export function registerBoardCoverHistory() {
  registerIssueExtension({
    key: 'boardCover',
    history: {
      labelKey: 'boards.presentation.cover',
      visibleTo: (_actor, _bindActorId, project) => attachmentContentVisible(project),
    },
  });
}

export async function readBoardCovers(access: AccessService, actor: Actor, client: IssueConnection, ids: readonly string[]) {
  const scope = visibleIssues(access, actor);
  const {rows} = await client.query<BoardCover & {issueId: string}>(
    `SELECT i.id AS "issueId",a.id AS "attachmentId",a.name
     FROM (${scope.sql}) i JOIN board_issue_covers c ON c.issue_id=i.id
     JOIN issue_attachments a ON a.issue_id=i.id AND a.id=c.attachment_id
     WHERE i.id=ANY($${scope.values.length + 1}::uuid[]) AND ${attachmentContentVisible('i.project_id')}`,
    [...scope.values, ids],
  );
  return new Map(rows.map(({issueId, ...cover}) => [issueId, cover]));
}

export async function validateBoardPresentationFields(
  client: IssueConnection, access: AccessService, actor: Actor, projectId: string | null,
  newFieldIds: readonly string[],
) {
  const fields = new Set(newFieldIds.filter(id => idSchema.safeParse(id).success).map(id => id.toLowerCase()));
  if (!fields.size) return;
  const scope = access.accessibleProjects(actor, 'issue.view', 'read');
  const values: unknown[] = [...scope.values, [...fields]];
  const fieldParam = '$' + values.length;
  const localProject = projectId ? 'AND t.project_id=$' + values.push(projectId) : '';
  const {rowCount} = await client.query(
    `SELECT d.id FROM customfield_definitions d
      WHERE d.id=ANY(${fieldParam}::uuid[])
       AND EXISTS (
        SELECT FROM issue_types t WHERE t.available AND t.project_id IN (SELECT id FROM (${scope.sql}) readable)
          ${localProject} AND (d.owner_project_id IS NULL OR d.owner_project_id=t.project_id)
          AND customfield_visible(d,t.project_id,t.id)
      )`, values,
  );
  if (rowCount !== fields.size) throw new ApiError(404, 'NOT_FOUND', 'Board field not found');
}

async function customFieldNames(client: IssueConnection, ids: readonly string[], fieldIds: string[]) {
  if (!fieldIds.length) return new Map<string, string>();
  const {rows} = await client.query<{issueId: string; fieldId: string; name: string}>(
    `WITH selected AS MATERIALIZED (
       SELECT id,project_id,type_id FROM issues WHERE id=ANY($1::uuid[])
     ), visible_fields AS MATERIALIZED (
       SELECT scopes.project_id,scopes.type_id,d.id,d.name
       FROM (SELECT DISTINCT project_id,type_id FROM selected) scopes CROSS JOIN customfield_definitions d
       WHERE d.id=ANY($2::uuid[]) AND customfield_visible(d,scopes.project_id,scopes.type_id)
     )
     SELECT s.id AS "issueId",d.id AS "fieldId",d.name
     FROM selected s JOIN visible_fields d USING (project_id,type_id)`,
    [ids, fieldIds],
  );
  return new Map(rows.map(({issueId, fieldId, name}) => [issueId + '/' + fieldId, name]));
}

async function permittedFields(access: AccessService, actor: Actor, client: IssueConnection, ids: readonly string[], fields: readonly string[]) {
  const grants = fields.flatMap(field => {
    const action = fieldActions.get(field);
    return action ? [[field, action] as const] : [];
  });
  if (!grants.length) return new Set<string>();
  const values: unknown[] = [ids];
  const branches = grants.map(([field, action]) => {
    const projects = access.accessibleProjects(actor, action, 'read');
    const parameters = projects.values.map(value => '$' + values.push(value));
    const scope = projects.sql.replace(/\$(\d+)/g, (_, parameter: string) => parameters[Number(parameter) - 1]!);
    return `SELECT i.id::text || '/' || $${values.push(field)}::text AS key FROM issues i
      WHERE i.id=ANY($1::uuid[]) AND i.project_id IN (SELECT id FROM (${scope}) allowed)`;
  });
  const {rows} = await client.query<{key: string}>(branches.join(' UNION ALL '), values);
  return new Set(rows.map(({key}) => key));
}

export async function readBoardFields(
  access: AccessService, queries: QueryService, actor: Actor, client: IssueConnection, ids: readonly string[], fields: readonly string[],
) {
  if (!ids.length || !fields.length) return new Map<string, BoardCardField[]>();
  const requested = fields.map(id => {
    const custom = idSchema.safeParse(id).success;
    const fieldId = custom ? id.toLowerCase() : id;
    const column = (custom ? 'cf[' + fieldId + ']' : columnAliases.get(id) ?? id) as QueryColumn;
    return {id, fieldId, column, custom};
  });
  const {rows, columns, dates} = await queries.projectIssueFields(client, actor, ids, requested.map(({column}) => column));
  if (!rows.length) return new Map<string, BoardCardField[]>();
  const allowed = new Set(columns);
  const readableIds = rows.map(({id}) => id);
  const names = await customFieldNames(client, readableIds, requested.filter(item => item.custom && allowed.has(item.column)).map(({fieldId}) => fieldId));
  const scoped = await permittedFields(access, actor, client, readableIds, fields);
  return new Map(rows.map(row => [row.id, requested.flatMap(({id, fieldId, column, custom}) => {
    if (!allowed.has(column) || fieldActions.has(id) && !scoped.has(row.id + '/' + id)) return [];
    const name = names.get(row.id + '/' + fieldId);
    if (custom && name === undefined) return [];
    const raw = row[column];
    const value = raw instanceof Date ? raw.toISOString() : raw ?? null;
    const format = custom ? dates.get(column) : undefined;
    return [{id, ...(name !== undefined && {name}), value, ...(format && {format})}];
  })]));
}

export async function presentBoardCards(
  access: AccessService, queries: QueryService, actor: Actor, client: IssueConnection, board: BoardRecord,
  items: BoardIssue[], view: 'board' | 'backlog',
) {
  const fields = board.presentation?.cardLayout?.[view];
  const useCovers = board.kind === 'business' && view === 'board';
  if (!items.length || !fields?.length && !useCovers) return;
  const cards = items.flatMap(item => [item, ...(item.subtasks ?? [])]);
  const projected = fields?.length ? await readBoardFields(access, queries, actor, client, cards.map(({id}) => id),
    fields.filter(field => !worklogFields.has(field))) : undefined;
  const covers = useCovers ? await readBoardCovers(access, actor, client, cards.map(({id}) => id)) : undefined;
  for (const card of cards) {
    const cover = covers?.get(card.id);
    if (cover) card.cover = cover;
    if (fields?.length) {
      const visible = new Map(projected?.get(card.id)?.map(field => [field.id, field]));
      card.fields = fields.flatMap((id) => {
        if (id === 'originalEstimate' || id === 'remainingEstimate')
          return card.timeTracking ? [{id, value: card.timeTracking[id] ?? null}] : [];
        const field = visible.get(id);
        return field ? [field] : [];
      });
    }
  }
}
