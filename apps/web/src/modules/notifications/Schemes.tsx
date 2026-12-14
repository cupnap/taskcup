import {useEffect, useRef, useState} from 'react';
import {useOutletContext, useParams} from 'react-router-dom';
import {
  isReleaseNotification, isSprintNotification, notificationKinds, notificationRecipientKinds, notificationRecipientsFor,
  type NotificationCustomEvent, type NotificationKind, type NotificationRuleKind, type NotificationScheme,
  type Project, type ProjectNotificationScheme,
} from '@taskcup/shared';
import {command} from '../../client';
import {useText} from '../../i18n';
import {useSession} from '../../session';
import {Field, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {adminPath, paths, PickEntry, type Named} from '../permissions/controls';
import {CustomEventCatalog, customEventCatalogPath} from './CustomEvents';

const catalogPath = '/notifications/schemes';
type RecipientKind = typeof notificationRecipientKinds[number];

export function ProjectNotifications() {
  const {id} = useParams();
  const {project} = useOutletContext<{project: Project}>();
  const {t} = useText();
  const {user} = useSession();
  const path = '/projects/' + encodeURIComponent(id ?? '') + '/notification-scheme';
  const result = useResource<ProjectNotificationScheme>(path);
  const events = usePages<NotificationCustomEvent>(path + '/custom-events');
  const current = result.data;
  const editable = project.actions.includes('notification.manage');
  if (result.error) return <Notice error={result.error} />;
  if (!current) return <Loading />;
  return (
    <section className="notification-schemes">
      <header className="notification-scheme-header">
        <h2>{t('notifications.schemeTitle')}</h2>
        <p>{t('notifications.schemeSubtitle', {
          name: current.scheme.name,
          status: t(current.customized ? 'notifications.projectRules' : 'notifications.inheritedRules'),
        })}</p>
      </header>
      {editable && user?.actions?.includes('notification.admin') &&
        <AssignScheme key={current.projectVersion} path={path} current={current} refresh={result.refresh} />}
      <SchemeMatrix
        key={current.scheme.id}
        scheme={current.scheme}
        directory={path + '/directory'}
        fields={path + '/fields'}
        customEvents={events.items}
        refresh={result.refresh}
        save={editable ? async (kind, recipients) => {
          await command(path, 'PATCH', {
            schemeId: current.scheme.id, version: current.scheme.version, projectVersion: current.projectVersion,
            rules: {[kind]: recipients},
          });
        } : undefined}
      />
      <Notice error={events.error} />
      {events.hasMore && <div><button type="button" className="text-btn" disabled={events.busy} onClick={events.more}>
        {t('notifications.moreEvents')}
      </button></div>}
    </section>
  );
}

function AssignScheme({path, current, refresh}: {path: string; current: ProjectNotificationScheme; refresh: () => void}) {
  const {t} = useText();
  const catalog = usePages<NotificationScheme>(catalogPath);
  const [selected, select] = useState(current.scheme.id);
  const task = useTask();
  const options = catalog.items.some(({id}) => id === current.scheme.id)
    ? catalog.items : [current.scheme, ...catalog.items];
  return (
    <form className="notification-scheme-actions" onSubmit={(event) => {
      event.preventDefault();
      void task.run(async () => {
        await command(path + '/assignment', 'PUT', {schemeId: selected, projectVersion:current.projectVersion});
        refresh();
      });
    }}>
      <SchemeSelect items={options} value={selected} change={select} />
      {catalog.hasMore && <button className="text-btn" type="button" onClick={catalog.more}>{t('workspace.more')}</button>}
      <button className="btn" disabled={task.busy || (selected === current.scheme.id && !current.customized)}>
        {t(current.customized ? 'notifications.assignReset' : 'notifications.assign')}
      </button>
      <Notice error={task.error || catalog.error} />
    </form>
  );
}

export function SharedNotificationSchemes() {
  const {user} = useSession();
  if (!user?.actions?.includes('notification.admin')) return <Notice error="FORBIDDEN" />;
  return <SharedSchemes />;
}

function SharedSchemes() {
  const {t} = useText();
  const [revision, revise] = useState(0);
  const catalog = usePages<NotificationScheme>(catalogPath, revision);
  const [eventRevision, reviseEvents] = useState(0);
  const [eventQuery, setEventQuery] = useState('');
  const events = usePages<NotificationCustomEvent>(customEventCatalogPath + '?' + new URLSearchParams({q: eventQuery.trim()}), eventRevision);
  const [selected, select] = useState('');
  const [name, rename] = useState('');
  const [saved, setSaved] = useState<NotificationScheme>();
  const task = useTask();
  const items = saved && !catalog.items.some(({id}) => id === saved.id) ? [...catalog.items, saved] : catalog.items;
  const listed = items.find(({id}) => id === selected) ?? items[0];
  const scheme = saved?.id === selected && saved.version > (listed?.version ?? 0) ? saved : listed;
  const refresh = () => revise((value) => value + 1);
  return (
    <section className="notification-schemes">
      <Title title={t('notifications.schemeCatalog')} />
      <CustomEventCatalog catalog={events} query={eventQuery} setQuery={setEventQuery} refresh={() => reviseEvents(value => value + 1)} />
      <div className="notification-scheme-actions">
        <SchemeSelect items={items} value={scheme?.id ?? ''} change={select} />
        {catalog.hasMore && <button type="button" className="text-btn" onClick={catalog.more}>{t('workspace.more')}</button>}
        <form className="notification-scheme-actions" onSubmit={(event) => {
          event.preventDefault();
          if (!scheme) return;
          void task.run(async () => {
            const copy = await command<NotificationScheme>(catalogPath, 'POST', {sourceId: scheme.id, name});
            setSaved(copy);
            select(copy.id);
            rename('');
            refresh();
          }, 'workspace.saved');
        }}>
          <Input label={t('notifications.copyName')} required maxLength={120} value={name} onChange={(e) => rename(e.target.value)} />
          <button className="btn" disabled={task.busy || !name.trim() || !scheme}>
            <Icon name="copy" />{t('notifications.copy')}
          </button>
        </form>
      </div>
      <Notice error={task.error || catalog.error} success={task.success} />
      {!scheme && !catalog.error && <Loading />}
      {scheme && <SchemeMatrix key={scheme.id} scheme={scheme} directory={adminPath} fields={catalogPath + '/fields'}
        customEvents={events.items.filter(event => !event.archived)} refresh={refresh}
        save={async (kind, recipients) => {
          setSaved(await command<NotificationScheme>(catalogPath + '/' + scheme.id, 'PATCH', {
            version: scheme.version, rules: {[kind]: recipients},
          }));
        }} />}
    </section>
  );
}

function SchemeSelect({items, value, change}: {items: NotificationScheme[]; value: string; change: (id: string) => void}) {
  const {t} = useText();
  return (
    <Field label={t('notifications.schemeName')}>
      <select value={value} onChange={(e) => change(e.target.value)} disabled={!items.length}>
        {items.map(({id, name}) => <option key={id} value={id}>{name}</option>)}
      </select>
    </Field>
  );
}

function SchemeMatrix({scheme, directory, fields, customEvents, refresh, save}: {
  scheme: NotificationScheme; directory: string; fields: string; customEvents: NotificationCustomEvent[]; refresh: () => void;
  save?: (kind: NotificationRuleKind, recipients: string[]) => Promise<void>;
}) {
  const {t} = useText();
  const [names, remember] = useState<Record<string, string>>({});
  const [editing, edit] = useState<NotificationRuleKind>();
  const editButtons = useRef(new Map<NotificationRuleKind, HTMLButtonElement>());
  const restoreFocus = useRef<NotificationRuleKind | undefined>(undefined);
  const rows = [
    ...notificationKinds.map(kind => ({kind, recipientKind: kind, label: t(`notifications.event.${kind}`)})),
    ...customEvents.map(event => ({kind: `custom:${event.id}` as const, recipientKind: 'customEvent' as const, label: event.name})),
  ];
  const activeEditor = rows.some(({kind}) => kind === editing) ? editing : undefined;
  useEffect(() => {
    if (activeEditor === undefined && restoreFocus.current) {
      editButtons.current.get(restoreFocus.current)?.focus();
      restoreFocus.current = undefined;
    }
  }, [activeEditor]);
  function recipientLabel(token: string) {
    const kind = token.split(':')[0] as RecipientKind;
    return scheme.recipientNames[token] ?? names[token] ?? t(`notifications.recipient.${kind}`);
  }
  return (
    <div className="table-scroll">
      <table className="notification-scheme-table">
        <thead><tr><th scope="col">{t('notifications.event')}</th><th scope="col">{t('notifications.recipients')}</th></tr></thead>
        <tbody>
          {rows.map(({kind, recipientKind, label}) => {
            const inherited = kind === recipientKind ? scheme.ruleFallbacks?.[recipientKind]
              : scheme.rules[kind] === undefined && scheme.rules.customEvent?.length ? 'customEvent' : undefined;
            const recipients = scheme.rules[inherited ?? kind] ?? [];
            return (
            <tr key={kind}>
              <th scope="row">{label}</th>
              <td>
                {save && activeEditor === kind ? (
                  <SchemeRowEditor
                    kind={recipientKind} initial={recipients} directory={directory} fields={fields} label={recipientLabel}
                    remember={(token, name) => remember((old) => ({...old, [token]: name}))}
                    close={() => {restoreFocus.current = kind; edit(undefined);}} refresh={refresh} save={(recipients) => save(kind, recipients)}
                  />
                ) : (
                  <div className="notification-scheme-cell">
                    <div>
                      <Recipients values={recipients} label={recipientLabel} />
                      {inherited && <span className="notification-no-recipients">
                        {t('notifications.inheritedEventRule', {event:t(`notifications.event.${inherited}`)})}
                      </span>}
                    </div>
                    {save && <button type="button" className="text-btn" disabled={activeEditor !== undefined}
                      ref={button => {if (button) editButtons.current.set(kind, button); else editButtons.current.delete(kind);}}
                      aria-label={t('notifications.editEvent', {event: label})}
                      onClick={() => edit(kind)}>
                      {t('permissions.edit')}
                    </button>}
                  </div>
                )}
              </td>
            </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function SchemeRowEditor({kind, initial, directory, fields, label, remember, close, refresh, save}: {
  kind: NotificationKind; initial: string[]; directory: string; fields: string; label: (value: string) => string;
  remember: (token: string, name: string) => void; close: () => void; refresh: () => void;
  save: (recipients: string[]) => Promise<void>;
}) {
  const {t} = useText();
  const [recipients, change] = useState(initial);
  const task = useTask();
  return (
    <div className="notification-scheme-editor" onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !task.busy) {
        event.preventDefault();
        close();
      }
    }}>
      <RecipientEditor event={kind} directory={directory} fields={fields} values={recipients} label={label} change={change} remember={remember} />
      <div className="notification-scheme-actions">
        <button type="button" className="btn primary" disabled={task.busy} onClick={() => void task.run(async () => {
          await save(recipients);
          close();
          refresh();
        })}>
          {t('workspace.save')}
        </button>
        <button type="button" className="btn" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
      </div>
      {task.error === 'CONFLICT' ? <p role="alert">
        {t('notifications.schemeConflict')}{' '}
        <button type="button" className="text-btn" onClick={() => {close(); refresh();}}>{t('workspace.retry')}</button>
      </p> : <Notice error={task.error} />}
    </div>
  );
}

function Recipients({values, label, remove}: {values: string[]; label: (value: string) => string; remove?: (value: string) => void}) {
  const {t} = useText();
  if (!values.length) return <span className="notification-no-recipients">{t('notifications.nobody')}</span>;
  return (
    <ul className="notification-recipients">
      {values.map((value) => <li key={value}>
        <span>{label(value)}</span>
        {remove && <button type="button" className="icon-btn"
          aria-label={t('notifications.removeRecipient', {name: label(value)})} onClick={() => remove(value)}>
          <Icon name="close" />
        </button>}
      </li>)}
    </ul>
  );
}

function RecipientEditor({event, directory, fields, values, label, change, remember}: {
  event: NotificationKind; directory: string; fields: string; values: string[]; label: (value: string) => string;
  change: (values: string[]) => void; remember: (token: string, name: string) => void;
}) {
  const {t} = useText();
  const [kind, choose] = useState<RecipientKind>(isSprintNotification(event) ? 'boardMembers' : isReleaseNotification(event) ? 'releaseApprovers' : 'watchers');
  const [item, select] = useState<Named>();
  const control = useRef<HTMLSelectElement>(null);
  useEffect(() => {control.current?.focus();}, []);
  const pickerPath = kind === 'role' || kind === 'group' || kind === 'user' ? directory + '/' + paths[kind]
    : kind === 'userField' || kind === 'groupField' ? fields + '/' + kind : undefined;
  const token = pickerPath ? item?.id && kind + ':' + item.id : kind;
  return (
    <>
      <Recipients values={values} label={label} remove={(removed) => change(values.filter((value) => value !== removed))} />
      <div className="notification-scheme-picker">
        <Field label={t('notifications.recipientType')}>
          <select ref={control} value={kind} onChange={(e) => {choose(e.target.value as RecipientKind); select(undefined);}}>
            {notificationRecipientsFor(event).map((kind) => <option key={kind} value={kind}>{t(`notifications.recipient.${kind}`)}</option>)}
          </select>
        </Field>
        {pickerPath && <PickEntry key={kind} path={pickerPath} label={t(`notifications.recipient.${kind}`)}
          value={item?.id ?? ''} onChange={select} initial={item} />}
        <button className="btn" type="button" disabled={!token || values.includes(token)} onClick={() => {
          if (!token) return;
          if (pickerPath && item) remember(token, item.name);
          change([...values, token]);
        }}>
          <Icon name="plus" />{t('notifications.addRecipient')}
        </button>
      </div>
    </>
  );
}
