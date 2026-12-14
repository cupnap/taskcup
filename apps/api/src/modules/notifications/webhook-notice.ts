import type { Notification } from '@taskcup/shared';
import type { Transaction } from '../../core';
import { lockNotificationState, publishNotificationChange } from './delivery';

export async function notifyWebhookOwner(
  tx: Transaction, userId: string, subscriptionId: string, reason: NonNullable<Notification['webhook']>['reason'],
) {
  const recipients = [userId];
  await lockNotificationState(tx, recipients);
  await tx.client.query(
    `INSERT INTO notifications(user_id,actor_id,webhook_id,webhook_reason,first_event_at,last_event_at)
     VALUES($1,$1,$2,$3,statement_timestamp(),statement_timestamp())`, [userId,subscriptionId,reason],
  );
  await tx.client.query('UPDATE notification_state SET unread_count=unread_count+1 WHERE user_id=$1', [userId]);
  publishNotificationChange(tx, recipients);
}
