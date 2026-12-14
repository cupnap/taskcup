import { useId } from 'react';
import { useText } from '../../i18n';
import { Notice } from '../../ui/components';
import { useKeyboardPreferences } from './commands';

export function modifierLabel() {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl';
}

export function PreferencesFields({initialFocus}: {initialFocus?: boolean}) {
  const {t} = useText();
  const {preferences, change, error} = useKeyboardPreferences();
  const id = useId();
  return <div className="keyboard-preferences">
    <label className="keyboard-preference">
      <input type="checkbox" checked={preferences.enabled} data-keyboard-focus={initialFocus || undefined}
        aria-labelledby={id + '-shortcuts-label'} aria-describedby={id + '-shortcuts'}
        onChange={event => change('enabled', event.target.checked)} />
      <span>
        <strong id={id + '-shortcuts-label'}>{t('keyboard.enabled')}</strong>
        <small id={id + '-shortcuts'}>{t('keyboard.enabledHint', {keys:modifierLabel() + '+K'})}</small>
      </span>
    </label>
    <label className="keyboard-preference">
      <input type="checkbox" checked={preferences.contrast}
        aria-labelledby={id + '-contrast-label'} aria-describedby={id + '-contrast'}
        onChange={event => change('contrast', event.target.checked)} />
      <span>
        <strong id={id + '-contrast-label'}>{t('keyboard.contrast')}</strong>
        <small id={id + '-contrast'}>{t('keyboard.contrastHint')}</small>
      </span>
    </label>
    <Notice error={error} />
  </div>;
}
