import {useEffect, useId, useRef, type ReactNode} from 'react';
import {useText} from '../../i18n';
import {Icon} from '../../ui/icon';

export function SecurityDialog({title, close, busy, children, focusAfterClose}: {
  title: string; close: () => void; busy?: boolean; children: ReactNode; focusAfterClose?: () => HTMLElement | null;
}) {
  const {t} = useText();
  const heading = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const node = dialog.current;
    const previous = document.activeElement;
    node?.showModal();
    node?.querySelector<HTMLElement>('[data-dialog-focus]')?.focus();
    return () => {
      node?.close();
      const target = focusAfterClose?.() ?? previous;
      if (target instanceof HTMLElement && target.isConnected) target.focus({preventScroll:true});
    };
  }, [focusAfterClose]);
  return <dialog ref={dialog} className="security-dialog" aria-labelledby={heading} onCancel={event => {
    event.preventDefault();
    if (!busy) close();
  }}>
    <header>
      <h2 id={heading}>{title}</h2>
      <button className="icon-btn" type="button" aria-label={t('workspace.close')} onClick={close} disabled={busy}>
        <Icon name="close" />
      </button>
    </header>
    <div className="security-dialog-body">{children}</div>
  </dialog>;
}
