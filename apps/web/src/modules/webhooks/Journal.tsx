import { useRef, useState, type FormEvent } from 'react';
import { webhookDeliveryStatusSchema, type WebhookAttempt, type WebhookDelivery, type WebhookDeliveryDetail } from '@taskcup/shared';
import { command } from '../../client';
import { useText } from '../../i18n';
import { Badge, Field, Input, Loading, Notice } from '../../ui/components';
import { usePages, useResource, useTask } from '../../ui/hooks';
import { Icon } from '../../ui/icon';
import { auditDateFormat } from '../integrations/audit-date';
import { WebhookDialog } from './dialog';
import { readTextField } from './form-data';

const badgeVariants: Partial<Record<WebhookDelivery['status'], string>> = {
  delivered:'live', failed:'webhook-danger', retry:'webhook-warning', running:'live',
};
const completed = new Set<WebhookDelivery['status']>(['delivered','failed','cancelled','skipped']);

export function Journal({path, revision, deliveryId, onRefresh, open, canWrite, enabled}: {
  path: string; revision: number; deliveryId: string | null; onRefresh: () => void; open: (id: string | null) => void;
  canWrite: boolean; enabled: boolean;
}) {
  const {t, date, number, lookup, locale, regionalFormats} = useText();
  const base = path + '/deliveries';
  const [filters, setFilters] = useState('');
  const deliveries = usePages<WebhookDelivery>(base + filters, revision);
  const [dateError, setDateError] = useState<'from' | 'to' | 'range'>();
  const dateFormat = auditDateFormat(locale, regionalFormats, {
    day:t('integrations.dateDay'), month:t('integrations.dateMonth'), year:t('integrations.dateYear'),
  });
  function filter(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const status = readTextField(form,'status');
    const params = new URLSearchParams();
    if (status) params.set('status',status);
    for (const field of ['from', 'to'] as const) {
      const value = readTextField(form, field).trim();
      if (!value) continue;
      const bound = dateFormat.bound(value, field === 'to');
      if (!bound) {
        setDateError(field);
        return;
      }
      params.set(field, bound);
    }
    const from = params.get('from');
    const to = params.get('to');
    if (from && to && from > to) {
      setDateError('range');
      return;
    }
    setDateError(undefined);
    setFilters(params.size ? '?' + params.toString() : '');
  }
  return (
    <section className="webhook-journal" aria-labelledby="webhook-journal-heading">
      <div className="webhook-section-heading">
        <h3 id="webhook-journal-heading">{t('webhooks.journal')}</h3>
        <button className="btn" type="button" onClick={onRefresh} disabled={deliveries.busy}>
          {t('webhooks.refresh')}
        </button>
      </div>
      <form className="webhook-filters" onSubmit={filter} onReset={() => {setFilters('');setDateError(undefined);}}>
        <Field label={t('webhooks.selectedStatus')}>
          <select name="status">
            <option value="">{t('webhooks.allStatuses')}</option>
            {webhookDeliveryStatusSchema.options.map(status => (
              <option key={status} value={status}>{t(`webhooks.delivery.${status}`)}</option>
            ))}
          </select>
        </Field>
        <Input label={t('webhooks.dateFrom')} name="from" placeholder={dateFormat.placeholder} autoComplete="off"
          maxLength={dateFormat.placeholder.length} aria-invalid={dateError === 'from' || dateError === 'range' || undefined}/>
        <Input label={t('webhooks.dateTo')} name="to" placeholder={dateFormat.placeholder} autoComplete="off"
          maxLength={dateFormat.placeholder.length} aria-invalid={dateError === 'to' || dateError === 'range' || undefined}/>
        <div className="button-row">
          <button className="btn" type="submit">{t('webhooks.applyFilters')}</button>
          {filters && <button className="text-btn" type="reset">{t('webhooks.resetFilters')}</button>}
        </div>
        {dateError && <p className="notice error" role="alert">
          {t(dateError === 'range' ? 'webhooks.invalidRange' : 'integrations.invalidDate')}
        </p>}
      </form>
      <Notice error={deliveries.error}/>
      {!deliveries.loaded && !deliveries.error && <Loading/>}
      {deliveries.loaded && !deliveries.items.length && (
        <p className="webhook-empty-log">{t(filters ? 'webhooks.noMatchingDeliveries' : 'webhooks.noDeliveries')}</p>
      )}
      {deliveries.items.length > 0 && (
        <div className="table-panel webhook-table webhook-log-table">
          <table>
            <thead><tr>
              <th scope="col">{t('webhooks.event')}</th>
              <th scope="col">{t('webhooks.state')}</th>
              <th scope="col">{t('webhooks.http')}</th>
              <th scope="col">{t('webhooks.attempts')}</th>
              <th scope="col"><span className="sr-only">{t('webhooks.details')}</span></th>
            </tr></thead>
            <tbody>{deliveries.items.map(item => (
              <tr key={item.id}>
                <td className="webhook-row-title">
                  <strong>{lookup('webhooks.event.'+item.eventType) ?? item.eventType}</strong>
                  <small>{date(item.createdAt)}</small>
                </td>
                <td data-label={t('webhooks.state')}>
                  <div>
                    <Badge text={t(`webhooks.delivery.${item.status}`)} variant={badgeVariants[item.status]}/>
                    {item.status === 'retry' && (
                      <small>{t('webhooks.furtherAttempts',{time:date(item.availableAt)})}</small>
                    )}
                  </div>
                </td>
                <td data-label={t('webhooks.http')}>{item.responseCode === null ? t('webhooks.noValue') : number(item.responseCode)}</td>
                <td data-label={t('webhooks.attempts')}>{number(item.attemptCount)}</td>
                <td className="webhook-row-tools">
                  <button className="btn" type="button" onClick={() => open(item.id)}>{t('webhooks.details')}</button>
                </td>
              </tr>
            ))}</tbody>
          </table>
        </div>
      )}
      {deliveries.hasMore && <button className="btn more" disabled={deliveries.busy} onClick={deliveries.more}>{t('workspace.more')}</button>}
      {deliveryId && <DeliveryDetails key={deliveryId} path={base+'/'+deliveryId} close={() => open(null)}
        canRetry={canWrite && enabled} refresh={onRefresh} />}
    </section>
  );
}

