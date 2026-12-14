import { useMemo, useState } from 'react';
import { useOutletContext } from 'react-router-dom';
import type { MailHandlerLog, MailHandlerOptions, MailHandlerView, Page, Project } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Badge, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { HandlerForm } from './HandlerForm';

export function MailHandlers() {
  const {project, base} = useOutletContext<{project: Project; base: string}>();
  return <Handlers key={project.id} path={base + '/mail/handlers'} editable={project.actions.includes('mail.manage')} />;
}

function Handlers({path, editable}: {path: string; editable: boolean}) {
  const {t, locale} = useText();
  const port = new Intl.NumberFormat(locale, {useGrouping: false});
  const [version, setVersion] = useState(0);
  const [editing, setEditing] = useState<MailHandlerView | null>();
  const [selection, setSelection] = useState<MailHandlerView>();
  const listing = usePages<MailHandlerView>(path, version);
  const options = useResource<MailHandlerOptions>(editing !== undefined ? path + '/options' : null);
  const active = listing.items.find(item => item.id === selection?.id) ?? selection;
  const deletion = useTask();

  function remove(handler: MailHandlerView) {
    if (!window.confirm(t('mail.removeConfirm', {address: handler.address}))) return;
    void deletion.run(async () => {
      await command(path + '/' + handler.id, 'DELETE');
      if (editing?.id === handler.id) setEditing(undefined);
      if (selection?.id === handler.id) setSelection(undefined);
      setVersion(previous => previous + 1);
    }, 'workspace.saved');
  }

  function openLog(handler: MailHandlerView) {
    setSelection(handler);
  }

  return <section className="mail-project" aria-labelledby="mail-handlers-title">
    <div className="mail-panel-heading">
      <div><h2 id="mail-handlers-title">{t('mail.handlers')}</h2><p>{t('mail.handlerHelp')}</p></div>
      {editable && editing === undefined && <button type="button" className="btn primary" onClick={() => setEditing(null)}>
        <Icon name="plus" />{t('mail.newHandler')}
      </button>}
    </div>
    <Notice error={listing.error} />
    <Notice {...deletion} />
    {listing.error && <div><button type="button" className="btn" onClick={() => setVersion(previous => previous + 1)}>
      {t('workspace.retry')}
    </button></div>}
    {!listing.loaded && !listing.error && <Loading />}
    {listing.loaded && !listing.items.length && editing === undefined && <div className="panel mail-empty">
      <Icon name="mail" /><p>{t('mail.noHandlers')}</p>
    </div>}
    {listing.items.length > 0 && <ul className="mail-handler-list panel">
      {listing.items.map(handler => <li key={handler.id}>
        <div className="mail-handler-account">
          <span className="mail-handler-icon"><Icon name="mail" /></span>
          <div><strong>{handler.address}</strong><small>{t('mail.mailboxDetails', {host: handler.host, port: port.format(handler.port), folder: handler.folder})}</small></div>
        </div>
        <Badge variant={handler.enabled ? 'live' : 'neutral'} text={t(handler.enabled ? 'mail.active' : 'mail.inactive')} />
        <div className="button-row">
          <button className="btn" type="button" aria-pressed={active?.id === handler.id} onClick={() => openLog(handler)}>
            {t('mail.logs')}
          </button>
          {editable && <>
            <button className="btn" type="button" onClick={() => setEditing(handler)}>{t('mail.edit')}</button>
            <button className="text-btn danger mail-remove" type="button" disabled={deletion.busy} onClick={() => remove(handler)}>
              {t('mail.remove')}
            </button>
          </>}
        </div>
      </li>)}
    </ul>}
    {listing.hasMore && <div><button className="btn" type="button" disabled={listing.busy} onClick={listing.more}>
      {t('workspace.more')}
    </button></div>}
    {editing !== undefined && (options.data ? <HandlerForm key={editing?.id ?? 'new'} path={path} options={options.data}
      handler={editing ?? undefined} onCancel={() => setEditing(undefined)} onSaved={handler => {
        setEditing(undefined);
        openLog(handler);
        setVersion(previous => previous + 1);
      }} /> : options.error ? <div className="panel">
        <Notice error={options.error} />
        <div className="button-row">
          <button className="btn" type="button" onClick={options.refresh}>{t('workspace.retry')}</button>
          <button className="btn" type="button" onClick={() => setEditing(undefined)}>{t('workspace.cancel')}</button>
        </div>
      </div> : <Loading />)}
    {active && <HandlerJournal key={active.id} path={path + '/' + active.id} address={active.address}
      requireAuthentication={active.requireAuthentication} editable={editable} />}
  </section>;
}

