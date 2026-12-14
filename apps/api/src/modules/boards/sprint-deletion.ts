import {Inject, Injectable} from '@nestjs/common';
import { Database } from '../../core';
import { IssueTransferWorker } from '../../core/issue-transfer';
import { recordIssueChangesFrom } from '../issues';

type SprintDeletion = {sprintId: string};

@Injectable()
export class SprintDeletionWorker extends IssueTransferWorker<SprintDeletion> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      table: 'board_sprint_deletions',
      touches: ['issues','board_sprint_history','issue_history'],
      lock: 'boards.sprint-deletions',
      errorCode: 'SPRINT_DELETION_BATCH_FAILED',
      moveBatch: async (tx, job, {sprintId}, size) => {
        const {rows} = await tx.client.query<{id: string}>(
          `SELECT id FROM issues WHERE board_sprint_id=$1 ${job.cursor ? 'AND id>$3' : ''}
           ORDER BY id LIMIT $2 FOR UPDATE`,
          job.cursor ? [sprintId, size, job.cursor] : [sprintId, size],
        );
        const ids = rows.map(({id}) => id);
        if (!ids.length) return ids;
        await recordIssueChangesFrom(tx, job.actor_id, {
          cte: `moved AS (
            UPDATE issues SET board_sprint_id=NULL,updated_at=statement_timestamp()
            WHERE id=ANY($1::uuid[]) AND board_sprint_id=$2 RETURNING id
          )`,
          sql: "SELECT id AS issue_id,'sprint'::text AS field,to_jsonb($2::uuid) AS before,'null'::jsonb AS after FROM moved",
          values: [ids, sprintId],
        });
        return ids;
      },
    });
  }
}
