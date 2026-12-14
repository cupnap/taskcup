import type {Actor} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import type {LinkTypeRow} from '../issues';
import {unknownEntry} from './catalogue';
import {queueMigration} from './migration-plan';

export async function retireLinkType(
  tx: Transaction, actor: Actor, sourceId: string, replacementId: string | undefined, removeLinks: boolean,
) {
  if ((replacementId && removeLinks) || replacementId === sourceId)
    throw new ApiError(400, 'INVALID_INPUT', 'Choose one other link type or remove its links');
  const {client} = tx;
  const {rows} = await client.query<LinkTypeRow & {id: string}>(
    `SELECT id,outward_key,inward_key,outward,inward,is_symmetric FROM issue_link_types
     WHERE id=ANY($1::uuid[]) AND retired_at IS NULL ORDER BY id FOR UPDATE`,
    [replacementId ? [sourceId, replacementId] : [sourceId]],
  );
  const source = rows.find(row => row.id === sourceId);
  const replacement = rows.find(row => row.id === replacementId);
  if (!source || (replacementId && !replacement)) throw unknownEntry();
  const {rows: [usage]} = await client.query<{count: number}>(
    'SELECT count(*)::int FROM issue_links WHERE kind=$1', [source.outward_key],
  );
  await client.query('UPDATE issue_link_types SET retired_at=clock_timestamp(),version=version+1 WHERE id=$1', [sourceId]);
  return queueMigration(tx, actor.id, [{field: 'link', from: sourceId, to: replacementId, count: usage!.count,
    source, target: replacement}], {
    type: 'issue-config.catalogue.changed',
    payload: {actorId: actor.id, configurationId: sourceId, kind: 'link-types', operation: 'deleted'},
  });
}
