import {idSchema, type Actor, type Notification} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService, Transaction} from '../../core';
import {lockNotificationState, publishNotificationChange} from './delivery';

const prefix = 'export.ready.';
export const isExportNotice = (notice: string | null) =>
  notice !== null && notice.startsWith(prefix);

function exportJobId(notice: string) {
  const id = idSchema.safeParse(notice.slice(prefix.length));
  return id.success ? id.data : undefined;
}

type ExportNotice = NonNullable<Notification['exportJob']>;

export async function exportNotices(
  access: AccessService, client: Pick<PoolClient, 'query'>, actor: Actor,
  items: readonly {id: string; systemNotice: string | null}[],
) {
  const candidates = items.flatMap(({id, systemNotice}) => {
    const job = systemNotice && isExportNotice(systemNotice) && exportJobId(systemNotice);
    return job ? [{id, job}] : [];
  });
  if (!candidates.length || !await access.can(actor, 'export.jobs', {}, client, 'read'))
    return new Map<string, ExportNotice>();
  const {rows} = await client.query<{id: string}>(
    `SELECT id FROM issue_export_jobs
     WHERE id=ANY($1::uuid[]) AND actor_id=$2 AND state='completed' AND expires_at>statement_timestamp()
       AND ($3::uuid IS NULL OR credential->>'tokenId'=$3::text)`,
    [candidates.map(({job}) => job), actor.id, actor.token?.id ?? null],
  );
  const downloadable = new Set(rows.map(({id}) => id));
  return new Map(candidates.map(({id, job}) => [id, {
    downloadUrl: downloadable.has(job) ? '/api/export/jobs/' + job + '/file' : null,
  }]));
}

export async function notifyExportOwner(tx: Transaction, actorId: string, jobId: string) {
  const recipients = [actorId];
  await lockNotificationState(tx, recipients);
  const result = await tx.client.query(
    `WITH added AS (
       INSERT INTO notifications(user_id,actor_id,system_notice,first_event_at,last_event_at)
       SELECT actor_id,actor_id,$3,statement_timestamp(),statement_timestamp()
       FROM issue_export_jobs j
       WHERE j.actor_id=$1 AND j.id=$2 AND j.state='completed' AND j.expires_at>statement_timestamp()
         AND NOT EXISTS (
           SELECT FROM notifications n WHERE n.user_id=j.actor_id AND n.system_notice=$3
             AND n.last_event_at>=j.updated_at
         )
       RETURNING user_id
     )
     UPDATE notification_state s SET unread_count=s.unread_count+1 FROM added WHERE s.user_id=added.user_id`,
    [actorId, jobId, prefix + jobId],
  );
  if (result.rowCount) publishNotificationChange(tx, recipients);
}
