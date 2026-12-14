import type { Actor } from '@taskcup/shared';
import type { AccessService } from '../../core';
import type { IssueConnection } from '../issues';
import { readableFilterSharing } from '../query';

type EventBoard = {boardId: string; projectId: string; boardFilterId?: string | null};

export function eventBoardFilter(
  access: AccessService, actor: Actor, boardId: string, deletedFilter: string, deleted: string,
  bindScope: (scope: {sql: string; values: readonly unknown[]}) => string,
) {
  const share = readableFilterSharing(access, actor, 'f');
  const readable = bindScope({
    sql: `SELECT f.id FROM query_saved_filters f WHERE ${share.predicate}`,
    values: share.values,
  });
  return `CASE WHEN ${deleted} THEN (
    ${deletedFilter} IS NULL OR ${deletedFilter} IN (${readable})
  ) ELSE EXISTS (
    SELECT FROM boards b WHERE b.id=${boardId} AND (b.filter_id IS NULL OR b.filter_id IN (${readable}))
  ) END`;
}

export async function canReadBoardEvent(
  access: AccessService, actor: Actor, target: EventBoard, client: IssueConnection, deleted = false,
) {
  if (!await access.can(actor, 'board.view', {projectId: target.projectId}, client, 'read')) return false;
  const values: unknown[] = [target.boardId, target.boardFilterId ?? null, deleted];
  const visible = eventBoardFilter(access, actor, '$1::uuid', '$2::uuid', '$3::boolean', ({sql, values: params}) => {
    const offset = values.length;
    values.push(...params);
    return sql.replace(/\$(\d+)/g, (_, position: string) => '$' + (offset + Number(position)));
  });
  const {rowCount} = await client.query('SELECT 1 WHERE ' + visible, values);
  return !!rowCount;
}