function HandlerJournal({path, address, editable, requireAuthentication}: {
  path: string; address: string; editable: boolean; requireAuthentication: boolean;
}) {
  const {t, lookup, date} = useText();
  const [version, setVersion] = useState(0);
  const [checkId, setCheckId] = useState<string>();
  const [checkUntil, setCheckUntil] = useState(0);
  const polling = useMemo(() => checkId ? {
    interval: 2000,
    until: (page: Page<MailHandlerLog> | undefined) =>
      Date.now() >= checkUntil || !!page?.items.some(item => item.id === checkId),
  } : undefined, [checkId,checkUntil]);
  const log = usePages<MailHandlerLog>(path + '/log', version, {polling});
  const checkTask = useTask();
  const checkResult = checkId ? log.items.find(item => item.id === checkId) : undefined;
  const activeCheck = !!checkId && !checkResult && Date.now() < checkUntil;
  const refresh = () => setVersion(previous => previous + 1);

  return <section className="panel mail-panel" aria-labelledby="mail-handler-journal-title">
    <div className="mail-panel-heading">
      <div><h3 id="mail-handler-journal-title">{t('mail.logs')}</h3><p>{address}</p></div>
      <div className="button-row">
        {editable && <button type="button" className="btn" disabled={checkTask.busy || activeCheck} onClick={() => {
          void checkTask.run(async () => {
            const check = await command<{id: string}>(path + '/check', 'POST', {});
            setCheckId(check.id);
            setCheckUntil(Date.now() + 90_000);
            refresh();
          });
        }}>{t('mail.check')}</button>}
        <button type="button" className="btn" onClick={refresh}>{t('mail.refreshLog')}</button>
      </div>
    </div>
    {!requireAuthentication && <p className="mail-warning">{t('mail.unverifiedWarning')}</p>}
    <Notice error={checkTask.error ?? log.error} success={activeCheck ? 'mail.checkQueued' : undefined} />
    {!log.loaded && !log.error && <Loading />}
    {log.loaded && !log.items.length && <p className="mail-panel-note">{t('mail.noLogs')}</p>}
    {log.items.length > 0 && <div className="table-panel mail-log">
      <table>
        <thead><tr><th>{t('mail.logDate')}</th><th>{t('mail.logResult')}</th><th>{t('mail.logReason')}</th></tr></thead>
        <tbody>{log.items.map(item => <tr key={item.id}>
          <td><time dateTime={item.at}>{date(item.at)}</time></td>
          <td><Badge variant={item.status === 'success' ? 'live' : 'neutral'} text={t(`mail.logStatus.${item.status}`)} /></td>
          <td>{lookup('mail.log.' + item.code) ?? t(item.kind === 'message' ? 'mail.logKindMessage' : 'mail.logKindConnection')}
            {item.senderAuthenticated === false && <div className="mail-auth-label">{t('mail.senderUnverified')}</div>}</td>
        </tr>)}</tbody>
      </table>
    </div>}
    {log.hasMore && <div><button className="btn" type="button" disabled={log.busy || activeCheck} onClick={log.more}>
      {t('workspace.more')}
    </button></div>}
  </section>;
}
