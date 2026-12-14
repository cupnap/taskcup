import type {PoolClient} from 'pg';
import {ApiError} from './errors';

export const hierarchyTransferRunning = () =>
  new ApiError(409,'HIERARCHY_TRANSFER_RUNNING','A hierarchy change is in progress for these issue types');

export async function lockHierarchyTypes(client: Pick<PoolClient,'query'>, typeIds: readonly string[], write = false) {
  if (!typeIds.length) return;
  const lock = write ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared';
  await client.query(
    `SELECT ${lock}(hashtextextended('issue-hierarchy.type:' || id::text,0))
     FROM (SELECT DISTINCT id FROM unnest($1::uuid[]) AS types(id) ORDER BY id) ordered`, [typeIds],
  );
}

// Read projections after taking the type locks so a waiting writer sees the
// committed hierarchy instead of the snapshot from before the lock.
const activeTransfers = "SELECT 1 FROM issue_hierarchy_transfers WHERE state<>'completed' AND value_ids && $1::uuid[]";

export async function readHierarchyLevels(client: Pick<PoolClient,'query'>, typeIds: readonly string[], requireIdle = false) {
  if (!typeIds.length) return new Map<string, number>();
  if (requireIdle) {
    const {rows: [state]} = await client.query<{transferring: boolean; levels: Record<string, number> | null}>(
      `SELECT EXISTS (${activeTransfers}) AS transferring,
         (SELECT jsonb_object_agg(id,hierarchy_level) FROM issue_type_catalogue WHERE id=ANY($1::uuid[])) AS levels`,
      [typeIds],
    );
    if (state!.transferring) throw hierarchyTransferRunning();
    return new Map(Object.entries(state!.levels ?? {}));
  }
  const {rows} = await client.query<{id: string; level: number}>(
    'SELECT id,hierarchy_level AS level FROM issue_type_catalogue WHERE id=ANY($1::uuid[])', [typeIds],
  );
  return new Map(rows.map(({id, level}) => [id,level]));
}

// Call while holding the type locks, or the exclusive issue-configuration lock.
export async function assertHierarchyTypesIdle(client: Pick<PoolClient,'query'>, typeIds: readonly string[]) {
  if (!typeIds.length) return;
  const {rowCount} = await client.query(activeTransfers, [typeIds]);
  if (rowCount) throw hierarchyTransferRunning();
}
