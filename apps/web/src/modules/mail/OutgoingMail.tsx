import { useEffect, useState } from 'react';
import { mailSmtpSchema, mailTestSchema, type MailSmtpView, type MailTestStatus, type MailQueueStatus } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { useSession } from '../../session';
import { Badge, Field, Input, Loading, Notice, Title } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';
import { MailNavigation, MailQueueSummary } from './MailQueue';
import { MailQueueLimitsPanel } from './MailQueueLimits';
import { Icon } from '../../ui/icon';

const endpoint = '/admin/mail/smtp';
type SmtpResponse = {settings: MailSmtpView | null};
type TestDelivery = {id: string; status: MailTestStatus};
const deliveryPending = (status: MailTestStatus) => status === 'queued' || status === 'sending';
const queuePolling = {interval: 5000};
const testPolling = {
  interval: 1500, firstDelay: 750,
  until: (data: TestDelivery | undefined) => !!data && !deliveryPending(data.status),
};

export function OutgoingMail() {
  const {t} = useText();
  const {user} = useSession();
  const allowed = user?.actions?.includes('mail.admin');
  const resource = useResource<SmtpResponse>(allowed ? endpoint : null);
  return <>
    <Title title={t('mail.title')} />
    {allowed && <MailNavigation />}
    {!user || !allowed ? <Notice error="FORBIDDEN" /> : resource.data ?
      <MailSettings initial={resource.data.settings} email={user.email} /> : resource.error ?
      <div className="panel"><Notice error={resource.error} />
        <button type="button" className="btn" onClick={resource.refresh}>{t('workspace.retry')}</button>
      </div> : <Loading />}
  </>;
}

function MailSettings({initial, email}: {initial: MailSmtpView | null; email: string}) {
  const {t} = useText();
  const [settings, setSettings] = useState(initial);
  const task = useTask();
  const configured = settings !== null;
  const queue = useResource<MailQueueStatus>('/admin/mail/queue/status', queuePolling);
  return <div className="mail-admin-layout">
    <section className="panel mail-panel" aria-labelledby="outgoing-mail-title">
      <div className="mail-panel-heading">
        <div><h2 id="outgoing-mail-title">{t('mail.outgoing')}</h2>
          {!configured && <p>{t('mail.smtpHelp')}</p>}</div>
        <Badge variant={configured ? 'live' : 'neutral'} text={t(configured ? 'mail.smtpOn' : 'mail.smtpOff')} />
      </div>
      {queue.data && <MailQueueSummary status={queue.data} />}
      {queue.error && <Notice error={queue.error} />}
      <ConnectionForm key={String(configured)} settings={settings} updated={value => {
        setSettings(value);
        queue.refresh();
      }} task={task} />
    </section>
    <div className="mail-settings-side">
      <section className="panel mail-panel" aria-labelledby="test-mail-title">
        <div className="mail-panel-heading">
          <div><h2 id="test-mail-title">{t('mail.test')}</h2><p>{t('mail.testHelp')}</p></div>
        </div>
        <TestMail configured={configured} email={email} />
      </section>
      <MailQueueLimitsPanel />
    </div>
  </div>;
}

