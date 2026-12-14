import {useState} from 'react';
import {Link} from 'react-router-dom';
import {type AccountSession, passwordChangeSchema} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText, type MessageKey} from '../../i18n';
import {useSession} from '../../session';
import {Badge, Input, Loading, Notice, Title} from '../../ui/components';
import {usePages, useTask} from '../../ui/hooks';
import {Icon} from '../../ui/icon';
import {HeaderContextSlot, WorkspaceBreadcrumbs} from '../workspace/header-context';
import {FactorSettings} from './Factors';

export function AccountSecurityLink() {
  const {t} = useText();
  return <section className="panel int-profile-link">
    <Icon name="lock" />
    <div><Link to="/profile/security">{t('mfa.title')}</Link><p>{t('mfa.profileLink')}</p></div>
  </section>;
}

export function AccountSecurity() {
  const {t} = useText();
  return <>
    <HeaderContextSlot><WorkspaceBreadcrumbs section="mfa.title" /></HeaderContextSlot>
    <Title title={t('mfa.title')}><Link className="btn" to="/profile">{t('workspace.profile')}</Link></Title>
    <div className="form-column security-stack">
      <PasswordSettings />
      <FactorSettings />
      <SessionSettings />
    </div>
  </>;
}

function PasswordSettings() {
  const {t} = useText();
  const task = useTask();
  return <section className="panel" aria-labelledby="account-password">
    <h2 id="account-password">{t('identity.changePassword')}</h2>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const values = Object.fromEntries(new FormData(form));
      void task.run(async () => {
        await send('/profile/password', 'POST', passwordChangeSchema, values);
        form.reset();
      }, 'identity.changeSuccess');
    }}>
      <Input label={t('identity.currentPassword')} type="password" name="currentPassword"
        autoComplete="current-password" required maxLength={256} />
      <Input label={t('identity.newPassword')} type="password" name="password"
        autoComplete="new-password" minLength={10} maxLength={256} required />
      <Notice {...task} />
      <div><button className="btn" disabled={task.busy}>{t('identity.changePassword')}</button></div>
    </form>
  </section>;
}

const deviceLabels: Record<string, MessageKey> = {
  firefox:'mfa.device.firefox', chrome:'mfa.device.chrome', safari:'mfa.device.safari',
  edge:'mfa.device.edge', opera:'mfa.device.opera', mobile:'mfa.device.mobile', yandex:'mfa.device.yandex',
};

function SessionSettings() {
  const {t, date} = useText();
  const {setUser} = useSession();
  const [version, refresh] = useState(0);
  const list = usePages<AccountSession>('/profile/sessions', version);
  const task = useTask();
  function deviceName(row: AccountSession) {
    const unknown = row.os === 'other' ? 'mfa.device.other' : 'mfa.device.unknownBrowser';
    const browser = t(Object.hasOwn(deviceLabels,row.device) ? deviceLabels[row.device]! : unknown);
    return row.os === 'other' ? browser : t('mfa.deviceOnOs', {browser, os:t(`mfa.os.${row.os}`)});
  }
  function endSession(row: AccountSession, device: string) {
    if (!window.confirm(t('mfa.sessionEndConfirm', {device}))) return;
    void task.run(async () => {
      await command('/profile/sessions/' + row.id, 'DELETE');
      if (row.current) setUser(null);
      else refresh(value => value + 1);
    }, 'mfa.sessionEnded');
  }
  function endOtherSessions() {
    if (!window.confirm(t('mfa.sessionsEndOthersConfirm'))) return;
    void task.run(async () => {
      await command('/profile/sessions/others', 'DELETE');
      refresh(value => value + 1);
    }, 'mfa.sessionsEndedOthers');
  }
  return <section className="panel stack" aria-labelledby="security-sessions">
    <div className="security-section-title">
      <h2 id="security-sessions">{t('mfa.sessions')}</h2>
      <p className="muted">{t('mfa.sessionsHelp')}</p>
    </div>
    <Notice {...task} />
    <Notice error={list.error} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (list.items.length ? <>
      <ul className="security-records">
        {list.items.map(row => {
          const device = deviceName(row);
          return <li className="security-record" key={row.id}>
            <div className="security-record-content">
              <div className="security-record-title">
                <strong>{device}</strong>
                {row.current && <Badge text={t('mfa.sessionCurrent')} variant="live" />}
              </div>
              <dl className="security-details">
                {row.ip && <div><dt>{t('mfa.sessionIp')}</dt><dd>{row.ip}</dd></div>}
                <div><dt>{t('mfa.sessionLastSeen')}</dt><dd><time dateTime={row.lastSeenAt}>{date(row.lastSeenAt)}</time></dd></div>
                <div><dt>{t('mfa.sessionSignIn')}</dt><dd><time dateTime={row.createdAt}>{date(row.createdAt)}</time></dd></div>
                <div><dt>{t('mfa.sessionExpires')}</dt><dd><time dateTime={row.expiresAt}>{date(row.expiresAt)}</time></dd></div>
              </dl>
            </div>
            <button className="text-btn danger" type="button" disabled={task.busy}
              onClick={() => endSession(row,device)} aria-label={t('mfa.sessionEndConfirm', {device})}>
              {t('mfa.sessionEnd')}
            </button>
          </li>;
        })}
      </ul>
      <div className="button-row">
        <button className="btn" type="button" disabled={task.busy || !list.items.some(row => !row.current)}
          onClick={endOtherSessions}>{t('mfa.sessionsEndOthers')}</button>
        {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
      </div>
    </> : <p className="muted">{t('mfa.sessionsEmpty')}</p>)}
  </section>;
}
