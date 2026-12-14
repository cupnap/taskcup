import {systemDirectoryWebhookAction,webhookEventSchema,type Action} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import type {JournalReaders} from './journal-access';

type Connection = Pick<PoolClient,'query'>;

export async function allReadersAllowed(access: AccessService, readers: JournalReaders, action: Action, db: Connection) {
  for (const actor of readers) if (!await access.can(actor,action,{},db,'read')) return false;
  return true;
}

export async function journalDirectoryAccess(access: AccessService, readers: JournalReaders, params: unknown[], db: Connection) {
  const readerIds = '$' + params.push(readers.map(actor=>actor.id));
  const systemActor = `EXISTS (SELECT FROM webhook_subscriptions s WHERE s.id=d.subscription_id
    AND s.project_id IS NULL AND s.actor_id=ANY(${readerIds}::uuid[]))`;
  const directoryReaders = new Map<Action, boolean>();
  const directoryEvents: string[] = [];
  for (const event of webhookEventSchema.options) {
    const action = systemDirectoryWebhookAction(event);
    if (!action) continue;
    if (!directoryReaders.has(action)) {
      directoryReaders.set(action, await allReadersAllowed(access,readers,action,db));
    }
    const key = '$' + params.push(event);
    const permitted = '$' + params.push(directoryReaders.get(action));
    directoryEvents.push(`WHEN d.event_type=${key} THEN d.project_id IS NULL AND ${permitted}::boolean AND ${systemActor}`);
  }
  return {readerIds,systemActor,directoryEvents};
}

export async function notificationJournalCases(project: string, projectMail: string, notificationSchemes: string,
  systemActor: string, global: (action: Action) => Promise<string>) {
  const mailAllowed = await global('mail.admin');
  const notificationsAllowed = await global('notification.admin');
  return `WHEN d.event_type='mail.project-template.changed' THEN ${project} AND ${projectMail}
    WHEN d.event_type='mail.template.changed' THEN d.project_id IS NULL AND ${mailAllowed}::boolean AND ${systemActor}
    WHEN d.event_type='notification.event.changed' THEN d.project_id IS NULL AND ${notificationsAllowed}::boolean AND ${systemActor}
    WHEN d.event_type='notification.scheme.changed' THEN CASE WHEN d.project_id IS NULL
      THEN ${notificationsAllowed}::boolean AND ${systemActor} ELSE ${project} AND ${notificationSchemes} END`;
}