function ConnectionForm({settings, updated, task}: {
  settings: MailSmtpView | null;
  updated: (settings: MailSmtpView | null) => void;
  task: ReturnType<typeof useTask>;
}) {
  const {t} = useText();
  const [sign, setSign] = useState(!!settings?.dkim);
  return <form className="mail-form" onSubmit={event => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    void task.run(async () => {
      const saved = await send<SmtpResponse>(endpoint, 'PUT', mailSmtpSchema, {
        host: values.get('host'), port: Number(values.get('port')), security: values.get('security'),
        unsubscribeAddress: values.get('unsubscribeAddress') || null,
        username: values.get('username'), password: values.get('password') || undefined, from: values.get('from'),
        dkim: sign ? {
          domain: values.get('dkimDomain'), selector: values.get('dkimSelector'), privateKey: values.get('dkimKey') || undefined,
        } : null,
      });
      for (const name of ['password', 'dkimKey']) {
        const secret = form.elements.namedItem(name);
        if (secret instanceof HTMLInputElement || secret instanceof HTMLTextAreaElement) secret.value = '';
      }
      updated(saved.settings);
    }, 'workspace.saved');
  }}>
    <fieldset disabled={task.busy} className="mail-form">
      <div className="mail-host-fields">
        <Input name="host" dir="ltr" label={t('mail.host')} defaultValue={settings?.host} autoCapitalize="none" spellCheck={false}
          placeholder={t('mail.smtpExample')} maxLength={253} required />
        <Input name="port" label={t('mail.port')} type="number" min={1} max={65535} defaultValue={settings?.port ?? 587} required />
      </div>
      <div className="mail-paired-fields">
        <Field label={t('mail.security')}>
          <select name="security" defaultValue={settings?.security ?? 'starttls'}>
            <option value="starttls">{t('mail.starttls')}</option>
            <option value="tls">{t('mail.tls')}</option>
          </select>
        </Field>
        <Input name="from" label={t('mail.sender')} type="email" defaultValue={settings?.from} maxLength={254} required />
      </div>
      <div className="mail-paired-fields">
        <Input name="username" dir="ltr" label={t('mail.username')} hint="mail.optionalLogin" autoComplete="off"
          defaultValue={settings?.username} maxLength={254} />
        <Input name="password" label={t('mail.password')} hint={settings?.passwordConfigured ? 'mail.passwordStored' : undefined}
          autoComplete="new-password" type="password" maxLength={4096} />
      </div>
      <details className="mail-details">
        <summary>{t('mail.dkim')}</summary>
        <div className="mail-form mail-details-content">
          <p>{t('mail.dkimHelp')}</p>
          <Input name="unsubscribeAddress" label={t('mail.unsubscribeMailbox')} hint="mail.unsubscribeMailboxHelp" type="email"
            defaultValue={settings?.unsubscribeAddress ?? ''} maxLength={254} />
          <label className="mail-check"><input type="checkbox" checked={sign} onChange={event => setSign(event.target.checked)} />
            {t('mail.dkimEnable')}</label>
          {sign && <>
            <div className="mail-paired-fields">
              <Input name="dkimDomain" dir="ltr" label={t('mail.dkimDomain')} defaultValue={settings?.dkim?.domain} maxLength={253} required />
              <Input name="dkimSelector" dir="ltr" label={t('mail.dkimSelector')} defaultValue={settings?.dkim?.selector} maxLength={63} required />
            </div>
            <Field label={t('mail.dkimKey')} hint={settings?.dkim?.privateKeyConfigured ? 'mail.keyStored' : undefined}>
              <textarea name="dkimKey" dir="ltr" autoComplete="off" spellCheck={false} maxLength={16384}
                required={!settings?.dkim?.privateKeyConfigured} rows={4} />
            </Field>
          </>}
        </div>
      </details>
    </fieldset>
    <Notice {...task} />
    <div className="button-row">
      <button className="btn primary" disabled={task.busy}>{t('workspace.save')}</button>
      {settings && <button type="button" className="btn danger" disabled={task.busy} onClick={() => {
        if (window.confirm(t('mail.turnOffConfirm'))) void task.run(async () => {
          await command(endpoint, 'DELETE');
          updated(null);
        }, 'workspace.saved');
      }}>{t('mail.turnOff')}</button>}
    </div>
  </form>;
}

function TestMail({configured, email}: {configured: boolean; email: string}) {
  const {t} = useText();
  const task = useTask();
  const [requested, setRequested] = useState<TestDelivery>();
  const status = useResource<TestDelivery>(configured && requested && deliveryPending(requested.status)
    ? endpoint + '/test/' + requested.id : null, testPolling);
  useEffect(() => {
    if (status.data && !deliveryPending(status.data.status)) setRequested(status.data);
  }, [status.data]);
  const result = status.data ?? requested;
  const pending = result ? deliveryPending(result.status) : false;
  return <form className="mail-form" onSubmit={event => {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    void task.run(async () => {
      setRequested(await send<TestDelivery>(endpoint + '/test', 'POST', mailTestSchema, {to: values.get('to')}));
    });
  }}>
    <Input name="to" type="email" defaultValue={email} label={t('mail.testRecipient')}
      disabled={!configured || task.busy || pending} maxLength={254} required />
    {!configured && <p className="mail-panel-note">{t('mail.testUnavailable')}</p>}
    <div><button className="btn" disabled={!configured || task.busy || pending}>
      <Icon name="mail" />{t('mail.sendTest')}
    </button></div>
    <Notice error={task.error ?? status.error} />
    {configured && result && <p className={'notice ' + (result.status === 'failed' || result.status === 'uncertain' ? 'error' : 'success')}
      role="status">{t(`mail.testStatus.${result.status}`)}</p>}
  </form>;
}
