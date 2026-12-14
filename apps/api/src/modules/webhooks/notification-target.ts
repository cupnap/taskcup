import type {Actor, WebhookObject} from '@taskcup/shared';
import type {PoolClient} from 'pg';
import type {AccessService} from '../../core';
import type {PublicEventReference} from './payload';

type MailTemplate = Extract<WebhookObject, {kind: 'mail-template'}>;
type NotificationScheme = Extract<WebhookObject, {kind: 'notification-scheme'}>;
type NotificationEvent = Extract<WebhookObject, {kind: 'notification-event'}>;
type IssueObject = Extract<WebhookObject, {kind: 'issue'}>;
export type NotificationTarget = {
  kind?:MailTemplate['templateKind']; language?:MailTemplate['language']; configured?:boolean; templateEvent?:MailTemplate['event']; eventId?:string;
};

export function attachNotificationEvents(job: PublicEventReference, issues: ReadonlyMap<string, IssueObject>) {
  if (job.event_type !== 'notification.event.emitted') return;
  for (const {issueId,eventId} of job.targets) {
    const issue = issueId && issues.get(issueId);
    if (issue && eventId && !issue.notificationEventIds?.includes(eventId)) (issue.notificationEventIds ??= []).push(eventId);
  }
}

export async function notificationObjects(access: AccessService, client: PoolClient, actor: Actor,
  job: PublicEventReference): Promise<WebhookObject[] | undefined> {
  if (job.event_type === 'mail.template.changed' || job.event_type === 'mail.project-template.changed') {
    const projectId = job.project_id;
    if (job.event_type === 'mail.project-template.changed' && (!projectId ||
      !await access.can(actor,'project.view',{projectId},client,'read') ||
      !await access.can(actor,'mail.manage',{projectId},client,'read'))) return [];
    return job.targets.flatMap<MailTemplate>(({kind:templateKind,language,version,configured,templateEvent:event}) =>
      templateKind && language && version && configured !== undefined
        ? [{kind:'mail-template',templateKind,language,version,configured,...(event && {event}),...(projectId && {projectId})}]
        : []);
  }
  if (job.event_type === 'notification.event.changed')
    return job.targets.flatMap<NotificationEvent>(({eventId:id,operation}) =>
      id && (operation === 'created' || operation === 'updated' || operation === 'archived' || operation === 'restored')
        ? [{kind:'notification-event',id,operation}] : []);
  if (job.event_type === 'notification.scheme.changed') {
    const projectId = job.project_id;
    if (projectId ? !await access.can(actor,'project.view',{projectId},client,'read') ||
        !await access.can(actor,'notification.manage',{projectId},client,'read') :
      !await access.can(actor,'notification.admin',{},client,'read')) return [];
    return job.targets.flatMap<NotificationScheme>(({schemeId:id,operation}) =>
      id && (operation === 'copied' || operation === 'updated' || operation === 'assigned' || operation === 'customized')
        ? [{kind:'notification-scheme',id,operation,...(projectId && {projectId})}] : []);
  }
}
