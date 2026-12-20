import {createContext, useContext, useEffect, useLayoutEffect, useMemo, useState, type ReactNode} from 'react';
import {
  localizedDateTimeFormat,
  createRegionalFormatters, defaultRegionalFormats, formatIcuMessage, languagePackSchema, localeDirection, packIcuPattern, queryCursorRestartMessage, systemFieldAlias, weekStartFor,
  type AppLocale, type MessageFields, type RegionalFormats,
} from '@taskcup/shared';
import {get} from '../client';
import {createRelativeDayFormatter} from './relative-days';

export type Locale = AppLocale;
export type Dictionary = Record<string, readonly [string, string]>;
// Each module augments the interface beside its own dictionary.
export interface MessageNamespaces {}
export type MessageKey = {
  [N in keyof MessageNamespaces]: `${N}.${keyof MessageNamespaces[N] & string}`;
}[keyof MessageNamespaces];

export function collectMessages(
  sources: Iterable<readonly [string, Dictionary]>,
): Dictionary {
  const result: Dictionary = {};
  for (const [namespace, dictionary] of sources) {
    for (const [local, pair] of Object.entries(dictionary)) {
      const key = namespace + '.' + local;
      if (Object.hasOwn(result, key))
        throw new Error('Duplicate translation ' + key);
      if (!pair[0]?.trim() || !pair[1]?.trim())
        throw new Error('Missing translation ' + key);
      result[key] = pair;
    }
  }
  return result;
}

const bundles = import.meta.glob<{ default: Dictionary }>(
  '../modules/*/messages.ts',
  { eager: true },
);
const messages = collectMessages(
  Object.entries(bundles).map(([path, file]) => [
    path.split('/').at(-2)!,
    file.default,
  ]),
);
const actionKeys = new Map<string, string>();
for (const key of Object.keys(messages)) {
  const action = /^[^.]+\.action\.(.+)$/.exec(key)?.[1];
  if (!action) continue;
  if (actionKeys.has(action)) throw new Error('Duplicate action translation ' + action);
  actionKeys.set(action, key);
}
const errors = new Map<string, string>();
const extraSystemFieldLabels = new Map([
  ['workflow.resolution', 'fields.resolution'], ['query.sprint', 'fields.sprint'],
  ['query.component', 'fields.component'], ['query.attachments', 'fields.attachments'],
  ['query.hierarchyLevel', 'fields.hierarchyLevel'], ['query.team', 'fields.team'],
  ['releases.fixVersions', 'fields.fixVersions'], ['releases.affectedVersions', 'fields.affectedVersions'],
]);
for (const key of Object.keys(messages)) {
  const [, group, code] = key.split('.');
  if (group !== 'error' || !code) continue;
  if (errors.has(code)) throw new Error('Duplicate error translation ' + code);
  errors.set(code, key);
}

type TranslationOverlay = Record<string, string>;
const bundledPacks = import.meta.glob<TranslationOverlay>('./packs/*.ts', {import: 'default'});

function useOverlay(locale: Locale, siteVersion: number | undefined) {
  const [bundled, setBundled] = useState<{locale: Locale; messages: TranslationOverlay}>();
  const [installed, setInstalled] = useState<{locale: Locale; siteVersion: number; messages: TranslationOverlay}>();
  useEffect(() => {
    const load = bundledPacks['./packs/' + locale + '.ts'];
    if (!load) return;
    let active = true;
    void load().then(messages => {
      if (active) setBundled({locale, messages});
    }).catch(() => undefined);
    return () => {active = false;};
  }, [locale]);
  useEffect(() => {
    if (siteVersion === undefined) return;
    let active = true;
    void get<unknown>('/site/language-packs/' + locale, {background: true}).then(raw => {
      const pack = languagePackSchema.safeParse(raw);
      if (active && pack.success && pack.data.locale === locale) {
        setInstalled({locale, siteVersion, messages: pack.data.messages});
      }
    }).catch(() => undefined);
    return () => {active = false;};
  }, [locale, siteVersion]);
  return [
    installed?.locale === locale && installed.siteVersion === siteVersion ? installed.messages : undefined,
    bundled?.locale === locale ? bundled.messages : undefined,
  ] as const;
}

