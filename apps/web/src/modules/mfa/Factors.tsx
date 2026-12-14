import {useState} from 'react';
import {browserSupportsWebAuthn, startRegistration} from '@simplewebauthn/browser';
import {
  mfaCodeConfirmationSchema, mfaPasswordSchema, mfaReauthSchema,
  passkeyRegistrationRequestSchema, passkeyRegistrationSchema,
  type AccountPasskey, type MfaStatus,
} from '@taskcup/shared';
import {RequestError, send} from '../../client';
import {useText} from '../../i18n';
import {Badge, Input, Loading, Notice} from '../../ui/components';
import {usePages, useResource, useTask} from '../../ui/hooks';
import {Authenticator, RecoveryCodes} from './Authenticator';
import {SecurityDialog} from './Dialog';

const mfaPath = '/profile/mfa';
const totpPath = mfaPath + '/totp';
const passkeyPath = mfaPath + '/passkeys';
type Setup = {ticket: string; secret: string; uri: string};
type TotpMode = 'setup' | 'replace' | 'disable';
type CreationOptions = Parameters<typeof startRegistration>[0]['optionsJSON'];

export function FactorSettings() {
  return <>
    <TotpSettings />
    <PasskeySettings />
  </>;
}

function TotpSettings() {
  const {t, number} = useText();
  const status = useResource<MfaStatus>(mfaPath);
  const [mode, setMode] = useState<TotpMode>();
  const [notice, setNotice] = useState<'mfa.twoStepDisabledNotice'>();
  return <section className="panel stack" aria-labelledby="security-totp">
    <div className="security-section-title">
      <div className="security-title-badge">
        <h2 id="security-totp">{t('mfa.twoStep')}</h2>
        {status.data && <Badge variant={status.data.totpEnabled ? 'live' : undefined}
          text={t(status.data.totpEnabled ? 'mfa.twoStepEnabled' : 'mfa.twoStepDisabled')} />}
      </div>
      <p className="muted">{t('mfa.twoStepHelp')}</p>
    </div>
    <Notice error={status.error} success={notice} />
    {!status.data && !status.error && <Loading />}
    {status.data && <>
      {status.data.required && <p className="muted">{t('mfa.twoStepRequired')}</p>}
      {status.data.totpEnabled && <p className="muted">
        {t('mfa.recoveryRemaining', {count:number(status.data.recoveryRemaining)})}
      </p>}
      <div className="button-row">
        {status.data.totpEnabled ? <>
          <button className="btn" type="button" onClick={() => setMode('replace')}>{t('mfa.recoveryReplace')}</button>
          {!status.data.required && <button className="text-btn danger" type="button" onClick={() => setMode('disable')}>
            {t('mfa.twoStepDisable')}
          </button>}
        </> : <button className="btn" type="button" onClick={() => setMode('setup')}>{t('mfa.twoStepEnable')}</button>}
      </div>
    </>}
    {mode && <TotpDialog mode={mode} close={() => setMode(undefined)} changed={() => {
      status.refresh();
      setNotice(mode === 'disable' ? 'mfa.twoStepDisabledNotice' : undefined);
    }} />}
  </section>;
}

function TotpDialog({mode, close, changed}: {mode: TotpMode; close: () => void; changed: () => void}) {
  const {t} = useText();
  const task = useTask();
  const [setup, setSetup] = useState<Setup>();
  const [codes, setCodes] = useState<string[]>();
  const title = codes ? 'mfa.recoveryTitle' : setup ? 'mfa.totpSetup' :
    mode === 'setup' ? 'mfa.twoStepEnable' : mode === 'replace' ? 'mfa.recoveryReplace' : 'mfa.twoStepDisable';
  return <SecurityDialog title={t(title)} close={close} busy={task.busy}>
    {codes ? <div className="stack">
      <RecoveryCodes codes={codes} />
      <div className="button-row"><button className="btn primary" type="button" onClick={close}>{t('mfa.recoveryDone')}</button></div>
    </div> : <form key={setup?.ticket ?? mode} className="stack" onSubmit={event => {
      event.preventDefault();
      const form = event.currentTarget;
      const data = new FormData(form);
      const password = data.get('password');
      const code = data.get('code');
      void task.run(async () => {
        if (setup) {
          const recovery = await send<{codes: string[]}>(totpPath + '/enable', 'POST', mfaCodeConfirmationSchema,
            {ticket:setup.ticket, code});
          setSetup(undefined);
          setCodes(recovery.codes);
          changed();
        } else if (mode === 'setup') {
          setSetup(await send<Setup>(totpPath + '/setup', 'POST', mfaPasswordSchema, {password}));
        } else if (mode === 'replace') {
          const recovery = await send<{codes: string[]}>(totpPath + '/recovery', 'POST', mfaReauthSchema, {password, code});
          setCodes(recovery.codes);
          changed();
        } else {
          await send(totpPath, 'DELETE', mfaReauthSchema, {password, code});
          changed();
          close();
        }
        form.reset();
      });
    }}>
      {setup ? <>
        <Authenticator secret={setup.secret} uri={setup.uri} />
        <Input label={t('mfa.totpCode')} name="code" dir="ltr" inputMode="numeric" autoComplete="one-time-code"
          pattern="[0-9]{6}" maxLength={6} required autoFocus />
      </> : <>
        {mode === 'replace' && <p className="muted">{t('mfa.recoveryReplaceHelp')}</p>}
        <Input label={t('workspace.password')} type="password" name="password" maxLength={256} autoComplete="current-password"
          required autoFocus data-dialog-focus />
        {mode !== 'setup' && <Input label={t('mfa.factorCode')} name="code" dir="ltr" autoComplete="one-time-code"
          autoCapitalize="off" spellCheck={false} maxLength={19} required />}
      </>}
      <Notice {...task} />
      <div className="button-row">
        <button className="btn primary" disabled={task.busy}>
          {t(setup ? 'mfa.totpConfirm' : mode === 'setup' ? 'mfa.totpContinue' : title)}
        </button>
        <button className="btn" type="button" disabled={task.busy} onClick={close}>{t('workspace.cancel')}</button>
      </div>
    </form>}
  </SecurityDialog>;
}

