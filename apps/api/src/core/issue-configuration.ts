import type {PoolClient} from 'pg';
import {ApiError} from './errors';

// Shared with init_project_issues. Issue writes and workflow drafts take the
// shared lock before their project/issue locks. Configuration updates own it.
export async function lockIssueConfiguration(client: PoolClient, mode: 'read' | 'write' = 'read') {
  await client.query(mode === 'read'
    ? 'SELECT pg_advisory_xact_lock_shared(8351961)'
    : 'SELECT pg_advisory_xact_lock(8351961)');
}

export async function assertIssueConfigNotMigrating(
  client: Pick<PoolClient, 'query'>, projectId: string, field: 'typeId' | 'priorityId', valueId: string,
) {
  const sources = field === 'typeId'
    ? `SELECT id FROM issue_types WHERE project_id=$1 AND (id=$2 OR catalogue_id=$2)`
    : 'SELECT $2::uuid AS id';
  const result = await client.query(
    `SELECT 1 FROM issue_config_migrations m CROSS JOIN (${sources}) source
       WHERE m.state<>'completed' AND m.source_ids @> ARRAY[source.id]
       AND m.moves @> jsonb_build_array(jsonb_build_object('field',$3::text,'projectId',$1::uuid,'from',source.id))
       LIMIT 1`, [projectId, valueId, field],
  );
  if (result.rowCount) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'This issue configuration value is being replaced');
}

export async function assertWorkflowNotMigrating(client: PoolClient, projectId: string) {
  const result = await client.query(
    `SELECT 1 FROM issue_config_migrations WHERE state<>'completed' AND type_project_ids @> ARRAY[$1::uuid] LIMIT 1`,
    [projectId],
  );
  if (result.rowCount) throw new ApiError(409, 'ISSUE_CONFIG_MIGRATING', 'Issue types in this workflow are being replaced');
}

const projectIssueConfigurationKey = "hashtextextended('issue-config.project:' || $1::uuid::text,0)";

export async function lockProjectIssueConfiguration(client: PoolClient, projectId: string, mode: 'read' | 'write' = 'read') {
  const lock = mode === 'read' ? 'pg_advisory_xact_lock_shared' : 'pg_advisory_xact_lock';
  await client.query(`SELECT ${lock}(${projectIssueConfigurationKey})`, [projectId]);
}

export async function lockIssueCreationConfiguration(client: PoolClient, projectId: string) {
  // Acquire the global lock first. Read import state in a later statement so
  // it sees any change committed by the previous holder of the project lock.
  await client.query(`WITH configuration AS MATERIALIZED (SELECT pg_advisory_xact_lock_shared(8351961))
    SELECT pg_advisory_xact_lock_shared(${projectIssueConfigurationKey}) FROM configuration`, [projectId]);
}

export const projectImportPendingSql = 'EXISTS (SELECT 1 FROM site_export_project_import_workspace WHERE project_id=$1)';

export function assertProjectImportIdle(pending: boolean) {
  if (pending) throw new ApiError(409,'SITE_PROJECT_IMPORT_CONFLICT','Wait for the project import to finish');
}

export async function assertProjectAcceptsIssues(client: PoolClient, projectId: string) {
  const {rows:[state]} = await client.query<{pending: boolean}>(`SELECT ${projectImportPendingSql} AS pending`,[projectId]);
  assertProjectImportIdle(state!.pending);
}