function DeliveryDetails({path, close, canRetry, refresh}: {
  path: string; close: () => void; canRetry: boolean; refresh: () => void;
}) {
  const {t, date, number, lookup, errorText} = useText();
  const detail = useResource<WebhookDeliveryDetail>(path);
  const task = useTask();
  const data = detail.data;
  return (
    <WebhookDialog title={t('webhooks.details')} close={close} busy={task.busy} wide>
      <Notice error={detail.error}/>
      {!data && !detail.error && <Loading/>}
      {data && (
        <div className="stack">
          <div className="webhook-section-heading">
            <div className="webhook-row-title">
              <strong>{lookup('webhooks.event.'+data.delivery.eventType) ?? data.delivery.eventType}</strong>
              <small>{date(data.delivery.eventAt)}</small>
            </div>
            <Badge text={t(`webhooks.delivery.${data.delivery.status}`)} variant={badgeVariants[data.delivery.status]}/>
          </div>
          <dl className="webhook-delivery-meta">
            <div><dt>{t('webhooks.eventId')}</dt><dd className="webhook-mono" dir="ltr">{data.delivery.eventId}</dd></div>
            <div><dt>{t('webhooks.deliveryId')}</dt><dd className="webhook-mono" dir="ltr">{data.delivery.id}</dd></div>
            <div><dt>{t('webhooks.attempts')}</dt><dd>{number(data.delivery.attemptCount)}</dd></div>
          </dl>
          {data.delivery.errorCode && <p className="muted">{errorText(data.delivery.errorCode)}</p>}
          {data.attempts.length ? (
            <div className="webhook-attempts">
              {[...data.attempts].reverse().map((attempt, index) => (
                <Attempt key={attempt.number} attempt={attempt} initiallyOpen={index === 0}/>
              ))}
            </div>
          ) : <p className="muted">{t('webhooks.noAttempts')}</p>}
          <Notice error={task.error} success={task.success}/>
          <div className="button-row webhook-dialog-actions">
            <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.close')}</button>
            {canRetry && completed.has(data.delivery.status) && (
              <button className="btn primary" type="button" disabled={task.busy} onClick={() => {
                void task.run(async () => {await command(path+'/retry');refresh();},'webhooks.retryQueued');
              }}>{t('webhooks.retry')}</button>
            )}
          </div>
        </div>
      )}
    </WebhookDialog>
  );
}

function Attempt({attempt, initiallyOpen}: {attempt: WebhookAttempt; initiallyOpen: boolean}) {
  const {t, date, number, errorText} = useText();
  return (
    <details className="webhook-attempt" open={initiallyOpen}>
      <summary>
        <Icon name="chevron"/>
        <strong>{t('webhooks.attempt',{number:number(attempt.number)})}</strong>
        <time dateTime={attempt.startedAt}>{date(attempt.startedAt)}</time>
        {attempt.responseCode !== null && (
          <span className="webhook-attempt-http">{t('webhooks.http')}{' '}{number(attempt.responseCode)}</span>
        )}
        {attempt.durationMs !== null && <span>{t('webhooks.attemptDuration',{duration:number(attempt.durationMs)})}</span>}
      </summary>
      <div className="webhook-attempt-inspect">
        <section>
          <h3>{t('webhooks.request')}</h3>
          <PayloadBlock label={t('webhooks.headers')} value={Object.entries(attempt.requestHeaders).map(([key,value]) => key+': '+value).join('\n')}/>
          <PayloadBlock label={t('webhooks.body')} value={formatRequestBody(attempt.requestBody)} copyable/>
        </section>
        <section>
          <h3>{t('webhooks.response')}</h3>
          {attempt.errorCode && <p className="muted">{errorText(attempt.errorCode)}</p>}
          <PayloadBlock label={t('webhooks.body')} value={attempt.responseBody ?? ''}/>
        </section>
      </div>
    </details>
  );
}

function formatRequestBody(body: string | null) {
  if (!body) return '';
  try {
    return JSON.stringify(JSON.parse(body), null, 2);
  } catch {
    return body;
  }
}

function PayloadBlock({label, value, copyable}: {label:string; value:string; copyable?:boolean}) {
  const {t} = useText();
  const pre = useRef<HTMLPreElement>(null);
  const [feedback, setFeedback] = useState<'webhooks.copied' | 'webhooks.copyManually'>();

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFeedback('webhooks.copied');
    } catch {
      // Self-hosted HTTP origins may only support copying the current selection.
      const selection = window.getSelection();
      if (selection && pre.current) {
        selection.selectAllChildren(pre.current);
        if (document.execCommand('copy')) {
          selection.removeAllRanges();
          setFeedback('webhooks.copied');
          return;
        }
      }
      setFeedback('webhooks.copyManually');
    }
  }
  return (
    <div className="webhook-payload">
      <div className="webhook-section-heading">
        <h4>{label}</h4>
        {copyable && value && <button className="text-btn" type="button" onClick={() => void copy()}>
          {t('identity.copy')}
        </button>}
      </div>
      {feedback && <span className="muted" role="status">{t(feedback)}</span>}
      <pre dir={value ? 'ltr' : undefined} ref={pre} tabIndex={0} aria-label={label}>{value || t('webhooks.noValue')}</pre>
    </div>
  );
}
