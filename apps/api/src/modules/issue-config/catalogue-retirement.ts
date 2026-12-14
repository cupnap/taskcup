import type {Actor, IssueConfigSchemeKind} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import {catalogue, lockCatalogueEntry, protectCatalogueTypeContexts} from './catalogue';
import {planTypeMoves, typeBindings} from './schemes';

import {checkMigrationResources, queueMigration, type IssueMove} from './migration-plan';

type Kind = 'types' | 'priorities';

export async function retireWithReplacement(
  tx: Transaction, actor: Actor, kind: Kind, sourceId: string, replacementId: string, version?: number,
) {
  const {client} = tx;
  await checkMigrationResources(client, {values: [sourceId, replacementId]});
  const source = await lockCatalogueEntry(client, kind, sourceId, version);
  const replacement = await lockCatalogueEntry(client, kind, replacementId);
  if (source.id === replacement.id || source.hierarchy_level !== replacement.hierarchy_level)
    throw new ApiError(409, 'ISSUE_CONFIG_INVALID_REPLACEMENT', 'Choose a different entry of the same hierarchy level');
  if (kind === 'types') {
    await protectCatalogueTypeContexts(client, sourceId);
    if ((await client.query(
      `SELECT 1 FROM shared_workflow_schemes w
       CROSS JOIN LATERAL jsonb_array_elements(coalesce(w.draft->'workflows','[]') || (w.live->'workflows')) flow
       WHERE flow->'typeIds' ? $1 LIMIT 1`, [sourceId],
    )).rowCount) throw new ApiError(409, 'ISSUE_CONFIG_IN_USE', 'Remove the work type from shared workflow schemes first');
  }
  const schemeKind: IssueConfigSchemeKind = kind === 'types' ? 'type-schemes' : 'priority-schemes';
  const key = kind === 'types' ? 'type_scheme_id' : 'priority_scheme_id';
  const {rows: projects} = await client.query<{id: string}>(
    `SELECT a.project_id AS id
     FROM issue_config_projects a JOIN issue_config_schemes s ON s.id=a.${key}
     WHERE s.system_default OR $1=ANY(s.member_ids) ORDER BY a.project_id`, [sourceId],
  );
  await checkMigrationResources(client, {projects: projects.map(({id}) => id)});
  const {table} = catalogue[kind];
  await client.query(`UPDATE ${table} SET retired_at=clock_timestamp(),version=version+1 WHERE id=$1`, [sourceId]);
  if (kind === 'priorities' && source.is_default) {
    await client.query('UPDATE issue_priorities SET is_default=false WHERE id=$1', [sourceId]);
    await client.query('UPDATE issue_priorities SET is_default=true,version=version+1 WHERE id=$1', [replacementId]);
  }
  await client.query(
    `UPDATE issue_config_schemes s SET
       member_ids=ARRAY(SELECT entry FROM unnest(array_replace(s.member_ids,$2,$3)) WITH ORDINALITY a(entry,position)
         GROUP BY entry ORDER BY min(position)),
       default_id=CASE WHEN s.default_id=$2 THEN $3 ELSE s.default_id END,version=version+1
     WHERE kind=$1 AND (default_id=$2 OR $2=ANY(member_ids))`,
    [schemeKind, sourceId, replacementId],
  );
  let moves: IssueMove[] = [];
  if (kind === 'priorities') {
    const {rows} = await client.query<{projectId: string; count: number}>(
      `SELECT project_id AS "projectId",count(*)::int FROM issues WHERE priority_id=$1 GROUP BY project_id ORDER BY project_id`,
      [sourceId],
    );
    moves = rows.map(row => ({field: 'priorityId', from: sourceId, to: replacementId, ...row}));
  } else {
    for (const {id} of projects)
      moves.push(...await planTypeMoves(tx, id, await typeBindings(client, id), {[sourceId]: replacementId}));
  }
  await client.query('UPDATE issue_config_projects SET version=version+1 WHERE project_id=ANY($1::uuid[])',
    [projects.map(({id}) => id)]);
  return queueMigration(tx, actor.id, moves, {type: 'issue-config.catalogue.changed', payload: {
    actorId: actor.id, configurationId: sourceId, kind, operation: 'deleted',
    projectIds: projects.map(({id}) => id),
  }}, [sourceId, replacementId]);
}
