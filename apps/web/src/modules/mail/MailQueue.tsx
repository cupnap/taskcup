import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { mailQueueFilterSchema, mailQueueStateSchema, type MailQueueItem, type MailQueueStatus } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, EmptyState, Field, Loading, Notice, Title } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { issuePage } from '../issues/api';

const endpoint = '/admin/mail/queue';

export function MailNavigation({active = 'settings'}: {active?: 'settings'|'queue'|'templates'}) {
  const {t} = useText();
  return <nav className="mail-nav" aria-label={t('mail.title')}>
    <Link to="/admin/mail" aria-current={active === 'settings' ? 'page' : undefined}>{t('mail.settings')}</Link>
    <Link to={endpoint} aria-current={active === 'queue' ? 'page' : undefined}>{t('mail.queue')}</Link>
    <Link to="/admin/mail/templates" aria-current={active === 'templates' ? 'page' : undefined}>{t('mail.templates')}</Link>
  </nav>;
}

export function MailQueueSummary({status, linked = true}: {status: MailQueueStatus; linked?: boolean}) {
  const {t,date,number} = useText();
  const count = t('mail.failedCount', {count:number(status.failed)});
  return <div className="mail-queue-summary">
    {linked ? <Link to={endpoint + '?state=errors'}>{count}</Link> : <span>{count}</span>}
    {status.smtpError && <p role="status">
      {t(`mail.deliveryError.${status.smtpError}`)} {status.retryAt && t('mail.retryAt', {at:date(status.retryAt)})}
    </p>}
  </div>;
}

export function MailQueue() {
  const {t,date,number} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('mail.admin');
  const [search,setSearch] = useSearchParams();
  const parsed = mailQueueFilterSchema.safeParse(search.get('state'));
  const state = parsed.success ? parsed.data : '';
  const [version,setVersion] = useState(0);
  const [retried,setRetried] = useState<number>();
  const list = usePages<MailQueueItem>(allowed ? endpoint + (state ? '?state=' + state : '') : null,version);
  const status = useResource<MailQueueStatus>(allowed ? endpoint + '/status' : null);
  const smtp = useResource<{settings:unknown}>(allowed ? '/admin/mail/smtp' : null);
  const task = useTask();
  const refresh = () => {
    setVersion(current => current + 1);
    status.refresh();
  };
  function retry(item?: MailQueueItem) {
    const allowDuplicate = item?.state === 'uncertain';
    if (allowDuplicate && !window.confirm(t('mail.duplicateWarning'))) return;
    setRetried(undefined);
    void task.run(async () => {
      const result = await command<{retried:number}>(endpoint + (item ? '/' + item.id : '') + '/retry',
        'POST', {allowDuplicate});
      setRetried(result.retried);
      refresh();
    });
  }
  const canRetry = !!smtp.data?.settings && !task.busy;
  return <>
    <Title title={t('mail.title')} />
    {allowed ? <>
      <MailNavigation active="queue" />
      <section className="panel mail-panel mail-queue" aria-labelledby="mail-queue-title">
        <div className="mail-panel-heading">
          <div><h2 id="mail-queue-title">{t('mail.queue')}</h2>
            {status.data && <MailQueueSummary status={status.data} linked={false} />}
          </div>
          <div className="button-row">
            <button type="button" className="btn" onClick={refresh}>{t('mail.refreshQueue')}</button>
            <button type="button" className="btn" disabled={!canRetry || !status.data?.failed}
              onClick={() => retry()}>{t('mail.retryFailed')}</button>
          </div>
        </div>
        <Field label={t('mail.queueFilter')}>
          <select value={state} onChange={event => {
            const value = event.target.value;
            setSearch(value ? {state:value} : {});
          }}>
            <option value="">{t('mail.allStates')}</option>
            <option value="errors">{t('mail.queueErrors')}</option>
            {mailQueueStateSchema.options.map(value => <option key={value} value={value}>{t(`mail.queueState.${value}`)}</option>)}
          </select>
        </Field>
        <Notice error={task.error ?? list.error ?? status.error ?? smtp.error} />
        {retried !== undefined && <p className="notice success" role="status">{t('mail.retryResult',{count:number(retried)})}</p>}
        {!list.loaded && !list.error && <Loading />}
        {list.loaded && !list.items.length && <EmptyState icon="mail" title={t('mail.queueEmpty')} hint={t('mail.queueEmptyHelp')} />}
        {list.items.length > 0 && <div className="table-panel">
          <table className="mail-queue-table">
            <thead><tr>{(['recipient','message','state','attempts','lastError','time','action'] as const)
              .map(column => <th key={column} scope="col">{t(`mail.queueColumn.${column}`)}</th>)}</tr></thead>
            <tbody>{list.items.map(item => <tr key={item.id}>
              <td data-label={t('mail.queueColumn.recipient')}>{item.recipient}</td>
              <td data-label={t('mail.queueColumn.message')}>{item.issueKey
                ? <Link to={issuePage(item.issueKey)}>{item.issueKey}</Link> : t(`mail.queueKind.${item.kind}`)}</td>
              <td data-label={t('mail.queueColumn.state')}>
                <Badge variant={item.state === 'sent' ? 'live' : 'neutral'} text={t(`mail.queueState.${item.state}`)} />
              </td>
              <td data-label={t('mail.queueColumn.attempts')}>{number(item.attempts)}</td>
              <td data-label={t('mail.queueColumn.lastError')}>{item.lastError ? t(`mail.deliveryError.${item.lastError}`) : null}</td>
              <td data-label={t('mail.queueColumn.time')}><time dateTime={item.createdAt}>{date(item.createdAt)}</time></td>
              <td data-label={t('mail.queueColumn.action')}>{['failed','uncertain','retry'].includes(item.state) &&
                <button type="button" className="btn" disabled={!canRetry} onClick={() => retry(item)}>{t('workspace.retry')}</button>}
              </td>
            </tr>)}</tbody>
          </table>
        </div>}
        {list.hasMore && <div><button type="button" className="btn" disabled={list.busy} onClick={list.more}>
          {t('workspace.more')}</button></div>}
      </section>
    </> : <Notice error="FORBIDDEN" />}
  </>;
}
