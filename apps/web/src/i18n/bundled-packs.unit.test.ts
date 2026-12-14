import {createElement} from 'react';
import {renderToStaticMarkup} from 'react-dom/server';
import {describe, expect, it, vi} from 'vitest';
import {
  compileIcuMessage, formatIcuMessage, localizationKeys, localizationText, notificationKinds,
  packIcuPattern, supportedLocales, type Sprint,
} from '@taskcup/shared';
import {chatMessages} from '../../../api/src/modules/chat/messages';
import {incomingMailKeys} from '../../../api/src/modules/mail/incoming-messages';
import {mailTranslator} from '../../../api/src/modules/mail/messages';
import {notificationMailLabel} from '../../../api/src/modules/mail/notification-messages';
import {Language, type Dictionary} from './index';
import {SprintRemaining} from '../modules/boards/sprint-remaining';
import {exportMessages} from '../modules/forms/export-messages';

const packs = import.meta.glob<{default: Record<string, string>}>('./packs/*.ts', {eager: true});
const apiPacks = import.meta.glob<{default: Record<string, string>}>(
  '../../../api/src/core/api-message-locales/*.ts', {eager: true},
);
const source = import.meta.glob<{default: Dictionary}>('../modules/*/messages.ts', {eager: true});
const canonical = new Map(Object.entries(source).flatMap(([path, dictionary]) =>
  Object.entries(dictionary.default).map(([key, [, text]]) => [path.split('/').at(-2) + '.' + key, text] as const)));
const mainScreenAreas = new Set([
  'workspace', 'views', 'boards', 'query', 'issues', 'workflow', 'projects', 'worklog', 'timeline',
  'plans', 'dashboard', 'report', 'releases', 'notifications', 'identity', 'keyboard', 'editor', 'issue-extras',
]);

// Product names, protocol terms and code examples may use Latin letters in any locale.
const scripts: Readonly<Record<string, RegExp>> = {
  fa: /[\p{Script_Extensions=Arabic}\p{Script=Latin}]/u,
  ja: /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Latin}]/u,
  ru: /[\p{Script_Extensions=Cyrillic}\p{Script=Latin}]/u,
  'zh-CN': /[\p{Script_Extensions=Han}\p{Script=Latin}]/u,
};

const mailKeys = [
  'digest', 'openIssue', 'openBoard', 'openRelease', 'preferences', 'readMore', 'openComment', 'reply',
  'verification.subject', 'verification.body', 'share.subject', 'share.heading', ...incomingMailKeys,
  ...['invitation', 'password-reset', 'token-verification', 'sso-grace', 'sso-claimed', 'sso-released',
    'new-device', 'password-changed', 'token-created', 'factor-changed', 'oauth-refresh-reuse', 'oauth-code-reuse',
    'factor-reset'].flatMap(kind => ['subject', 'body'].map(section => `security.${kind}.${section}`)),
];

type Ast = ReturnType<ReturnType<typeof compileIcuMessage>['getAst']>;
function missingPluralCategories(nodes: Ast, locale: string): string[] {
  const missing: string[] = [];
  for (const node of nodes) {
    if ('pluralType' in node) {
      const {pluralCategories} = new Intl.PluralRules(locale, {type: node.pluralType}).resolvedOptions();
      for (const category of pluralCategories) {
        if (!Object.hasOwn(node.options, category)) missing.push(node.value + ':' + category);
      }
    }
    if ('options' in node)
      for (const branch of Object.values(node.options)) missing.push(...missingPluralCategories(branch.value, locale));
    if ('children' in node) missing.push(...missingPluralCategories(node.children, locale));
  }
  return missing;
}

function dictionaryFor(locale: string) {
  return packs['./packs/' + locale + '.ts']!.default;
}

function localized(locale: string, key: string, fields: Record<string, string | number>) {
  return formatIcuMessage(packIcuPattern(dictionaryFor(locale)[key]!), locale, fields);
}