function createLocaleContext(locale: Locale, timeZone: string, regionalFormats: RegionalFormats) {
  try {
    localizedDateTimeFormat(locale, {timeZone});
  } catch {
    timeZone = 'UTC';
  }
  const numbers = new Intl.NumberFormat(locale);
  const relative = regionalFormats.relativeDates && createRelativeDayFormatter(locale, 'auto');
  const dayParts = relative && new Intl.DateTimeFormat('en-CA', {
    calendar: 'gregory', numberingSystem: 'latn', year: 'numeric', month: '2-digit', day: '2-digit', timeZone,
  });
  function localDay(value: Date) {
    const parts = dayParts && Object.fromEntries(dayParts.formatToParts(value).map(part => [part.type, part.value]));
    return parts ? Date.parse(parts.year!.padStart(4, '0') + '-' + parts.month + '-' + parts.day + 'T00:00:00Z') : NaN;
  }
  return {
    locale, timeZone, regionalFormats, firstDayOfWeek: weekStartFor(locale, regionalFormats.firstDayOfWeek),
    direction: localeDirection(locale),
    number: (value: number) => numbers.format(value),
    relativeDate: (value: string, reference = new Date()) => {
      const instant = new Date(value);
      if (!relative || !Number.isFinite(+instant) || !Number.isFinite(+reference)) return undefined;
      const distance = (localDay(instant) - localDay(reference)) / 86_400_000;
      if (Math.abs(distance) < 7) return relative(distance);
    },
    ...createRegionalFormatters(locale, timeZone, regionalFormats),
  };
}
const Context = createContext({
  ...createLocaleContext('ru', 'UTC', defaultRegionalFormats),
  overlays: [] as readonly (TranslationOverlay | undefined)[],
});

export function Language({
  value,
  timeZone = 'UTC',
  regionalFormats = defaultRegionalFormats,
  siteVersion,
  documentLanguage = false,
  children,
}: {
  value: Locale;
  timeZone?: string;
  regionalFormats?: RegionalFormats;
  siteVersion?: number;
  documentLanguage?: boolean;
  children: ReactNode;
}) {
  const context = useMemo(() => createLocaleContext(value, timeZone, regionalFormats), [value, timeZone, regionalFormats]);
  const overlays = useOverlay(value, siteVersion);
  useLayoutEffect(() => {
    if (!documentLanguage) return;
    const root = document.documentElement;
    const previous = {lang: root.lang, dir: root.dir};
    root.lang = value;
    root.dir = context.direction;
    return () => {
      root.lang = previous.lang;
      root.dir = previous.dir;
    };
  }, [context.direction, documentLanguage, value]);
  return <Context.Provider value={{...context, overlays}}>{children}</Context.Provider>;
}
const sourceLanguages = ['ru', 'en'] as const;
const sourceMessageIndex = new Map<AppLocale, 0>([['ru', 0]]);

export function useText() {
  const {overlays, ...context} = useContext(Context);
  function lookup(key: string, fields?: MessageFields) {
    const known = Object.hasOwn(messages, key);
    if (!known && !key.startsWith('query.diagnostic.')) return undefined;
    const issueField = key.startsWith('issues.field.') ? key.slice('issues.field.'.length) : undefined;
    const label = extraSystemFieldLabels.get(key) ??
      (issueField && (issueField === 'number' ? 'fields.key' : systemFieldAlias[issueField] ?? 'fields.' + issueField));
    for (const overlay of overlays) {
      if (label && overlay && Object.hasOwn(overlay, label)) return overlay[label];
      if (overlay && Object.hasOwn(overlay, key)) {
        try {
          return formatIcuMessage(packIcuPattern(overlay[key]!), context.locale, fields);
        } catch {
          // A package can be older than a screen that requires different substitution values.
        }
      }
    }
    if (!known) return undefined;
    const index = sourceMessageIndex.get(context.locale) ?? 1;
    const text = messages[key]![index];
    if (/\{\s*\w+\s*,/.test(text)) return formatIcuMessage(text, sourceLanguages[index], fields);
    return fields ? text.replace(/\{(\w+)\}/g, (token, field: string) =>
      Object.hasOwn(fields, field) ? String(fields[field]) : token) : text;
  }
  return {
    ...context,
    t: (key: MessageKey, fields?: MessageFields) => lookup(key, fields)!,
    lookup,
    actionText: (action: string) => {
      const key = actionKeys.get(action);
      return key ? lookup(key) : undefined;
    },
    errorText: (code: string) => code === 'TQL_CURSOR_RESTART' ? queryCursorRestartMessage(context.locale)
      : code.startsWith('WORKFLOW_FIELD_CLOSED:') ? lookup('workflow.closedFieldsRule', {fields: code.slice(code.indexOf(':') + 1)})!
      : lookup(errors.get(code) ?? 'workspace.error.UNKNOWN')!,
  };
}
