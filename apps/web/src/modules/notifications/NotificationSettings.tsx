import { useId, useState } from 'react';
import { notificationKinds, notificationPreferencesSchema, type NotificationPreferences } from '@taskcup/shared';
import { send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { MailPreferencesSection } from '../mail/MailPreferences';
import { PushPreferencesSection } from './PushPreferences';

export function NotificationSettings() {
  const {user} = useSession();
  return user ? <div key={user.id} className="notification-channel-settings">
    <Settings />
    {user.actions?.includes('push.view') && <PushPreferencesSection userId={user.id} canManage={user.actions.includes('push.manage')}/>}
    <MailPreferencesSection />
  </div> : null;
}

function Settings() {
  const {t} = useText();
  const id = useId();
  const resource = useResource<NotificationPreferences>('/notifications/preferences');
  return (
    <section className="panel" aria-labelledby={id}>
      <h2 id={id}>{t('notifications.title')}</h2>
      {resource.data ? <PreferencesForm initial={resource.data} /> : resource.error ? <>
        <Notice error={resource.error} />
        <button type="button" className="text-btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
      </> : <Loading />}
    </section>
  );
}

function PreferencesForm({initial}: {initial: NotificationPreferences}) {
  const {t} = useText();
  const [draft, setDraft] = useState(initial);
  const task = useTask();
  return (
    <form className="stack notification-preferences" onSubmit={(event) => {
      event.preventDefault();
      void task.run(async () => {
        const saved = await send<NotificationPreferences>(
          '/notifications/preferences', 'PUT', notificationPreferencesSchema, draft,
        );
        setDraft(saved);
      }, 'workspace.saved');
    }}>
      <fieldset disabled={task.busy}>
        <legend>{t('notifications.events')}</legend>
        <div className="notification-event-settings">
          {notificationKinds.map((kind) => (
            <label key={kind}>
              <input type="checkbox" checked={draft.events[kind]} onChange={(event) => {
                const checked = event.target.checked;
                setDraft((previous) => ({...previous, events: {...previous.events, [kind]: checked}}));
              }} />
              {t(kind === 'commented' ? 'notifications.commentActivity' : `notifications.event.${kind}`)}
            </label>
          ))}
        </div>
      </fieldset>
      <label>
        <input type="checkbox" checked={draft.muteOwnActions} disabled={task.busy} onChange={(event) => {
          const checked = event.target.checked;
          setDraft((previous) => ({...previous, muteOwnActions: checked}));
        }} />
        {t('notifications.muteOwnActions')}
      </label>
      <Notice {...task} />
      <div><button type="submit" className="btn primary" disabled={task.busy}>{t('workspace.save')}</button></div>
    </form>
  );
}
