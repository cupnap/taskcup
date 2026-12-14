import {localeSchema, type AppLocale} from '@taskcup/shared';

export function localeSql(locale?: AppLocale) {
  const parsed = localeSchema.safeParse(locale);
  return parsed.success ? "'" + parsed.data + "'" : undefined;
}

export function constantText(
  alias: string, language: string | undefined, property: 'name' | 'description' = 'name', translations = alias,
) {
  return language
    ? `localization_constant_value(${translations}.translations,${language},'${property}',${alias}.${property})`
    : alias + '.' + property;
}

export function constantNameMatches(kind: 'type' | 'status' | 'priority' | 'resolution', alias: string, value: string, translations = alias) {
  return `localization_constant_matches('${kind}',${alias}.name,${translations}.translations,${value})`;
}
