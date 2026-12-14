import {defaultNotificationPreferences,type NotificationKind,type NotificationPreferences} from '@taskcup/shared';
import {admittedAccount} from '../../core/selectable-people';
import type {notificationTargets} from '../notifications';

export const pushAccountJoins = `
  JOIN users u ON u.id=d.user_id AND ${admittedAccount('u')} AND NOT u.service_account
  JOIN sessions s ON s.id=d.session_id AND s.user_id=u.id
  LEFT JOIN notification_state n ON n.user_id=u.id`;
export const pushAccountLive = 'account_session_live(s) AND session_identity_allowed(s,u)';
export const siteOwnActionsMuted = "(NOT (admin_site_setting('defaults')->>'notifyOwnChanges')::boolean)";

type Targets = NonNullable<Awaited<ReturnType<typeof notificationTargets>>>;
export type RecipientDevice = {
  id:string; ownerId:string; kinds:NotificationKind[]; preferences:Partial<NotificationPreferences>|null;
  siteMuted:boolean;
};

export function preferredPushKind(target:Targets,device:RecipientDevice) {
  const {ownerId,kinds,preferences,siteMuted} = device;
  const recipients = target.recipients.get(ownerId);
  if (!recipients || (ownerId===target.actorId && (preferences?.muteOwnActions??siteMuted))) return;
  const enabled = target.changes.filter(({kind}) => kinds.includes(kind) && recipients.has(kind) &&
    (preferences?.events?.[kind]??defaultNotificationPreferences.events[kind]));
  return enabled.find(({kind}) => kind==='mentioned')?.kind ?? enabled[0]?.kind;
}
