import {useEffect, useId, useRef, useState} from 'react';
import {notificationCustomEventCreateSchema, notificationCustomEventPatchSchema, type NotificationCustomEvent} from '@taskcup/shared';
import {send} from '../../client';
import {useText} from '../../i18n';
import {Field, Input, Loading, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';

export const customEventCatalogPath = '/notifications/custom-events';

type Catalog = {
  items: NotificationCustomEvent[];
  loaded: boolean;
  busy: boolean;
  error?: string;
  hasMore: boolean;
  more: () => void;
};

export function CustomEventCatalog({catalog, refresh, query, setQuery}: {
  catalog: Catalog; refresh: () => void; query: string; setQuery: (value: string) => void;
}) {
  const {t} = useText();
  const heading = useId();
  const create = useRef<HTMLButtonElement>(null);
  const [editing, edit] = useState<NotificationCustomEvent | 'create'>();
  const task = useTask();
  function close() {
    edit(undefined);
    requestAnimationFrame(() => create.current?.focus());
  }

  function save(draft: {name: string; description: string}) {
    void task.run(async () => {
      if (!editing) return;
      if (editing === 'create') await send(customEventCatalogPath, 'POST', notificationCustomEventCreateSchema, draft);
      else await send(customEventCatalogPath + '/' + editing.id, 'PATCH', notificationCustomEventPatchSchema, {...draft, version: editing.version});
      close();
      refresh();
    }, 'workspace.saved');
  }

  function toggle(event: NotificationCustomEvent) {
    void task.run(async () => {
      await send(customEventCatalogPath + '/' + event.id, 'PATCH', notificationCustomEventPatchSchema, {version: event.version, archived: !event.archived});
      refresh();
      requestAnimationFrame(() => create.current?.focus());
    }, 'workspace.saved');
  }

  return <section className="notification-custom-events" aria-labelledby={heading}>
    <header className="notification-custom-header">
      <h2 id={heading}>{t('notifications.customEvents')}</h2>
      <button type="button" className="btn" ref={create} disabled={editing !== undefined || task.busy}
        onClick={() => {task.clear(); edit('create');}}>
        <Icon name="plus" />{t('notifications.createEvent')}
      </button>
    </header>
    <Input label={t('notifications.findEvent')} type="search" maxLength={120} value={query} disabled={editing !== undefined || task.busy}
      onChange={event => {task.clear(); setQuery(event.target.value);}} />
    {editing && <CustomEventEditor event={editing === 'create' ? undefined : editing} save={save} busy={task.busy}
      close={() => {task.clear(); close();}} />}
    {task.error === 'CONFLICT' ? <p role="alert">
      {t('notifications.eventConflict')}{' '}
      <button type="button" className="text-btn" onClick={() => {task.clear(); close(); refresh();}}>{t('workspace.retry')}</button>
    </p> : <Notice error={task.error || catalog.error} success={task.success} />}
    {!catalog.loaded && !catalog.error && <Loading />}
    {catalog.loaded && catalog.items.length === 0 && <p className="notification-no-recipients">
      {t(query.trim() ? 'notifications.eventSearchEmpty' : 'notifications.noCustomEvents')}
    </p>}
    {catalog.items.length > 0 && <ul className="notification-custom-list">
      {catalog.items.map(event => <li key={event.id}>
        <div>
          <strong>{event.name}</strong>
          {event.archived && <span className="badge neutral">{t('notifications.archivedEvent')}</span>}
          {event.description && <p>{event.description}</p>}
        </div>
        <div className="notification-custom-actions">
          <button type="button" className="text-btn" disabled={editing !== undefined || task.busy}
            onClick={() => {task.clear(); edit(event);}}>{t('permissions.edit')}</button>
          <button type="button" className="text-btn" disabled={editing !== undefined || task.busy}
            onClick={() => toggle(event)}>{t(event.archived ? 'notifications.restoreEvent' : 'notifications.archiveEvent')}</button>
        </div>
      </li>)}
    </ul>}
    {catalog.hasMore && <button type="button" className="text-btn" disabled={catalog.busy} onClick={catalog.more}>{t('workspace.more')}</button>}
  </section>;
}

function CustomEventEditor({event, save, close, busy}: {
  event?: NotificationCustomEvent;
  save: (draft: {name: string; description: string}) => void;
  close: () => void;
  busy: boolean;
}) {
  const {t} = useText();
  const [name, setName] = useState(event?.name ?? '');
  const [description, setDescription] = useState(event?.description ?? '');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {input.current?.focus();}, []);
  return <form className="notification-custom-editor" aria-label={t(event ? 'notifications.editCustomEvent' : 'notifications.createEvent')}
    onSubmit={submit => {
      submit.preventDefault();
      if (!busy && name.trim()) save({name, description});
    }}>
    <Field label={t('notifications.eventName')}>
      <input ref={input} required maxLength={120} value={name} onChange={e => setName(e.target.value)} disabled={busy} />
    </Field>
    <Field label={t('notifications.eventDescription')}>
      <textarea maxLength={2000} rows={3} value={description} onChange={e => setDescription(e.target.value)} disabled={busy} />
    </Field>
    <div className="notification-custom-actions">
      <button className="btn primary" disabled={busy || !name.trim()}>{t('workspace.save')}</button>
      <button className="btn" type="button" disabled={busy} onClick={close}>{t('workspace.cancel')}</button>
    </div>
  </form>;
}