function argumentsUsed(nodes: Ast): string[] {
  const names: string[] = [];
  for (const node of nodes) {
    if ('options' in node) {
      const selectors = 'pluralType' in node ? [] : Object.keys(node.options).sort();
      names.push([node.value, node.type, ...selectors, ...('pluralType' in node ? [node.pluralType, node.offset] : [])].join(':'));
      if ('pluralType' in node) {
        names.push(...Object.keys(node.options).filter(selector => selector.startsWith('=')).map(selector => 'selector:' + node.value + ':' + selector));
      }
      for (const branch of Object.values(node.options)) names.push(...argumentsUsed(branch.value));
    } else if ('children' in node) {
      names.push(...argumentsUsed(node.children));
    } else if (node.type !== 0 && 'value' in node) {
      names.push(node.value + ':' + node.type);
    }
  }
  return [...new Set(names)].sort();
}

function argumentShape(pattern: string, locale: string) {
  const entries = /[{}]/.test(pattern) ? argumentsUsed(compileIcuMessage(packIcuPattern(pattern), locale).getAst()) : [];
  return {
    arguments: entries.filter(arg => !arg.startsWith('selector:')).join(', '),
    selectors: entries.filter(arg => arg.startsWith('selector:')),
  };
}

describe('bundled interface translations', () => {
  it('keeps stray leading and dangling punctuation out of main-screen messages', () => {
    const punctuation = [/^\s*·/u, /[,，、;；]\s*$/u];
    const invalid: string[] = [];
    for (const [filename, {default: messages}] of Object.entries(packs)) {
      for (const [key, text] of Object.entries(messages)) {
        if (!mainScreenAreas.has(key.split('.')[0]!)) continue;
        const english = canonical.get(key) ?? '';
        if (punctuation.some(pattern => pattern.test(text) && !pattern.test(english))) invalid.push(`${filename} ${key}`);
      }
    }
    expect(invalid).toEqual([]);
  });

  it('renders Persian sprint countdowns with Persian digits and the correct relative day', () => {
    const sprint: Sprint = {
      id: 'sprint-1', boardId: 'board-1', projectId: 'project-1', name: 'Sprint 1', goal: '', status: 'active',
      startDate: '2026-03-20', endDate: '2026-03-30', startedAt: null, completedAt: null,
      createdAt: '2026-03-01T00:00:00Z',
    };
    vi.useFakeTimers();
    try {
      for (const [today, expected] of [
        ['2026-03-09', '۲۱ روز دیگر'], ['2026-03-21', '۹ روز دیگر'], ['2026-03-29', 'فردا'],
        ['2026-03-30', 'امروز'], ['2026-03-31', 'دیروز'], ['2026-04-02', '۳ روز پیش'],
      ]) {
        vi.setSystemTime(new Date(`${today}T12:00:00Z`));
        const countdown = createElement(SprintRemaining, {sprint, timeZone: 'UTC'});
        expect(renderToStaticMarkup(createElement(Language, {value: 'fa', children: countdown}))).toContain(expected);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('labels bulk issue completion, form export and relay headers by the action they perform', () => {
    expect(localized('de', 'webhooks.event.bulk.completed', {})).toBe('Sammelaktion abgeschlossen');
    expect(localized('pl', 'webhooks.event.bulk.completed', {})).toBe('Zakończono operację zbiorczą');
    expect(localized('pl', 'forms.exportTemplate', {name: 'Zgłoszenie ładunku'}))
      .toBe('Eksportuj odpowiedzi z formularza „Zgłoszenie ładunku”');
    expect(localized('pl', 'incidents.relayAuthorization', {header: 'Authorization'}))
      .toBe('Dodaj nagłówek Authorization do webhooka źródłowego i użyj odrębnego sekretu bramy w wartości nagłówka.');
  });

  it('keeps form export commands actionable and the TQL example valid in every locale', () => {
    expect(localized('pl', 'forms.exportResponses', {})).toBe('Eksportuj odpowiedzi');
    expect(localized('de', 'webhooks.event.rest.rank.changed', {})).toBe('Reihenfolge der Vorgänge geändert');
    for (const locale of supportedLocales) {
      const hint = locale === 'ru' ? exportMessages.exportTqlHint![0]
        : locale === 'en' ? exportMessages.exportTqlHint![1]
          : localized(locale, 'forms.exportTqlHint', {});
      expect(hint, locale).toContain('labels = urgent');
    }
  });

  it('covers the full catalogue in every built-in language', () => {
    const expected = [...canonical.keys()];
    const incomplete = supportedLocales.flatMap(locale => {
      if (locale === 'en' || locale === 'ru') return [];
      const pack = packs['./packs/' + locale + '.ts']?.default;
      const missing = expected.filter(key => !pack?.[key]?.trim());
      const extra = Object.keys(pack ?? {}).filter(key => !canonical.has(key));
      return missing.length || extra.length
        ? [`${locale}: ${expected.length - missing.length}/${expected.length}, ${extra.length} unknown; first missing: ${missing.slice(0, 3).join(', ')}`]
        : [];
    });
    expect(incomplete).toEqual([]);
  });

  it('uses the expected writing system and contains no broken tokens or untranslated keys', () => {
    const invalid: string[] = [];
    for (const locale of supportedLocales) {
      const allowed = scripts[locale] ?? /\p{Script=Latin}/u;
      const translateMail = mailTranslator({language: locale});
      const catalogs = {
        web: Object.fromEntries(Object.entries(packs[`./packs/${locale}.ts`]?.default ?? {}).filter(([key, text]) =>
          // The language picker displays the Russian endonym in every locale.
          !key.startsWith('ai.') && !(key === 'identity.ru' && text === canonical.get(key)))),
        api: apiPacks[`../../../api/src/core/api-message-locales/${locale}.ts`]?.default ?? {},
        chat: chatMessages[locale],
        mail: Object.fromEntries([
          ...mailKeys.map(key => [key, translateMail(key, '')] as const).filter(([, text]) => text),
          ...localizationKeys.map(key => [key, localizationText(locale, key)!] as const),
          ...notificationKinds.map(kind => [kind, notificationMailLabel(locale, kind, '')] as const)
            .filter(([, text]) => text),
        ]),
      };
      for (const [surface, catalog] of Object.entries(catalogs)) {
        for (const [key, text] of Object.entries(catalog)) {
          const foreign = new Set((text.match(/\p{L}/gu) ?? []).filter(letter => !allowed.test(letter)));
          if (foreign.size) invalid.push(`${locale} ${surface} ${key}: ${[...foreign].join('')}`);
          if (!text.trim() || /<unk>|\uFFFD/u.test(text)) invalid.push(`${locale} ${surface} ${key}: broken text`);
          if (/"\s*,\s*"\d+_\w+"\s*:/u.test(text)) invalid.push(`${locale} ${surface} ${key}: leaked batch key`);
          if (surface === 'web' && canonical.has(text) && canonical.get(key) !== text) {
            invalid.push(`${locale} ${surface} ${key}: untranslated key ${text}`);
          }
        }
      }
    }
    expect(invalid).toEqual([]);
  });

  it('preserves fixed formats, paths and numeric values in bundled instructions', () => {
    const instructions = [
      ['plugins.emptyHelp', /\bZIP\b/iu],
      ['plugins.error.PLUGIN_SQL_ROLE_UNAVAILABLE', /\bmake plugin-sql-roles\b/u],
      ['mail.authservHint', /\bAuthentication-Results\b/u],
      ['automation.limitHint', /(?<!\p{Nd})[0٠۰０](?!\p{Nd})/u],
      ['issue-config.colorHint', /#RRGGBB/u],
      ['vcs.githubUrlHint', /\/api\/v3/u],
    ] as const;
    for (const [filename, pack] of Object.entries(packs)) {
      for (const [key, literal] of instructions) {
        expect(pack.default[key], `${filename} ${key}`).toMatch(literal);
      }
    }
  });

  it('preserves source ICU arguments in every bundled translation', () => {
    const patterns = new Map([...canonical].map(([key, pattern]) => [
      key, argumentShape(pattern, 'en'),
    ]));
    const invalid: string[] = [];
    for (const [filename, pack] of Object.entries(packs)) {
      const locale = filename.split('/').at(-1)!.slice(0, -3);
      for (const [key, pattern] of Object.entries(pack.default)) {
        const source = patterns.get(key);
        if (!source) {
          invalid.push(locale + ' ' + key + ' is unknown');
          continue;
        }
        const args = argumentShape(pattern, locale);
        if (args.arguments !== source.arguments || source.selectors.some(selector => !args.selectors.includes(selector))) {
          invalid.push(locale + ' ' + key + ' expected ' + JSON.stringify(source) + ' but found ' + JSON.stringify(args));
        }
      }
    }
    expect(invalid).toEqual([]);
  });

  it('keeps product names and chat commands exactly as their owners write them', () => {
    const translatable = new Set([
      'admin-settings.dateIso', 'automation.cloud', 'automation.dataCenter',
      'boards.viewWipUsage', 'workspace.email',
    ]);
    const properNames = Object.entries(source).flatMap(([path, dictionary]) => Object.entries(dictionary.default)
      .filter(([, [russian, english]]) => russian === english && /[A-Za-z]{2}/.test(english.replace(/\{[^}]*\}/g, '')))
      .map(([key, [, english]]) => [path.split('/').at(-2) + '.' + key, english] as const))
      .filter(([key]) => !translatable.has(key));
    const altered = Object.entries(packs).flatMap(([filename, pack]) => properNames
      .filter(([key, name]) => pack.default[key] !== undefined && pack.default[key] !== name)
      .map(([key, name]) => [key, name, filename.split('/').at(-1)!.slice(0, -3), pack.default[key]].join(' | ')));
    expect(altered).toEqual([]);
  });

  it('covers the locale’s cardinal and ordinal ICU categories', () => {
    const catalogs = [
      ...Object.entries(packs).map(([filename, pack]) => [filename.split('/').at(-1)!.slice(0, -3), pack.default] as const),
      ...([['ru', 0], ['en', 1]] as const).map(([locale, index]) => [locale, Object.fromEntries(Object.entries(source)
        .flatMap(([path, dictionary]) => Object.entries(dictionary.default)
          .map(([key, pair]) => [path.split('/').at(-2) + '.' + key, pair[index]])))] as const),
    ];
    const missing = catalogs.flatMap(([locale, catalog]) => Object.entries(catalog).flatMap(([key, pattern]) => {
      if (!/\b(?:plural|selectordinal)\b/.test(pattern)) return [];
      const problems = missingPluralCategories(compileIcuMessage(packIcuPattern(pattern), locale).getAst(), locale);
      return problems.map(problem => locale + ' ' + key + ' ' + problem);
    }));
    expect(missing).toEqual([]);
  });

  it('inflects Polish template item counts and selects singular and plural restoration prompts in Persian', () => {
    expect([1, 2, 5, 22].map(count => localized('pl', 'issues.editor.templateItems', {count})))
      .toEqual(['1 pozycja', '2 pozycje', '5 pozycji', '22 pozycje']);
    const prompt = (count: number) => localized('fa', 'issue-ops.restoreSelectionPrompt', {count, key: 'SHIP-27'});
    expect(prompt(1)).toContain('SHIP-27');
    expect(prompt(0)).toBe('کار انتخاب‌شده بازیابی شود؟');
    expect(prompt(2)).toBe('کارهای انتخاب‌شده (۲) بازیابی شوند؟');
  });

  it('inflects counts in dashboard, report and template limit messages', () => {
    expect(localized('pl', 'dashboard.periodSummary', {days: 5})).toBe('Ostatnie 5 dni');
    expect(localized('pl', 'report.sampleCount', {count: 1, total: 3})).toBe('Pokazano 1 z 3 zgłoszeń');
    expect(localized('pl', 'editor.limitHint', {max: 2, items: 5})).toBe(
      'Limit szablonów na projekt: 2 · Limit pozycji na szablon: 5.',
    );
  });

  it('uses the project glossary for reports, releases, links and work item configuration', () => {
    expect(dictionaryFor('de')).toMatchObject({'report.tab': 'Berichte', 'notifications.title': 'Benachrichtigungen'});
    expect(dictionaryFor('pl')).toMatchObject({
      'issue-ops.copiedLink': 'Odnośnik skopiowany', 'issue-ops.shareLink': 'Link do zgłoszenia',
    });
    expect(dictionaryFor('pl')).toMatchObject({'report.tab': 'Raporty', 'releases.title': 'Wydania'});
    expect(dictionaryFor('fr')).toMatchObject({
      'customfields.selectType': 'Sélectionnez au moins un type de ticket.',
      'issue-config.level.standard': 'Ticket standard',
      'issue-ops.changeType': 'Changer le type de ticket',
      'permissions.commentIssues': 'Commenter des tickets',
      'identity.accessRequests': 'Demandes d’accès',
      'admin-settings.subtasks': 'Sous-tâches',
    });
  });
  it('uses Polish terminology for settings, archiving, links and releases', () => {
    const polish = dictionaryFor('pl');
    expect(Object.entries(polish).filter(([key, text]) => key !== 'identity.ru' && /\p{Script=Cyrillic}/u.test(text)))
      .toEqual([]);
    expect(polish).toMatchObject({
      'automation.limits': 'Ustawienia limitów',
      'issue-extras.environment': 'Środowisko',
      'links.external': 'Zasoby zewnętrzne',
      'issue-ops.archivedDescription': 'Ten element jest tylko do odczytu. Przywróć go, aby wprowadzić zmiany.',
      'releases.affectedVersions': 'Wersje, których dotyczy zgłoszenie',
    });
  });

  it('uses Polish terminology for properties, queue status and disabled webhooks', () => {
    const polish = dictionaryFor('pl');
    expect(Object.values(polish).filter(text => /Свойств|Стаття попередження|Інтернет відключений/iu.test(text))).toEqual([]);
    expect(polish).toMatchObject({
      'issue-extras.entityProperty': 'Właściwość zgłoszenia',
      'mail.queueFilter': 'Stan',
      'mail.queueColumn.state': 'Stan',
      'webhooks.error.WEBHOOK_DISABLED': 'Webhook jest wyłączony.',
    });
  });

  it('uses the Polish webhook term across navigation, system settings and operations', () => {
    expect(dictionaryFor('pl')).toMatchObject({
      'webhooks.title': 'Webhooki',
      'integrations-overview.webhooks.title': 'Webhooki',
      'integrations-overview.webhooks.webhooks': 'Webhooki systemowe',
      'observability.component.webhooks': 'Webhooki',
      'webhooks.create': 'Utwórz webhook',
      'webhooks.remove': 'Usuń webhook',
      'webhooks.empty': 'Nie ma jeszcze webhooków',
      'webhooks.endpoint': 'Docelowy adres URL',
      'webhooks.action.webhook.project.manage': 'Zarządzanie webhookami projektu',
    });
  });

  it('describes the two alternative directory token permissions in the token UI', () => {
    const key = 'integrations.error.DIRECTORY_TOKEN_SCOPE_FORBIDDEN';
    expect(dictionaryFor('de')[key]).toContain('Administratoren für den Benutzerzugriff und Produktadministratoren');
    expect(dictionaryFor('ja')[key]).toContain('ユーザーアクセス管理者または製品管理者');
    expect(dictionaryFor('tr')[key]).toContain('Kullanıcı erişimi yöneticileri ve ürün yöneticileri');
  });

  it('ships exactly the supported web and API packs and complete chat catalogues', () => {
    const names = (catalog: Record<string, unknown>) => Object.keys(catalog).map(path => path.split('/').at(-1)!.slice(0, -3)).sort();
    expect(names(packs)).toEqual(supportedLocales.filter(locale => locale !== 'en' && locale !== 'ru').sort());
    expect(names(apiPacks)).toEqual(supportedLocales.filter(locale => locale !== 'en').sort());
    expect(Object.keys(chatMessages).sort()).toEqual([...supportedLocales].sort());
    for (const [filename, pack] of Object.entries(packs)) {
      expect(pack.default['workspace.projects'], filename).toBeTruthy();
      expect(pack.default['identity.login'], filename).toContain('{name}');
    }
  });

  it('supplies Chinese and Persian translations in their expected scripts', () => {
    expect(dictionaryFor('zh-CN')['issues.createIssue']).toBe('创建事项');
    expect(dictionaryFor('fa')['workspace.projects']).toBe('پروژه‌ها');
    const persian = Object.values(dictionaryFor('fa'));
    expect(persian.join('')).toMatch(/پ.*چ.*ژ.*گ/u);
    expect(persian.filter(text => /[كي\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(text))).toEqual([]);
  });

  it('localizes regional settings and pack installation in every bundled language', () => {
    for (const [filename, pack] of Object.entries(packs)) {
      expect(pack.default, filename).toMatchObject({
        'admin-settings.localization':expect.any(String),
        'admin-settings.formatPreview':expect.any(String),
        'admin-settings.dateFormat':expect.any(String),
        'admin-settings.firstDayOfWeek':expect.any(String),
        'admin-settings.installPack':expect.any(String),
        'admin-settings.error.INVALID_LANGUAGE_PACK':expect.any(String),
        'identity.inheritRegionalFormats':expect.any(String),
      });
      expect(pack.default['admin-settings.confirmRemovePack'], filename).toContain('{name}');
    }
  });
});
