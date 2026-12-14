import { useState } from 'react';
import { useText, type MessageKey } from '../../i18n';
import { Icon } from '../../ui/icon';

export function Copy({value,labelKey='identity.copy'}:{value:string;labelKey?:MessageKey}) {
  const {t} = useText();
  const [copied,setCopied] = useState<string>();
  async function copy(trigger:HTMLButtonElement) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      const field = document.createElement('textarea');
      field.className = 'vcs-clipboard-buffer';
      field.value = value;
      document.body.appendChild(field);
      field.select();
      try {
        if (document.execCommand('copy')) setCopied(value);
      } finally {
        field.remove();
        trigger.focus();
      }
    }
  }
  return <button className="btn vcs-compact-button" type="button" onClick={event=>void copy(event.currentTarget)}>
    <Icon name="copy"/>{t(copied===value?'identity.copied':labelKey)}
  </button>;
}
