import {randomUUID} from 'node:crypto';
import {Inject, Injectable} from '@nestjs/common';
import type {Actor} from '@taskcup/shared';
import {AccessService, ApiError, Database, type Transaction} from '../../core';
import {Retention} from '../../core/retention';
import {positiveSetting, requireLiveMutationToken} from '../../core/token-admission';
import {IssueHierarchy, IssueReader} from '../issues';
import {lockNotificationState, publishNotificationChange} from '../notifications';
import {scrubPurgedIssueWebhookBodies} from '../webhooks';

@Injectable()
export class IssueTrashRetention extends Retention {
  private readonly days = positiveSetting('ISSUE_TRASH_RETENTION_DAYS',60);

  constructor(
    @Inject(Database) private readonly db: Database,
    @Inject(AccessService) private readonly access: AccessService,
    @Inject(IssueHierarchy) private readonly hierarchy: IssueHierarchy,
    @Inject(IssueReader) private readonly reader: IssueReader,
  ) { super(); }

  purge() {
    return this.db.transaction(async tx => {
      const {rows} = await tx.client.query<{id: string}>(
        `SELECT id FROM issues WHERE deleted_at < statement_timestamp()-$1*interval '1 day'
         AND (trash_root IS NULL OR trash_root=id) ORDER BY deleted_at,id LIMIT 1000 FOR UPDATE SKIP LOCKED`,
        [this.days],
      );
      await this.remove(tx,rows.map(({id}) => id));
      return rows.length;
    });
  }

  purgeNow(actor: Actor, projectId: string, key: string) {
    return this.db.transaction(async tx => {
      const {client} = tx;
      await this.access.lockPermissionChanges(client,'shared');
      await this.hierarchy.lockProject(client,projectId);
      const issue = await this.reader.find(actor,{key},client,true,true);
      if (issue.projectId !== projectId || !(await client.query(
        'SELECT id FROM issues WHERE id=$1 AND deleted_at IS NOT NULL',[issue.id],
      )).rowCount) throw new ApiError(404,'NOT_FOUND','Issue not found');
      await this.access.requireProject(actor,'issue-ops.trash.purge',projectId,client,issue.id,'write',true);
      await requireLiveMutationToken(client,actor,projectId);
      await this.remove(tx,[issue.id]);
    });
  }

  private async remove(tx: Transaction, roots: string[]) {
    if (!roots.length) return;
    const {client} = tx;
    const {rows} = await client.query<{id: string}>(
      `SELECT id FROM issues WHERE deleted_at IS NOT NULL AND (id=ANY($1::uuid[]) OR trash_root=ANY($1::uuid[]))
       ORDER BY id FOR UPDATE`,[roots],
    );
    const ids = rows.map(({id}) => id);
    await purgeIssueRows(tx,ids,'issue');
  }
}

export async function purgeIssueRows(tx: Transaction, ids: readonly string[], scope: 'issue' | 'project') {
  if (!ids.length) return;
  const {client} = tx;
  const batchId = randomUUID();
  const attachments = await client.query(
    `INSERT INTO issue_ops_attachment_cleanup(attachment_id,blob_id,purge_batch_id)
     SELECT id,coalesce(blob_id,id),$2 FROM issue_attachments WHERE issue_id=ANY($1::uuid[]) OR held_issue_id=ANY($1::uuid[])`,
    [ids,batchId],
  );
  // Children deleted independently may still point to a parent that expires first.
  await client.query(`UPDATE issues SET parent_id=NULL WHERE parent_id=ANY($1::uuid[])
    AND NOT (id=ANY($1::uuid[]))`,[ids]);
  await scrubPurgedIssueWebhookBodies(tx,ids);
  await removeNotifications(tx,ids);
  await client.query('DELETE FROM mail_delivery WHERE issue_id=ANY($1::uuid[])',[ids]);
  // An individual issue's audit trail expires on the journal's own schedule.
  if (scope === 'project') await client.query('DELETE FROM audit_entries WHERE object_id=ANY($1::uuid[])',[ids]);
  await client.query('DELETE FROM issues WHERE id=ANY($1::uuid[])',[ids]);
  if (attachments.rowCount) tx.publish({type:'issue-ops.trash.purged',payload:{batchId}});
}

async function removeNotifications(tx: Transaction, ids: readonly string[]) {
  const {client} = tx;
  const {rows: users} = await client.query<{user_id: string}>(
    'SELECT DISTINCT user_id FROM notifications WHERE issue_id=ANY($1::uuid[])',[ids],
  );
  if (!users.length) return;
  await lockNotificationState(tx,users.map(({user_id}) => user_id));
  const {rows} = await client.query<{user_id: string}>(
    `WITH removed AS (
       DELETE FROM notifications WHERE issue_id=ANY($1::uuid[]) RETURNING user_id,read_at
     ), unread AS (
       SELECT user_id,count(*)::int AS count FROM removed WHERE read_at IS NULL GROUP BY user_id
     ) UPDATE notification_state s SET unread_count=s.unread_count-u.count FROM unread u
     WHERE s.user_id=u.user_id RETURNING s.user_id`,[ids],
  );
  publishNotificationChange(tx,rows.map(({user_id}) => user_id));
}
