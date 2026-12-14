import { useState } from 'react';
import { mailPreferencesSchema, mailVerificationCodeSchema, notificationKinds, type MailPreferences } from '@taskcup/shared';
import { command, send } from '../../client';
import { useText } from '../../i18n';
import { Badge, Field, Input, Loading, Notice } from '../../ui/components';
import { useResource, useTask } from '../../ui/hooks';

const preferencesPath = '/mail/preferences';
const verificationPath = '/mail/verification';

export function MailPreferencesSection() {
  const {t} = useText();
  const preferences = useResource<MailPreferences>(preferencesPath);
  const smtp = useResource<{available: boolean}>('/mail/status');
  const error = preferences.error ?? smtp.error;
  return <section className="panel mail-panel" id="notifications" aria-labelledby="mail-preferences-title">
    <div className="mail-panel-heading">
      <div><h2 id="mail-preferences-title">{t('mail.profileTitle')}</h2>
        {smtp.data?.available === false && <p>{t('mail.disabledByAdmin')}</p>}</div>
    </div>
    {error ? <div><Notice error={error} />
      <button type="button" className="btn" onClick={() => { preferences.refresh(); smtp.refresh(); }}>{t('workspace.retry')}</button>
    </div> : preferences.data && smtp.data ? <>
      <PreferencesForm initial={preferences.data} />
      <EmailVerification available={smtp.data.available} />
    </> : <Loading />}
  </section>;
}

function PreferencesForm({initial}: {initial: MailPreferences}) {
  const {t} = useText();
  const [draft, setDraft] = useState(initial);
  const task = useTask();
  return <form className="mail-form" onSubmit={event => {
    event.preventDefault();
    void task.run(async () => {
      setDraft(await send<MailPreferences>(preferencesPath, 'PUT', mailPreferencesSchema, draft));
    }, 'workspace.saved');
  }}>
    <fieldset disabled={task.busy} className="mail-form">
      <div className="mail-paired-fields mail-channel">
        <label className="mail-check"><input type="checkbox" checked={draft.enabled} onChange={event => {
          const enabled = event.target.checked;
          setDraft(previous => ({...previous, enabled}));
        }} />{t('mail.receiveEmail')}</label>
        <Field label={t('mail.frequency')}>
          <select value={draft.digest === 'daily' ? 'daily' : draft.timing} onChange={event => {
            const choice = event.target.value;
            setDraft(previous => ({...previous, digest:choice === 'daily' ? 'daily' : 'instant',
              timing:choice === 'daily' ? previous.timing : choice === 'immediate' ? 'immediate' : 'grouped'}));
          }}>
            <option value="grouped">{t('mail.grouped')}</option>
            <option value="immediate">{t('mail.immediate')}</option>
            <option value="daily">{t('mail.daily')}</option>
          </select>
        </Field>
        <Field label={t('mail.format')}>
          <select value={draft.format ?? ''} onChange={event => {
            const format = event.target.value;
            setDraft(previous => ({...previous, format: format === 'html' || format === 'text' ? format : null}));
          }}>
            <option value="">{t('mail.formatDefault')}</option>
            <option value="html">{t('mail.formatHtml')}</option>
            <option value="text">{t('mail.formatText')}</option>
          </select>
        </Field>
      </div>
      <fieldset>
        <legend>{t('notifications.events')}</legend>
        <div className="mail-event-grid">
          {notificationKinds.map(kind => <label key={kind} className="mail-check">
            <input type="checkbox" checked={draft.events[kind]} onChange={event => {
              const checked = event.target.checked;
              setDraft(previous => ({...previous, events: {...previous.events, [kind]: checked}}));
            }} />{t(`notifications.event.${kind}`)}
          </label>)}
        </div>
      </fieldset>
    </fieldset>
    <Notice {...task} />
    <div><button type="submit" className="btn primary" disabled={task.busy}>{t('mail.savePreferences')}</button></div>
  </form>;
}

function EmailVerification({available}: {available: boolean}) {
  const {t} = useText();
  const verification = useResource<{verified: boolean}>(verificationPath);
  const [enter, setEnter] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const request = useTask();
  const confirm = useTask();
  const verified = confirmed || verification.data?.verified;
  return <section className="mail-verification" aria-labelledby="mail-verification-title">
    <div className="mail-panel-heading">
      <div><h3 id="mail-verification-title">{t('mail.verifyTitle')}</h3>
        {!verified && <p>{t('mail.verifyHelp')}</p>}
      </div>
      <div aria-live="polite">{verified && <Badge variant="live" text={t('mail.verified')} />}</div>
    </div>
    {verification.error && <Notice error={verification.error} />}
    {!verification.error && verification.data && !verified && <div className="button-row">
      <button type="button" className="btn" disabled={!available || request.busy} onClick={() => {
        void request.run(async () => {
          await command(verificationPath + '/request', 'POST', {});
          setEnter(true);
        }, 'mail.verificationQueued');
      }}>{t('mail.requestCode')}</button>
      {!enter && <button type="button" className="text-btn" onClick={() => setEnter(true)}>{t('mail.enterCode')}</button>}
    </div>}
    {!verified && <Notice {...request} />}
    {enter && !verified && <form className="mail-check-code" onSubmit={event => {
      event.preventDefault();
      const values = new FormData(event.currentTarget);
      void confirm.run(async () => {
        await send(verificationPath + '/confirm', 'POST', mailVerificationCodeSchema, {code: values.get('code')});
        setConfirmed(true);
        setEnter(false);
      });
    }}>
      <Input name="code" dir="ltr" label={t('mail.verifyCode')} autoComplete="one-time-code" inputMode="numeric" pattern="[0-9]{8}"
        maxLength={8} minLength={8} required />
      <button type="submit" className="btn" disabled={confirm.busy}>{t('mail.verifySubmit')}</button>
    </form>}
    <Notice error={confirm.error} />
  </section>;
}
