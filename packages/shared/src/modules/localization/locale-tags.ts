export const supportedLocales = [
  'en', 'es', 'de', 'ja', 'fr', 'pt-BR', 'ru', 'it', 'nl', 'pl', 'tr', 'id', 'zh-CN', 'fa', 'cs',
] as const;
export type AppLocale = typeof supportedLocales[number];
const localeSet: ReadonlySet<string> = new Set(supportedLocales);

export function matchLocale(tag: string | null | undefined): AppLocale | undefined {
  if (!tag) return;
  try {
    const {language} = new Intl.Locale(tag);
    if (language === 'pt') return 'pt-BR';
    if (language === 'zh') return 'zh-CN';
    if (language === 'in') return 'id';
    if (language === 'prs') return 'fa';
    return localeSet.has(language) ? language as AppLocale : undefined;
  } catch {
    // Browsers and providers can supply malformed language tags.
    return undefined;
  }
}

export function localeDirection(locale: AppLocale): 'ltr' | 'rtl' {
  return locale === 'fa' ? 'rtl' : 'ltr';
}
