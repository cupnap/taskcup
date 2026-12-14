import {Inject, Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {AccessService, Database, type Transaction} from '../../core';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {applyTypeMigrationFields} from '../customfields';
import {IssueTransitionPolicy, migrateIssueStatuses, recordIssueChangesFrom, rewriteIssueLinks} from '../issues';
import {issueColumn, type IssueMove} from './migration-plan';

@Injectable()
export class IssueConfigMigrationWorker extends IssueTransferWorker<IssueMove> {
  constructor(
    @Inject(Database) db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueTransitionPolicy) private readonly transitions: IssueTransitionPolicy,
  ) {
    super(db, {
      table: 'issue_config_migrations',
      touches: ['issues','customfield_values','issue_links','issue_history','board_sprint_history','worklog_subtask_totals'],
      lock: 'issue-config.migrations',
      errorCode: 'ISSUE_CONFIG_BATCH_FAILED',
      moveBatch: async (tx, job, move, size) => {
        if (move.field === 'typeId') {
          await this.access.lockPermissionChanges(tx.client, 'shared');
          await tx.client.query('SELECT 1 FROM workflow_schemes WHERE project_id=$1 FOR SHARE', [move.projectId]);
        }
        return move.field === 'link'
          ? this.moveLinkBatch(tx, job.actor_id, job.cursor, move, size)
          : this.moveIssueBatch(tx, job.actor_id, job.cursor, move, size);
      },
    });
  }

  private async moveLinkBatch(tx: Transaction, actorId: string, cursor: string | null, move: Extract<IssueMove, {field: 'link'}>, size: number) {
    const {rows} = await tx.client.query<{id: string; source_id: string; target_id: string}>(
      `SELECT id,source_id,target_id FROM issue_links WHERE kind=$1 AND ($2::uuid IS NULL OR id>$2)
        ORDER BY id LIMIT $3`, [move.source.outward_key, cursor, size],
    );
    const ids = rows.map(({id}) => id);
    if (!ids.length) return ids;
    // Link edits lock endpoints before changing the link. Take the same order.
    await tx.client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE',
      [rows.flatMap(({source_id, target_id}) => [source_id, target_id])]);
    await rewriteIssueLinks(tx, actorId, move.source, move.target, ids);
    return ids;
  }

  private async moveIssueBatch(tx: Transaction, actorId: string, cursor: string | null, move: Exclude<IssueMove, {field: 'link'}>, size: number) {
    const column = issueColumn[move.field];
    const values: unknown[] = [move.from, size];
    const filters = [`${column}=$1`];
    // A type's project is fixed by the composite foreign key. Let PostgreSQL
    // use the ordered type/id index even if the project statistics are stale.
    if (move.field === 'priorityId') filters.push('project_id=$' + values.push(move.projectId));
    if (cursor) filters.push('id>$' + values.push(cursor));
    const {rows} = await tx.client.query<{id: string}>(
      `SELECT id FROM issues WHERE ${filters.join(' AND ')} ORDER BY id LIMIT $2 FOR UPDATE`, values,
    );
    const ids = rows.map(({id}) => id);
    if (ids.length) await this.rewriteIssues(tx, actorId, move, ids);
    return ids;
  }

  private async rewriteIssues(tx: Transaction, actorId: string, move: Exclude<IssueMove, {field: 'link'}>, ids: string[]) {
    const moved = move.field === 'typeId'
      ? await migrateIssueStatuses(tx, move.projectId, actorId, move.statuses, ids, true)
      : [];
    const resolution = move.field === 'resolution';
    const column = issueColumn[move.field];
    await recordIssueChangesFrom(tx, actorId, {
      cte: `moved AS (
        UPDATE issues SET ${column}=$2,updated_at=statement_timestamp()
        WHERE id=ANY($1::uuid[]) RETURNING id,${resolution ? 'workflow_resolution' : column + '::text'} AS target
      )`,
      sql: `SELECT id AS issue_id,$3::text AS field,to_jsonb($4::text) AS before,to_jsonb(target) AS after FROM moved`,
      values: [ids, move.to, move.field, resolution ? move.historyKey : move.from],
    });
    if (move.field === 'typeId') {
      const actor: Actor = {id: actorId, sysadmin: true, sessionId: ''};
      await applyTypeMigrationFields(tx, actor, this.access, move.projectId, move.from, move.to, ids);
      await this.transitions.afterTypePlacement(tx, move.projectId, ids, move.from, actor,
        new Set(moved.map(issue => issue.id)), move.fromWorkflowId);
    }
  }
}
