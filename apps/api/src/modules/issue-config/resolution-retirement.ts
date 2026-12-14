import type {Actor, WorkflowScheme} from '@taskcup/shared';
import {ApiError, type Transaction} from '../../core';
import {checkMigrationResources, queueMigration} from './migration-plan';
import {staleVersion, unknownEntry} from './catalogue';

type Resolution = {id: string; version: number; legacy_key: string | null; is_default: boolean};
type WorkflowRow = {project_id: string; live: WorkflowScheme; draft: WorkflowScheme | null};

function replaceResolutionRules(scheme: WorkflowScheme, retired: ReadonlySet<string>, replacement: string): WorkflowScheme {
  return {...scheme, workflows: scheme.workflows.map(workflow => ({
    ...workflow,
    transitions: workflow.transitions.map(edge => edge.resolution && retired.has(edge.resolution)
      ? {...edge, resolution: replacement}
      : edge),
  }))};
}

// The caller holds the configuration write lock. These updates preserve issue
// status, resolution date and the old resolution's identity in issue history.
export async function replaceRetiredResolution(
  tx: Transaction, actor: Actor, sourceId: string, replacementId: string, version?: number,
) {
  const {client} = tx;
  await checkMigrationResources(client, {values: [sourceId, replacementId]});
  const {rows} = await client.query<Resolution>(
    `SELECT id,version,legacy_key,is_default FROM issue_resolutions
     WHERE id=ANY($1::uuid[]) AND retired_at IS NULL ORDER BY id FOR UPDATE`, [[sourceId, replacementId]],
  );
  const source = rows.find(({id}) => id === sourceId);
  if (!source) throw unknownEntry();
  if (version !== undefined && source.version !== version) staleVersion();
  if (sourceId === replacementId)
    throw new ApiError(400, 'INVALID_INPUT', 'Choose a different replacement resolution');
  if (!rows.some(({id}) => id === replacementId)) throw unknownEntry();

  const retired = new Set([sourceId, ...(source.legacy_key ? [source.legacy_key] : [])]);
  const {rows: workflows} = await client.query<WorkflowRow>(
    `SELECT project_id,live,draft FROM workflow_schemes WHERE EXISTS (
       SELECT FROM jsonb_array_elements((live->'workflows') || coalesce(draft->'workflows','[]'::jsonb)) flow
       CROSS JOIN LATERAL jsonb_array_elements(flow->'transitions') edge
       WHERE edge->>'resolution'=ANY($1::text[])
     ) ORDER BY project_id FOR UPDATE`, [[...retired]],
  );
  if (workflows.length) {
    const next = workflows.map(row => ({
      project_id: row.project_id,
      live: replaceResolutionRules(row.live, retired, replacementId),
      draft: row.draft && replaceResolutionRules(row.draft, retired, replacementId),
    }));
    await client.query(
      `UPDATE workflow_schemes w SET live=next.live,draft=next.draft,version=w.version+1
       FROM jsonb_to_recordset($1::jsonb) next(project_id uuid,live jsonb,draft jsonb)
       WHERE w.project_id=next.project_id`, [JSON.stringify(next)],
    );
  }

  const {rows: shared} = await client.query<{id: string; live: WorkflowScheme; draft: WorkflowScheme | null}>(
    `SELECT id,live,draft FROM shared_workflow_schemes WHERE EXISTS (
       SELECT FROM jsonb_array_elements((live->'workflows') || coalesce(draft->'workflows','[]'::jsonb)) flow
       CROSS JOIN LATERAL jsonb_array_elements(flow->'transitions') edge
       WHERE edge->>'resolution'=ANY($1::text[])
     ) ORDER BY id FOR UPDATE`, [[...retired]],
  );
  if (shared.length)
    await client.query(
      `UPDATE shared_workflow_schemes w SET live=next.live,draft=next.draft,version=w.version+1
       FROM jsonb_to_recordset($1::jsonb) next(id uuid,live jsonb,draft jsonb) WHERE w.id=next.id`,
      [JSON.stringify(shared.map(row => ({
        id: row.id, live: replaceResolutionRules(row.live, retired, replacementId),
        draft: row.draft && replaceResolutionRules(row.draft, retired, replacementId),
      })))],
    );

  const {rows: [usage]} = await client.query<{count: number}>(
    'SELECT count(*)::int FROM issues WHERE resolution_id=$1', [sourceId],
  );
  await client.query(
    `UPDATE issue_resolutions SET retired_at=clock_timestamp(),is_default=false,version=version+1 WHERE id=$1`,
    [sourceId],
  );
  if (source.is_default)
    await client.query('UPDATE issue_resolutions SET is_default=true,version=version+1 WHERE id=$1', [replacementId]);
  return queueMigration(tx, actor.id, [{field: 'resolution', from: sourceId, to: replacementId,
    count: usage!.count, historyKey: source.legacy_key ?? sourceId}], {
    type: 'issue-config.catalogue.changed',
    payload: {actorId: actor.id, configurationId: sourceId, kind: 'resolutions', operation: 'deleted'},
  }, [sourceId, replacementId]);
}
