import type { Pool } from 'pg';
import { wakeWorkOnCommit } from '../../core';
import type { SecretKeys } from '../secrets';

export const attachmentRotationWork = 'issues.attachment-rotation';

export async function attachmentKeyStatus(pool: Pool, keys: SecretKeys) {
  const {rows: [counts]} = await pool.query<{
    filesOnOldKeys: number; thumbnailsOnOldKeys: number; unverified: number; missingKeys: number; retiredOnOldKeys: number;
  }>(
    `SELECT
       count(*) FILTER (WHERE key_id IS NOT NULL AND key_id<>$1)::int AS "filesOnOldKeys",
       count(*) FILTER (WHERE thumbnail_key_id IS NOT NULL AND thumbnail_key_id NOT IN ('',$1))::int AS "thumbnailsOnOldKeys",
       count(*) FILTER (WHERE (sealed AND key_id IS NULL) OR (thumbnail_done AND thumbnail_key_id IS NULL))::int AS unverified,
       count(*) FILTER (WHERE NOT (key_id=ANY($2::text[])) OR
         (thumbnail_key_id<>'' AND NOT (thumbnail_key_id=ANY($2::text[]))))::int +
       (SELECT count(*)::int FROM issue_attachment_s3_retired_objects WHERE NOT (key_id=ANY($2::text[]))) AS "missingKeys",
       (SELECT count(*)::int FROM issue_attachment_s3_retired_objects WHERE key_id<>$1) AS "retiredOnOldKeys"
     FROM issue_attachments`, [keys.active, keys.versions],
  );
  return counts!;
}

export async function requestAttachmentRotation(pool: Pool, keys: SecretKeys) {
  const {rowCount} = await pool.query(
    'UPDATE issue_attachment_settings SET rotation_target=$1 WHERE singleton AND rotation_target IS DISTINCT FROM $1', [keys.active],
  );
  if (rowCount) wakeWorkOnCommit(pool,attachmentRotationWork);
}
