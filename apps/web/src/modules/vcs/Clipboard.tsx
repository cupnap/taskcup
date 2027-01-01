import { useState } from 'react';
import { useText, type MessageKey } from '../../i18n';
import { Icon } from '../../ui/icon';

// Runs inside the click itself, so the copy finishes before a link opened by the same click takes the focus.
export function copySelection(value:string) {
  const active = document.activeElement;
  const field = document.createElement('textarea');
  field.className = 'vcs-clipboard-buffer';
  field.value = value;
  document.body.appendChild(field);
  field.focus();
  field.select();
  try {
    return document.execCommand('copy');
  } finally {
    field.remove();
    if (active instanceof HTMLElement) active.focus();
  }
}

export function Copy({value,labelKey='identity.copy'}:{value:string;labelKey?:MessageKey}) {
  const {t} = useText();
  const [copied,setCopied] = useState<string>();
  async function copy(trigger:HTMLButtonElement) {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(value);
    } catch {
      if (copySelection(value)) setCopied(value);
      trigger.focus();
    }
  }
  return <button className="btn vcs-compact-button" type="button" onClick={event=>void copy(event.currentTarget)}>
    <Icon name="copy"/>{t(copied===value?'identity.copied':labelKey)}
  </button>;
}
