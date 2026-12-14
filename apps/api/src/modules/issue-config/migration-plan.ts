import type {DomainEvent} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import {ApiError, wakeWorkOnCommit, type Transaction} from '../../core';
import type {LinkTypeRow, StatusPlacement} from '../issues';

export type IssueMove =
  | {field: 'typeId'; projectId: string; from: string; to: string; count: number; statuses: StatusPlacement[]; fromWorkflowId?: string}
  | {field: 'priorityId'; projectId: string; from: string; to: string; count: number}
  | {field: 'resolution'; from: string; to: string; count: number; historyKey: string}
  | {field: 'link'; from: string; to?: string; count: number; source: LinkTypeRow; target?: LinkTypeRow};

export const issueColumn = {typeId: 'type_id', priorityId: 'priority_id', resolution: 'resolution_id'} as const;

type MigrationResources = {projects?: string[]; values?: string[]};
export async function checkMigrationResources(client: PoolClient, {projects = [], values = []}: MigrationResources) {
  const active = await client.query(
    `SELECT 1 FROM issue_config_migrations WHERE state <> 'completed'
       AND (project_ids && $1::uuid[] OR value_ids && $2::uuid[]) LIMIT 1`, [projects, values],
  );
  if (active.rowCount) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'An issue configuration migration is already in progress');
}

export async function queueMigration(
  tx: Transaction, actorId: string, moves: IssueMove[], event: DomainEvent, values: string[] = [],
) {
  const total = moves.reduce((sum, move) => sum + move.count, 0);
  if (!total) {
    tx.publish(event);
    return undefined;
  }
  const projects = [...new Set(moves.flatMap(move => 'projectId' in move ? [move.projectId] : []))];
  const typeProjects = [...new Set(moves.flatMap(move => move.field === 'typeId' ? [move.projectId] : []))];
  const sources = [...new Set(moves.map(move => move.from))];
  const reserved = [...new Set([...values, ...sources, ...moves.flatMap(({to}) => to ? [to] : [])])];
  await checkMigrationResources(tx.client, {projects, values});
  const {rows: [job]} = await tx.client.query<{id: string}>(
    `INSERT INTO issue_config_migrations(actor_id,project_ids,type_project_ids,source_ids,value_ids,moves,event,total)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [actorId, projects, typeProjects, sources, reserved, JSON.stringify(moves), event, total],
  );
  wakeWorkOnCommit(tx.client, 'issue_config_migrations');
  return job!.id;
}
