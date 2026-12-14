import {Inject, Injectable} from '@nestjs/common';
import type {ComponentTransfer, DomainEvent} from '@taskcup/shared';
import {ApiError, Database, wakeWorkOnCommit, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {recordIssueChangesFrom, type IssueConnection} from '../issues';
import {missingComponent} from './storage';

type ComponentMove = {projectId: string; sourceId: string; targetId: string | null};
// Counts include hidden and deleted issues. Keep them in the worker's journal.
const statusFields = 'source_id AS id,id AS "transferId",state';

export const componentBusy = () => new ApiError(409, 'CONFLICT', 'A component transfer is in progress');

export async function requireIdleComponents(client: IssueConnection, ids: string[]) {
  const {rowCount} = await client.query(
    `SELECT 1 FROM component_transfers WHERE state<>'completed'
       AND (source_id=ANY($1::uuid[]) OR target_id=ANY($1::uuid[])) LIMIT 1`, [ids],
  );
  if (rowCount) throw componentBusy();
}

export async function queueComponentTransfer(
  tx: Transaction, actorId: string, projectId: string, sourceId: string, targetId: string | null,
) {
  const move: ComponentMove = {projectId, sourceId, targetId};
  const event: DomainEvent = {type: 'components.changed', payload: {
    actorId, projectId, componentId: sourceId, ...(targetId && {targetId}), operation: targetId ? 'merged' : 'deleted',
  }};
  const {rows: [job]} = await tx.client.query<ComponentTransfer>(
    `INSERT INTO component_transfers(project_id,actor_id,source_id,target_id,moves,event,total)
       SELECT $1,$2,$3,$4,$5,$6,count(*)::int FROM issue_components WHERE component_id=$3
       RETURNING ${statusFields}`,
    [projectId, actorId, sourceId, targetId, JSON.stringify([move]), event],
  );
  wakeWorkOnCommit(tx.client, 'component_transfers');
  return job!;
}

export async function componentTransferStatus(client: IssueConnection, projectId: string, transferId: string) {
  const {rows: [job]} = await client.query<ComponentTransfer>(
    `SELECT ${statusFields} FROM component_transfers WHERE project_id=$1 AND id=$2`, [projectId, transferId],
  );
  if (!job) throw missingComponent();
  return job;
}

export async function retryComponentTransfer(client: IssueConnection, projectId: string, transferId: string) {
  const {rows: [job]} = await client.query<ComponentTransfer>(
    `UPDATE component_transfers SET state='queued',attempts=0,ready_at=clock_timestamp(),error_code=NULL
       WHERE project_id=$1 AND id=$2 AND state='failed' RETURNING ${statusFields}`, [projectId, transferId],
  );
  if (job) {
    wakeWorkOnCommit(client, 'component_transfers');
    return job;
  }
  await componentTransferStatus(client, projectId, transferId);
  throw new ApiError(409, 'CONFLICT', 'Only failed component transfers can be retried');
}

export function moveMailDefaults(client: IssueConnection, projectId: string, sourceId: string, targetId: string | null = null) {
  return client.query(
    'UPDATE mail_inbox_handlers SET component_id=$3 WHERE project_id=$1 AND component_id=$2',
    [projectId, sourceId, targetId],
  );
}

@Injectable()
export class ComponentTransferWorker extends IssueTransferWorker<ComponentMove> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      table: 'component_transfers',
      touches: ['issue_components','issues','issue_history'],
      lock: 'components.transfers',
      errorCode: 'COMPONENT_TRANSFER_BATCH_FAILED',
      moveBatch: (tx, job, move, size) => moveComponentBatch(tx, job.actor_id, move, job.cursor, size),
      finish: async ({client}, job) => {
        const {projectId, sourceId, targetId} = job.moves[0]!;
        await moveMailDefaults(client, projectId, sourceId, targetId);
        await client.query('DELETE FROM project_components WHERE project_id=$1 AND id=$2', [projectId, sourceId]);
      },
    });
  }
}

async function moveComponentBatch(
  tx: Transaction, actorId: string, move: ComponentMove, cursor: string | null, size: number,
) {
  const {client} = tx;
  const {projectId, sourceId, targetId} = move;
  const after = cursor ? 'AND issue_id>$3' : '';
  const {rows} = await client.query<{issue_id: string}>(
    `SELECT issue_id FROM issue_components WHERE component_id=$1 ${after} ORDER BY issue_id LIMIT $2`,
    cursor ? [sourceId, size, cursor] : [sourceId, size],
  );
  const ids = rows.map(row => row.issue_id);
  if (!ids.length) return ids;
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
  await recordIssueChangesFrom(tx, actorId, {
    cte: `affected AS MATERIALIZED (
      SELECT issue_id FROM issue_components WHERE issue_id=ANY($1::uuid[]) AND component_id=$2
    ), current_links AS (
      SELECT ic.issue_id,c.id,c.name FROM affected a JOIN issue_components ic ON ic.issue_id=a.issue_id
      JOIN project_components c ON c.id=ic.component_id
    ), next_links AS (
      SELECT issue_id,id,name FROM current_links WHERE id<>$2
      UNION
      SELECT a.issue_id,c.id,c.name FROM affected a JOIN project_components c ON c.id=$3
    ), old_values AS (
      SELECT issue_id,jsonb_agg(name ORDER BY lower(name),id) AS names FROM current_links GROUP BY issue_id
    ), new_values AS (
      SELECT issue_id,jsonb_agg(name ORDER BY lower(name),id) AS names FROM next_links GROUP BY issue_id
    )`,
    sql: `SELECT a.issue_id,'components' AS field,o.names AS before,coalesce(n.names,'[]'::jsonb) AS after
      FROM affected a JOIN old_values o USING(issue_id) LEFT JOIN new_values n USING(issue_id)`,
    values: [ids, sourceId, targetId],
  });
  await client.query(
    `UPDATE issues SET updated_at=statement_timestamp() WHERE id=ANY($1::uuid[])
       AND EXISTS (SELECT 1 FROM issue_components WHERE issue_id=issues.id AND component_id=$2)`, [ids, sourceId],
  );
  if (targetId) await client.query(
    `INSERT INTO issue_components(project_id,issue_id,component_id)
       SELECT $1,issue_id,$2 FROM issue_components WHERE issue_id=ANY($3::uuid[]) AND component_id=$4
       ON CONFLICT DO NOTHING`, [projectId, targetId, ids, sourceId],
  );
  await client.query('DELETE FROM issue_components WHERE issue_id=ANY($1::uuid[]) AND component_id=$2', [ids, sourceId]);
  return ids;
}
