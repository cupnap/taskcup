import {Inject, Injectable} from '@nestjs/common';
import {Database, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {recordIssueChangesFrom} from '../issues';

type CategoryMove = {projectId: string; sourceId: string};

@Injectable()
export class CategoryTransferWorker extends IssueTransferWorker<CategoryMove> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      touches: ['issue_categories','issues','issue_history'],
      table: 'category_transfers',
      lock: 'categories.transfers',
      errorCode: 'CATEGORY_TRANSFER_BATCH_FAILED',
      fairness: {owners: 'category_transfer_owners', dispatchSequence: 'category_transfer_dispatch', ownerColumn: 'project_id'},
      batchSize: 192,
      moveBatch: (tx, job, move, size) => clearBatch(tx, job.actor_id, move, job.cursor, size),
      finish: async ({client}, job) => {
        const {projectId, sourceId} = job.moves[0]!;
        await client.query('DELETE FROM project_issue_categories WHERE project_id=$1 AND id=$2', [projectId, sourceId]);
      },
    });
  }
}

async function clearBatch(tx: Transaction, actorId: string, move: CategoryMove, cursor: string | null, limit: number) {
  const {client} = tx;
  const {rows} = await client.query<{issue_id: string}>(
    `SELECT issue_id FROM issue_categories WHERE category_id=$1 ${cursor ? 'AND issue_id>$3' : ''} ORDER BY issue_id LIMIT $2`,
    cursor ? [move.sourceId, limit, cursor] : [move.sourceId, limit],
  );
  const ids = rows.map(({issue_id}) => issue_id);
  if (!ids.length) return ids;
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [ids]);
  const {rows: cleared} = await client.query<{issue_id: string}>(
    'DELETE FROM issue_categories WHERE category_id=$1 AND issue_id=ANY($2::uuid[]) RETURNING issue_id', [move.sourceId, ids],
  );
  if (!cleared.length) return {ids, processed: 0};
  const changed = cleared.map(({issue_id}) => issue_id);
  await recordIssueChangesFrom(tx, actorId, {
    sql: `SELECT affected.id AS issue_id,'category' AS field,to_jsonb(c.name) AS before,'null'::jsonb AS after
       FROM unnest($2::uuid[]) affected(id) CROSS JOIN project_issue_categories c WHERE c.id=$1`,
    values: [move.sourceId, changed],
  });
  await client.query(
    'UPDATE issues SET updated_at=statement_timestamp() WHERE id=ANY($1::uuid[])', [changed],
  );
  return {ids, processed: changed.length};
}
