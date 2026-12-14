import {useEffect, useRef, useState} from 'react';
import {toDataURL} from 'qrcode';
import {useText} from '../../i18n';
import {Field} from '../../ui/components';
import {Icon} from '../../ui/icon';

export function Authenticator({secret, uri}: {secret: string; uri: string}) {
  const {t} = useText();
  const [qr, setQr] = useState<string>();
  useEffect(() => {
    let active = true;
    void toDataURL(uri, {width: 192, margin: 3}).then(value => {
      if (active) setQr(value);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [uri]);
  return <>
    <p className="muted">{t('mfa.totpSetupHelp')}</p>
    {qr && <img className="security-qr" width={192} height={192} src={qr} alt={t('mfa.totpQr')} />}
    <Field label={t('mfa.totpSecret')}>
      <input className="security-code" dir="ltr" value={secret} readOnly autoComplete="off" spellCheck={false}
        onFocus={event => event.currentTarget.select()} />
    </Field>
  </>;
}

export function RecoveryCodes({codes}: {codes: readonly string[]}) {
  const {t} = useText();
  const codesInput = useRef<HTMLTextAreaElement>(null);
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(codes.join('\n'));
      setCopied(true);
    } catch {
      codesInput.current?.focus();
      codesInput.current?.select();
      setCopied(document.execCommand('copy'));
    }
  }
  return <>
    <p className="muted">{t('mfa.recoveryHelp')}</p>
    <Field label={t('mfa.recoveryCodes')}>
      <textarea ref={codesInput} className="security-code" dir="ltr" readOnly rows={codes.length}
        value={codes.join('\n')} spellCheck={false} onFocus={event => event.currentTarget.select()} />
    </Field>
    <div className="button-row">
      <button className="btn" type="button" onClick={() => void copy()}>
        <Icon name="copy" />{t('mfa.recoveryCopy')}
      </button>
      {copied && <small role="status">{t('identity.copied')}</small>}
    </div>
  </>;
}
