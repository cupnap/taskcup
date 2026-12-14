import {useState} from 'react';
import type {AppLocale, IssueConstantTranslations} from '@taskcup/shared';
import {useText} from '../../i18n';
import {Field, Input} from '../../ui/components';
import {LocaleSelect} from '../../ui/LocaleSelect';

export function ConstantTranslations({value, onChange, description = true}: {
  value: IssueConstantTranslations;
  onChange: (value: IssueConstantTranslations) => void;
  description?: boolean;
}) {
  const {t, locale} = useText();
  const [language, select] = useState<AppLocale>(locale);
  const [open, setOpen] = useState(false);
  const [drafts, setDrafts] = useState(value);
  const translation = drafts[language] ?? {};
  function change(patch: Partial<typeof translation>) {
    const updated = {...drafts, [language]: {...translation, ...patch}};
    setDrafts(updated);
    onChange(Object.fromEntries(Object.entries(updated).flatMap(([locale, entry]) => {
      const name = entry.name?.trim() ? entry.name : undefined;
      return name || entry.description ? [[locale, {name, description: entry.description}]] : [];
    })));
  }
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t('admin-settings.localization')}</summary>
    {open && <>
      <Field label={t('identity.language')}>
        <LocaleSelect value={language} onChange={select} />
      </Field>
      <Input label={t('issue-config.name')} value={translation.name ?? ''} lang={language} dir="auto" maxLength={120}
        onChange={event => change({name: event.target.value})} />
      {description && <Field label={t('issue-config.description')}>
        <textarea value={translation.description ?? ''} lang={language} dir="auto" rows={2} maxLength={2000}
          onChange={event => change({description: event.target.value || undefined})} />
      </Field>}
    </>}
  </details>;
}
