import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { useText } from '../../i18n';
import { Field } from '../../ui/components';
import { Icon } from '../../ui/icon';

export function WebhookDialog({title, close, children, busy, wide}: {
  title: string; close: () => void; children: ReactNode; busy?: boolean; wide?: boolean;
}) {
  const {t} = useText();
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog ref={dialog} className="webhook-dialog" data-wide={wide} aria-labelledby={heading} onCancel={event => {
      event.preventDefault();
      if (!busy) close();
    }}>
      <header className="webhook-dialog-header">
        <h2 id={heading}>{title}</h2>
        <button className="icon-btn" type="button" aria-label={t('workspace.close')} onClick={close} disabled={busy}><Icon name="close"/></button>
      </header>
      <div className="webhook-dialog-body">{children}</div>
    </dialog>
  );
}

export function SecretDialog({secret, previousUntil, close}: {
  secret: string; previousUntil: string | null; close: () => void;
}) {
  const {t, date} = useText();
  const input = useRef<HTMLInputElement>(null);
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
    } catch {
      input.current?.select();
      setCopied(document.execCommand('copy'));
    }
  }
  return (
    <WebhookDialog title={t('webhooks.secretTitle')} close={close}>
      <div className="stack">
        <Field label={t('webhooks.secret')} hint="webhooks.secretHint">
          <input ref={input} dir="ltr" className="webhook-mono" readOnly autoComplete="off" spellCheck={false} value={secret}
            onFocus={event => event.currentTarget.select()} />
        </Field>
        {previousUntil && <p className="muted">{t('webhooks.previousUntil', {time:date(previousUntil)})}</p>}
        <div className="button-row webhook-dialog-actions">
          <button className="btn" type="button" onClick={() => void copy()}><Icon name="copy"/>{t('webhooks.copy')}</button>
          <button className="btn primary" type="button" onClick={close}>{t('webhooks.done')}</button>
          {copied && <span role="status" className="muted">{t('webhooks.copied')}</span>}
        </div>
      </div>
    </WebhookDialog>
  );
}
