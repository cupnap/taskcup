import {localeSchema, supportedLocales, type AppLocale} from '@taskcup/shared';
import type {SelectHTMLAttributes} from 'react';

const localeNames = new Map(supportedLocales.map(locale => [
  locale, new Intl.DisplayNames(locale, {type: 'language'}).of(locale) ?? locale,
]));
export const localeName = (locale: AppLocale) => localeNames.get(locale) ?? locale;

type Props = Omit<SelectHTMLAttributes<HTMLSelectElement>, 'children' | 'defaultValue' | 'onChange' | 'value'> & {
  defaultValue?: AppLocale;
  value?: AppLocale;
  onChange?: (locale: AppLocale) => void;
  inherit?: {label: string; selected: boolean; select: () => void};
};

export function LocaleSelect({onChange, inherit, ...props}: Props) {
  return <select {...props} value={inherit?.selected ? '' : props.value} onChange={(onChange || inherit) && (event => {
    const choice = event.currentTarget.value;
    if (!choice && inherit) return inherit.select();
    const locale = localeSchema.safeParse(choice);
    if (locale.success) onChange?.(locale.data);
  })}>
    {inherit && <option value="">{inherit.label}</option>}
    {supportedLocales.map(locale => <option key={locale} lang={locale} value={locale}>{localeName(locale)}</option>)}
  </select>;
}
