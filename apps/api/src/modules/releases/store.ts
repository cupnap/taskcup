import type { CreateVersion, ReleaseVersion } from '@taskcup/shared';
import { ApiError, type Transaction } from '../../core';
import type { IssueConnection } from '../issues';
import type { EventPayloads } from '@taskcup/shared';

export type Operation = EventPayloads['releases.changed']['operation'];
export type VersionRow = Omit<ReleaseVersion, 'status' | 'progress'>;
export const versionColumns = `id,project_id AS "projectId",name,description,start_date::text AS "startDate",
  release_date::text AS "releaseDate",released,archived,position`;
export const noProgress = {todo: 0, inProgress: 0, done: 0};
export const missingVersion = () => new ApiError(404, 'NOT_FOUND', 'Version not found');
export const versionState = () => new ApiError(409, 'VERSION_STATE', 'This action is unavailable for the current version status');

export function presentVersion(row: VersionRow, progress = noProgress): ReleaseVersion {
  return {...row, status: row.archived ? 'archived' : row.released ? 'released' : 'unreleased', progress};
}

// The project archive lock is taken by AccessService before acquiring this lock.
export async function lockVersionCatalogue(client: IssueConnection, projectId: string) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('taskcup.releases:' || $1::uuid::text, 0))", [projectId]);
}

export const versionBusy = () => new ApiError(409, 'VERSION_BUSY', 'A version transfer is in progress');

export async function lockVersionReferences(client: IssueConnection, ids: readonly string[]) {
  if (!ids.length) return;
  await client.query(
    `SELECT pg_advisory_xact_lock_shared(hashtextextended('taskcup.release.value:' || id::text,0))
     FROM (SELECT DISTINCT id FROM unnest($1::uuid[]) AS version(id) ORDER BY id) ordered`, [ids],
  );
}

export async function lockVersionOperation(client: IssueConnection, source: string, ids = [source]) {
  // Serialize administration for source and target in the same order. Only the
  // source needs to exclude new issue references: target assignments can proceed.
  await client.query(
    `SELECT pg_advisory_xact_lock(hashtextextended('taskcup.release.manage:' || id::text,0))
     FROM (SELECT DISTINCT id FROM unnest($1::uuid[]) AS version(id) ORDER BY id) ordered`, [ids],
  );
  await client.query(
    "SELECT pg_advisory_xact_lock(hashtextextended('taskcup.release.value:' || $1::uuid::text,0))", [source],
  );
}

export async function requireIdleVersions(client: IssueConnection, ids: readonly string[], sourcesOnly = false) {
  if (!ids.length) return;
  const target = sourcesOnly ? '' : ' OR target_id=ANY($1::uuid[])';
  const busy = await client.query(
    `SELECT 1 FROM release_version_transfers
      WHERE state<>'completed' AND (source_id=ANY($1::uuid[])${target}) LIMIT 1`, [ids],
  );
  if (busy.rowCount) throw versionBusy();
}

export async function findVersion(client: IssueConnection, projectId: string, id: string) {
  const {rows: [row]} = await client.query<VersionRow>(
    `SELECT ${versionColumns} FROM release_versions WHERE project_id=$1 AND id=$2`, [projectId, id],
  );
  if (!row) throw missingVersion();
  return row;
}

export function publishVersion(
  tx: Transaction, actorId: string, version: {id: string; projectId: string}, operation: Operation,
  requestedApproverIds?: string[],
) {
  tx.publish({type: 'releases.changed', payload: {
    projectId: version.projectId, versionId: version.id, actorId, operation,
    ...(requestedApproverIds?.length && {requestedApproverIds}),
  }});
}

export async function ensureVersionName(client: IssueConnection, projectId: string, name: string, exceptId?: string) {
  const duplicate = await client.query(
    'SELECT 1 FROM release_versions WHERE project_id=$1 AND lower(name)=lower($2) AND id IS DISTINCT FROM $3::uuid',
    [projectId, name, exceptId ?? null],
  );
  if (duplicate.rowCount) throw new ApiError(409, 'VERSION_NAME_EXISTS', 'A version with this name already exists');
}

export async function insertVersion(client: IssueConnection, projectId: string, input: CreateVersion, released = false) {
  await ensureVersionName(client, projectId, input.name);
  const {rows: [row]} = await client.query<VersionRow>(
    `INSERT INTO release_versions(project_id,name,description,start_date,release_date,released,position)
     SELECT $1,$2,$3,$4,$5,$6,coalesce(max(position),0)+1 FROM release_versions WHERE project_id=$1
     RETURNING ${versionColumns}`,
    [projectId, input.name, input.description, input.startDate, input.releaseDate, released],
  );
  return row!;
}

export function checkVersionDates(startDate: string | null, releaseDate: string | null) {
  if (startDate && releaseDate && startDate > releaseDate)
    throw new ApiError(400, 'INVALID_INPUT', 'Release date must be on or after the start date');
}
