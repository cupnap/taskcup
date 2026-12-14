import {Inject, Injectable} from '@nestjs/common';
import type {DomainEvent} from '@taskcup/shared';
import {Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {recordIssueChangesFrom} from './changes';

type ParentRemoval = {parentId: string; eventCaptured?: true};

// Deletion marks the parent first. New links require a live parent, and
// reads hide the tombstone while the transfer is running.
export async function detachDeletedParent(
  tx: Transaction, event: Extract<DomainEvent, {type: 'issue.deleted'}>, eventCaptured = false,
) {
  const {issueId, actorId} = event.payload;
  const {rowCount} = await tx.client.query(
    'SELECT 1 FROM issues WHERE parent_id=$1 AND deleted_at IS NULL LIMIT 1', [issueId],
  );
  if (!rowCount) {
    tx.publish(event);
    return;
  }
  await tx.client.query(`INSERT INTO issue_parent_removals(actor_id,moves,event,total)
    SELECT $2,$3,$4,count(*)::int FROM issues WHERE parent_id=$1 AND deleted_at IS NULL`,
  [issueId,actorId,JSON.stringify([{parentId:issueId,...(eventCaptured && {eventCaptured:true})}]),event]);
  wakeWorkOnCommit(tx.client, 'issue_parent_removals');
  // A bulk task captures the deletion at the same time the parent becomes invisible.
  if (eventCaptured) tx.publish(event);
}

@Injectable()
export class ParentRemovalWorker extends IssueTransferWorker<ParentRemoval> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      table: 'issue_parent_removals',
      touches: ['issues','issue_history','board_sprint_history','worklog_subtask_totals'],
      lock: 'issues.parent-removal',
      errorCode: 'ISSUE_PARENT_REMOVAL_FAILED',
      publishOnCompletion: false,
      moveBatch: (tx, job, move, size) => detachChildren(tx, job.actor_id, move.parentId, job.cursor, size),
      finish: async (tx,job) => {
        if (!job.moves[0]?.eventCaptured) tx.publish(job.event);
      },
    });
  }
}

async function detachChildren(tx: Transaction, actorId: string, parentId: string, cursor: string | null, size: number) {
  const {rows} = await tx.client.query<{id: string}>(
    `SELECT id FROM issues WHERE parent_id=$1 AND deleted_at IS NULL ${cursor ? 'AND id>$3' : ''}
     ORDER BY id LIMIT $2 FOR NO KEY UPDATE`, cursor ? [parentId,size,cursor] : [parentId,size],
  );
  const ids = rows.map(({id}) => id);
  if (!ids.length) return ids;
  await recordIssueChangesFrom(tx, actorId, {
    cte: `detached AS (
      UPDATE issues SET parent_id=NULL,updated_at=statement_timestamp() WHERE id=ANY($1::uuid[]) RETURNING id
    )`,
    sql: "SELECT id AS issue_id,'parentId' AS field,to_jsonb($2::uuid) AS before,NULL::jsonb AS after FROM detached",
    values: [ids,parentId],
  });
  return ids;
}
