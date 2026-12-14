import type {Action} from '@taskcup/shared';
import type {AccessService,Transaction} from '../../core';
import {lockNotificationState,publishNotificationChange} from './delivery';

export async function notifyIntegrationAdmins(tx:Transaction,access:AccessService,projectId:string,action:Action,
  notice:'crm.authorization-required'|'incidents.sentry.authorization-required'|'peer-sync.authorization-required') {
  const {client}=tx;
  const admins=await access.projectActionRecipients(action,projectId,client);
  const recipients=admins.map(({id})=>id);
  if (!recipients.length) return;
  await lockNotificationState(tx,recipients);
  await client.query(`
    WITH added AS (
      INSERT INTO notifications(user_id,system_notice,first_event_at,last_event_at)
      SELECT unnest($1::uuid[]),$2,statement_timestamp(),statement_timestamp()
      RETURNING user_id
    )
    UPDATE notification_state s SET unread_count=s.unread_count+1 FROM added WHERE s.user_id=added.user_id`,
  [recipients,notice]);
  publishNotificationChange(tx,recipients);
}