function PasskeySettings() {
  const {t, date} = useText();
  const [version, refresh] = useState(0);
  const [mode, setMode] = useState<'new' | AccountPasskey>();
  const [success, setSuccess] = useState<'mfa.passkeyAdded' | 'mfa.passkeyRemoved'>();
  const list = usePages<AccountPasskey>(passkeyPath, version);
  const available = browserSupportsWebAuthn();
  return <section className="panel stack" aria-labelledby="security-passkeys">
    <div className="security-section-title">
      <h2 id="security-passkeys">{t('mfa.passkeys')}</h2>
      <p className="muted">{t('mfa.passkeysIntro')}</p>
    </div>
    <Notice error={list.error} success={success} />
    {!list.loaded && !list.error && <Loading />}
    {list.loaded && (!available || !list.items.length) && <p className="muted">
      {t(available ? 'mfa.passkeysEmpty' : 'mfa.passkeysUnavailable')}
    </p>}
    {!!list.items.length && <ul className="security-records">
      {list.items.map(row => <li className="security-record" key={row.id}>
        <div className="security-record-content">
          <strong>{row.name}</strong>
          <dl className="security-details">
            <div><dt>{t('integrations.created')}</dt><dd><time dateTime={row.createdAt}>{date(row.createdAt)}</time></dd></div>
            <div><dt>{t('integrations.lastUsed')}</dt><dd>{row.lastUsedAt ?
              <time dateTime={row.lastUsedAt}>{date(row.lastUsedAt)}</time> : t('mfa.sessionNeverUsed')}</dd></div>
          </dl>
        </div>
        <button className="text-btn danger" type="button" onClick={() => setMode(row)}
          aria-label={t('mfa.removePasskeyNamed', {name:row.name})}>{t('mfa.removePasskey')}</button>
      </li>)}
    </ul>}
    <div className="button-row">
      {available && <button className="btn" type="button" onClick={() => setMode('new')}>{t('mfa.addPasskey')}</button>}
      {list.hasMore && <button className="text-btn" type="button" disabled={list.busy} onClick={list.more}>{t('workspace.more')}</button>}
    </div>
    {mode && <PasskeyDialog mode={mode} close={() => setMode(undefined)} changed={() => {
      setSuccess(mode === 'new' ? 'mfa.passkeyAdded' : 'mfa.passkeyRemoved');
      setMode(undefined);
      refresh(value => value + 1);
    }} />}
  </section>;
}

function PasskeyDialog({mode, close, changed}: {mode: 'new' | AccountPasskey; close: () => void; changed: () => void}) {
  const {t} = useText();
  const task = useTask();
  const creating = mode === 'new';
  return <SecurityDialog title={t(creating ? 'mfa.addPasskey' : 'mfa.removePasskey')} close={close} busy={task.busy}>
    <form className="stack" onSubmit={event => {
      event.preventDefault();
      const data = new FormData(event.currentTarget);
      const password = data.get('password');
      void task.run(async () => {
        if (creating) {
          const {ticket, options} = await send<{ticket: string; options: CreationOptions}>(passkeyPath + '/options',
            'POST', passkeyRegistrationRequestSchema, {name:data.get('name'), password});
          const response = await startRegistration({optionsJSON:options}).catch(() => {
            throw new RequestError('PASSKEY_BROWSER', 400);
          });
          await send(passkeyPath, 'POST', passkeyRegistrationSchema, {ticket, response});
        } else {
          await send(passkeyPath + '/' + mode.id, 'DELETE', mfaPasswordSchema, {password});
        }
        changed();
      });
    }}>
      {creating ? <Input label={t('mfa.passkeyName')} name="name" autoComplete="off" maxLength={120} required autoFocus data-dialog-focus /> :
        <p className="muted">{t('mfa.removePasskeyHelp', {name:mode.name})}</p>}
      <Input label={t('workspace.password')} name="password" type="password" autoComplete="current-password"
        maxLength={256} required autoFocus={!creating} data-dialog-focus={!creating ? true : undefined} />
      <Notice {...task} />
      <div className="button-row">
        <button className={'btn ' + (creating ? 'primary' : 'danger')} disabled={task.busy}>
          {t(creating ? 'mfa.createPasskey' : 'mfa.removePasskey')}
        </button>
        <button className="btn" type="button" onClick={close} disabled={task.busy}>{t('workspace.cancel')}</button>
      </div>
    </form>
  </SecurityDialog>;
}
