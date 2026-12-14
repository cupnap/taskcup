import type { WebFeature } from '../../feature';
import { useText } from '../../i18n';
import { PreferencesFields } from './PreferencesFields';

function AccessibilityPreferences() {
  const {t} = useText();
  return <section className="panel stack">
    <h2>{t('keyboard.accessibility')}</h2>
    <p className="muted">{t('keyboard.profilePreferences')}</p>
    <PreferencesFields />
  </section>;
}

export default {profileSlot:<AccessibilityPreferences />} satisfies WebFeature;
