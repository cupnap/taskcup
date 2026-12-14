import {Inject, Injectable} from '@nestjs/common';
import type {Actor, DomainEvent, VersionTransfer} from '@taskcup/shared';
import {AccessService, ApiError, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import type {IssueConnection} from '../issues';
import {canDelegateBoardFilter, QueryService, SavedFilters} from '../query';
import {moveKanbanVersionBatch, requireKanbanReleaser} from './board-assignments';
import {moveVersionMembers} from './issue-versions';
import {lockVersionOperation, missingVersion} from './store';

type MembershipMove = {
  kind: 'members' | 'custom'; projectId: string; sourceId: string;
  targetId: string | null; unfinishedOnly: boolean; releaseDate?: string;
};
export type KanbanVersionMove = {
  kind: 'kanban'; projectId: string; sourceId: string; targetId: null;
  boardId: string; statusIds: string[]; lastNumber: number;
  filter?: {id: string; q: string; token?: Actor['token']; queryActorId?: string};
};
type VersionMove = MembershipMove | KanbanVersionMove;
const statusFields = 'source_id AS id,id AS "transferId",state';

export function queueKanbanTransfer(tx: Transaction, actor: Actor, move: KanbanVersionMove) {
  return enqueue(tx, actor.id, 'kanbanRelease', [move]);
}

export async function queueVersionTransfer(
  tx: Transaction, actorId: string, projectId: string, sourceId: string, targetId: string | null,
  operation: 'release' | 'delete' | 'merge', releaseDate?: string,
) {
  const move: MembershipMove = {kind: 'members', projectId, sourceId, targetId, unfinishedOnly: operation === 'release', releaseDate};
  const moves = [move];
  if (operation !== 'release') {
    const {rowCount} = await tx.client.query(
      `SELECT 1 FROM customfield_definitions WHERE kind IN ('version','versions')
       AND (owner_project_id=$1 OR owner_project_id IS NULL) LIMIT 1`, [projectId],
    );
    if (rowCount) moves.push({...move, kind: 'custom'});
  }
  return enqueue(tx, actorId, operation, moves);
}

async function enqueue(
  tx: Transaction, actorId: string, operation: 'release' | 'delete' | 'merge' | 'kanbanRelease', moves: VersionMove[],
) {
  const {projectId, sourceId, targetId} = moves[0]!;
  const event: DomainEvent = {type: 'releases.changed', payload: {actorId, projectId, versionId: sourceId, operation}};
  const {rows: [job]} = await tx.client.query<VersionTransfer>(
    `INSERT INTO release_version_transfers(project_id,actor_id,source_id,target_id,moves,event)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING ${statusFields}`,
    [projectId, actorId, sourceId, targetId, JSON.stringify(moves), event],
  );
  wakeWorkOnCommit(tx.client, 'release_version_transfers');
  return job!;
}

export async function versionTransferStatus(client: IssueConnection, projectId: string, id: string) {
  const {rows: [job]} = await client.query<VersionTransfer>(
    `SELECT ${statusFields} FROM release_version_transfers WHERE project_id=$1 AND id=$2`, [projectId, id],
  );
  if (!job) throw missingVersion();
  return job;
}

async function requireReleaseActor(
  tx: Transaction, access: AccessService, filters: SavedFilters, id: string, move: KanbanVersionMove,
) {
  const actor = await requireKanbanReleaser(tx, access, id, move.projectId, move.filter?.token);
  if (move.filter) {
    const {share} = await filters.find(actor, move.filter.id, tx.client, 'share');
    if (share.kind === 'public' && share.id && share.id !== move.projectId)
      throw new ApiError(403, 'FORBIDDEN', 'The saved filter is outside the release project');
  }
  return actor;
}

type FailedTransfer = VersionTransfer & {actorId: string; moves: VersionMove[]; event: DomainEvent};
type RetryAuthority = {access: AccessService; filters: SavedFilters; actor: Actor};

async function authorizeRetry(tx: Transaction, job: FailedTransfer, {access, filters, actor}: RetryAuthority) {
  const move = job.moves[0];
  if (move?.kind !== 'kanban' || !move.filter) return job;
  try {
    await requireReleaseActor(tx, access, filters, job.actorId, move);
    return job;
  } catch (error) {
    if (!(error instanceof ApiError) || ![403, 404].includes(error.getStatus())) throw error;
  }

  const {client} = tx;
  const {rows: [board]} = await client.query<{filterId: string}>(
    `SELECT filter_id AS "filterId" FROM boards WHERE project_id=$1 AND id=$2 AND filter_id IS NOT NULL`,
    [move.projectId, move.boardId],
  );
  if (!board) throw new ApiError(404, 'NOT_FOUND', 'Board not found');
  const current = await filters.find(actor, board.filterId, client, 'share');
  if (current.share.kind === 'public' && current.share.id && current.share.id !== move.projectId)
    throw new ApiError(403, 'FORBIDDEN', 'The saved filter is outside the release project');
  const queryActorId = move.filter.queryActorId ?? job.actorId;
  let filterId = move.filter.id;
  try {
    await filters.find(actor, filterId, client, 'share');
  } catch (error) {
    if (!(error instanceof ApiError) || error.getStatus() !== 404) throw error;
    const {rowCount} = await client.query('SELECT 1 FROM query_saved_filters WHERE id=$1', [filterId]);
    if (rowCount || current.q !== move.filter.q || actor.id !== queryActorId) throw error;
    // The initiator can restore the original query after repairing the board's deleted filter.
    filterId = current.id;
  }
  if (actor.id !== queryActorId && !canDelegateBoardFilter(move.filter.q))
    throw new ApiError(409, 'KANBAN_RELEASE_INITIATOR_REQUIRED', 'The release filter requires the original initiator to retry');
  if (job.event.type !== 'releases.changed') throw new Error('Invalid version transfer event');
  const resumed: KanbanVersionMove = {...move, filter: {
    id: filterId, q: move.filter.q, queryActorId, token: actor.token,
  }};
  return {...job, actorId: actor.id, moves: [resumed, ...job.moves.slice(1)],
    event: {...job.event, payload: {...job.event.payload, actorId: actor.id}}};
}

export async function retryVersionTransfer(tx: Transaction, projectId: string, id: string, authority: RetryAuthority) {
  const {client} = tx;
  const {rows: [job]} = await client.query<FailedTransfer>(
    `SELECT ${statusFields},actor_id AS "actorId",moves,event FROM release_version_transfers
      WHERE project_id=$1 AND id=$2 FOR UPDATE`, [projectId, id],
  );
  if (!job) throw missingVersion();
  if (job.state !== 'failed') throw new ApiError(409, 'VERSION_STATE', 'Only failed version transfers can be retried');
  const {access, actor} = authority;
  await access.lockPermissionChanges(client, 'shared');
  await access.requireProject(actor, 'releases.manage', projectId, client, undefined, 'write');
  const resumed = await authorizeRetry(tx, job, authority);
  const {rows: [queued]} = await client.query<VersionTransfer>(
    `UPDATE release_version_transfers SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL,
       actor_id=$3,moves=$4,event=$5 WHERE project_id=$1 AND id=$2 RETURNING ${statusFields}`,
    [projectId, id, resumed.actorId, JSON.stringify(resumed.moves), resumed.event],
  );
  wakeWorkOnCommit(client, 'release_version_transfers');
  return queued!;
}

@Injectable()
export class VersionTransferWorker extends IssueTransferWorker<VersionMove> {
  constructor(
    @Inject(Database) db: Database,
    @Inject(AccessService) access: AccessService,
    @Inject(QueryService) queries: QueryService,
    @Inject(SavedFilters) filters: SavedFilters,
  ) {
    super(db, {
      table: 'release_version_transfers',
      touches: ['release_issue_versions','customfield_values','issues','issue_history'],
      lock: 'releases.transfers',
      errorCode: 'VERSION_TRANSFER_BATCH_FAILED',
      moveBatch: async (tx, job, move, size) => {
        const {projectId, sourceId, targetId} = move;
        if (move.kind === 'kanban') {
          const actor = await requireReleaseActor(tx, access, filters, job.actor_id, move);
          const filter = move.filter;
          const prepare = filter
            ? (ids: string[]) => queries.boardFilterRows(tx.client, actor, projectId, [filter.q], ids, filter.queryActorId)
            : undefined;
          return moveKanbanVersionBatch(tx, access, actor, move, job.cursor, size, prepare);
        }
        if (move.kind === 'custom') {
          const {moveCustomVersionBatch} = await import('../customfields');
          return moveCustomVersionBatch(tx, job.actor_id, projectId, sourceId, targetId, job.cursor, size);
        }
        return moveVersionMembers(tx, job.actor_id, projectId, sourceId, targetId, move.unfinishedOnly, job.cursor, size);
      },
      finish: async (tx, job) => {
        const {client} = tx;
        const move = job.moves[0]!;
        const {projectId, sourceId, targetId} = move;
        if (job.event.type !== 'releases.changed') throw new Error('Invalid version transfer event');
        const {operation} = job.event.payload;
        if (move.kind === 'kanban') await requireReleaseActor(tx, access, filters, job.actor_id, move);
        const releasing = operation === 'release' || operation === 'kanbanRelease';
        if (!releasing) {
          // Custom-field writers lock the definition before locking version values.
          const {retireCustomVersionDefaults} = await import('../customfields');
          await retireCustomVersionDefaults(client, projectId, sourceId, targetId);
        }
        await lockVersionOperation(client, sourceId, targetId ? [sourceId, targetId] : [sourceId]);
        if (releasing) {
          const date = move.kind === 'kanban' ? null : move.releaseDate;
          await client.query(
            'UPDATE release_versions SET released=true,release_date=coalesce($2,release_date) WHERE id=$1', [sourceId, date],
          );
        } else await client.query('DELETE FROM release_versions WHERE id=$1', [sourceId]);
      },
    });
  }
}
