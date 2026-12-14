import {Inject, Injectable} from '@nestjs/common';
import type {IssueHierarchySettings} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, Database, type Transaction} from '../../core';
import {lockIssueConfiguration} from '../../core/issue-configuration';
import {lockHierarchyTypes} from '../../core/issue-hierarchy-configuration';
import {IssueTransferWorker} from '../../core/issue-transfer';
import {recordIssueChangesFrom} from '../issues';

export type ChangingType = {id: string; level: number};
export type HierarchyMove = {levels: IssueHierarchySettings['levels']; affected: ChangingType[]; version: number};

const changedTypes = `changed AS MATERIALIZED (
  SELECT t.id,a.level FROM issue_types t
  JOIN jsonb_to_recordset($1::jsonb) a(id uuid,level smallint) ON a.id=t.catalogue_id
)`;
const invalidPlacement = 'coalesce(a.level,pt.hierarchy_level)<>coalesce(c.level,ct.hierarchy_level)+1';
const affectedPlacement = '(c.id IS NOT NULL OR a.id IS NOT NULL) AND ' + invalidPlacement;

export async function countInvalidHierarchyLinks(client: PoolClient, types: ChangingType[]) {
  const {rows: [result]} = await client.query<{total: number; required: number}>(
    `WITH ${changedTypes}, affected_links AS (
       SELECT i.id,i.parent_id,i.type_id FROM changed c JOIN issues i ON i.type_id=c.id
       WHERE i.parent_id IS NOT NULL AND i.deleted_at IS NULL
       UNION
       SELECT i.id,i.parent_id,i.type_id FROM changed c JOIN issues p ON p.type_id=c.id
       JOIN issues i ON i.parent_id=p.id AND i.deleted_at IS NULL
     )
     SELECT count(*)::int AS total,count(*) FILTER (WHERE ct.subtask)::int AS required
     FROM affected_links l JOIN issues p ON p.id=l.parent_id AND p.deleted_at IS NULL
     JOIN issue_types ct ON ct.id=l.type_id JOIN issue_types pt ON pt.id=p.type_id
     LEFT JOIN changed c ON c.id=ct.id LEFT JOIN changed a ON a.id=pt.id
     WHERE ${invalidPlacement}`, [JSON.stringify(types)],
  );
  return result!;
}

export async function applyHierarchyMove(client: PoolClient, {levels, affected, version}: HierarchyMove) {
  await client.query(
    `INSERT INTO issue_hierarchy_levels(level,name)
       SELECT l.level,l.name FROM jsonb_to_recordset($1::jsonb) l(level smallint,name text)
     ON CONFLICT(level) DO UPDATE SET name=excluded.name WHERE issue_hierarchy_levels.name<>excluded.name`,
    [JSON.stringify(levels)]);
  if (affected.length) await client.query(
    `UPDATE issue_type_catalogue c SET hierarchy_override=a.level
     FROM jsonb_to_recordset($1::jsonb) a(id uuid,level smallint) WHERE c.id=a.id`, [JSON.stringify(affected)]);
  await client.query('DELETE FROM issue_hierarchy_levels WHERE level>$1', [levels.at(-1)!.level]);
  await client.query('UPDATE issue_hierarchy_settings SET version=$1 WHERE singleton', [version]);
}

@Injectable()
export class HierarchyTransferWorker extends IssueTransferWorker<HierarchyMove> {
  constructor(@Inject(Database) db: Database) {
    super(db, {
      table: 'issue_hierarchy_transfers',
      touches: ['issues','issue_history','board_sprint_history','worklog_subtask_totals'],
      lock: 'teams.hierarchy-transfer',
      errorCode: 'HIERARCHY_TRANSFER_BATCH_FAILED',
      moveBatch: (tx, job, move, size) => detachLinks(tx, job.actor_id, move.affected, job.cursor, size),
      finish: async ({client}, job) => {
        await lockIssueConfiguration(client);
        await client.query('SELECT version FROM issue_hierarchy_settings WHERE singleton FOR UPDATE');
        const move = job.moves[0]!;
        await lockHierarchyTypes(client,move.affected.map(({id}) => id),true);
        const {required} = await countInvalidHierarchyLinks(client,move.affected);
        if (required) throw new ApiError(409,'HIERARCHY_REQUIRED_PARENTS','This change would leave subtasks without a parent');
        await applyHierarchyMove(client,move);
        await client.query('UPDATE issue_hierarchy_transfers SET processed=total WHERE id=$1', [job.id]);
      },
    });
  }
}

async function detachLinks(tx: Transaction, actor: string, types: ChangingType[], cursor: string | null, size: number) {
  const {client} = tx;
  const levels = JSON.stringify(types);
  const {rows} = await client.query<{id: string; invalid: boolean}>(
    `WITH ${changedTypes}, batch AS MATERIALIZED (
       SELECT id,parent_id,type_id FROM issues WHERE parent_id IS NOT NULL ${cursor ? 'AND id>$3' : ''}
       ORDER BY id LIMIT $2
     )
     SELECT l.id,(NOT ct.subtask AND p.deleted_at IS NULL AND ${affectedPlacement}) AS invalid
     FROM batch l JOIN issues p ON p.id=l.parent_id
     JOIN issue_types ct ON ct.id=l.type_id JOIN issue_types pt ON pt.id=p.type_id
     LEFT JOIN changed c ON c.id=ct.id LEFT JOIN changed a ON a.id=pt.id
     ORDER BY l.id`, cursor ? [levels,size,cursor] : [levels,size],
  );
  const ids = rows.map(row => row.id);
  const mismatches = rows.filter(row => row.invalid).map(row => row.id);
  if (!mismatches.length) return {ids,processed:0};
  await client.query('SELECT id FROM issues WHERE id=ANY($1::uuid[]) ORDER BY id FOR NO KEY UPDATE', [mismatches]);
  const change = await recordIssueChangesFrom(tx, actor, {
    cte: `${changedTypes}, mismatches AS MATERIALIZED (
      SELECT l.id,l.parent_id FROM issues l JOIN issues p ON p.id=l.parent_id
      JOIN issue_types ct ON ct.id=l.type_id JOIN issue_types pt ON pt.id=p.type_id
      LEFT JOIN changed c ON c.id=ct.id LEFT JOIN changed a ON a.id=pt.id
      WHERE l.id=ANY($2::uuid[]) AND l.deleted_at IS NULL AND p.deleted_at IS NULL
        AND NOT ct.subtask AND ${affectedPlacement}
    ), detached AS (
      UPDATE issues i SET parent_id=NULL,updated_at=statement_timestamp()
      FROM mismatches m WHERE i.id=m.id RETURNING i.id,m.parent_id
    )`,
    sql: "SELECT id AS issue_id,'parentId' AS field,to_jsonb(parent_id) AS before,NULL::jsonb AS after FROM detached",
    values: [levels,mismatches],
  });
  return {ids,processed:change.rowCount ?? 0};
}
