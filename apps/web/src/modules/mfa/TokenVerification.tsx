import {useState} from 'react';
import {Link} from 'react-router-dom';
import {tokenVerificationCodeSchema} from '@taskcup/shared';
import {command, send} from '../../client';
import {useText} from '../../i18n';
import {Input, Notice} from '../../ui/components';
import {useTask} from '../../ui/hooks';
import {SecurityDialog} from './Dialog';

const endpoint = '/profile/tokens/verification';

export function TokenVerification({close, confirmed}: {close: () => void; confirmed: () => void}) {
  const {t} = useText();
  const [enter, setEnter] = useState(false);
  const request = useTask();
  const confirm = useTask();
  return <SecurityDialog title={t('mfa.tokenVerify')} close={close} busy={request.busy || confirm.busy}>
    <div className="stack">
      <p className="muted">{t('mfa.tokenVerifyHelp')}</p>
      <Notice {...request} />
      {request.error === 'MAIL_ADDRESS_UNVERIFIED' && <Link to="/profile#notifications" onClick={close}>
        {t('mfa.tokenVerifyEmail')}
      </Link>}
      {!enter && <div className="button-row">
        <button type="button" className="btn primary" disabled={request.busy} onClick={requestCode} autoFocus data-dialog-focus>{t('mfa.tokenSend')}</button>
        <button type="button" className="text-btn" disabled={request.busy} onClick={() => setEnter(true)}>{t('mail.enterCode')}</button>
      </div>}
      {enter && <form className="stack" onSubmit={event => {
        event.preventDefault();
        const code = new FormData(event.currentTarget).get('code');
        void confirm.run(async () => {
          await send(endpoint + '/confirm', 'POST', tokenVerificationCodeSchema, {code});
          confirmed();
        });
      }}>
        <Input name="code" dir="ltr" label={t('mfa.tokenCode')} inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{8}"
          minLength={8} maxLength={8} required autoFocus />
        <Notice {...confirm} />
        <div className="button-row">
          <button className="btn primary" disabled={request.busy || confirm.busy}>{t('mfa.totpConfirm')}</button>
          <button type="button" className="text-btn" disabled={request.busy || confirm.busy} onClick={requestCode}>{t('mfa.tokenResend')}</button>
        </div>
      </form>}
    </div>
  </SecurityDialog>;

  function requestCode() {
    void request.run(async () => {
      await command(endpoint + '/request');
      setEnter(true);
      confirm.clear();
    }, 'mfa.tokenSent');
  }
}
