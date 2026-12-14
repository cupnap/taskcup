import {globSync, readFileSync} from 'node:fs';
import {basename} from 'node:path';
import ts from 'typescript';
import {expect, it} from 'vitest';

const forms = {
  cs: ['Taskcup', 'Taskcupu', 'Taskcupem'],
  de: ['Taskcup'], en: ['Taskcup', "Taskcup's", 'Taskcup’s'], es: ['Taskcup'],
  fr: ['Taskcup'], it: ['Taskcup'], ja: ['Taskcup'], id: ['Taskcup'], fa: ['Taskcup'],
  nl: ['Taskcup'], pl: ['Taskcup', 'Taskcupu', 'Taskcupie', 'Taskcupem'],
  'pt-BR': ['Taskcup'], ru: ['Taskcup'],
  tr: ['Taskcup', "Taskcup'ı", "Taskcup'a", "Taskcup'ta", "Taskcup'taki", "Taskcup'tan", "Taskcup'ın"],
  'zh-CN': ['Taskcup'],
} as const;
type Locale = keyof typeof forms;

function isLocale(value: string): value is Locale {
  return Object.hasOwn(forms, value);
}

const sources = [
  'apps/web/src/i18n/packs/*.ts',
  'apps/web/src/modules/**/*messages.ts',
  'apps/api/src/core/api-message-locales/*.ts',
  'apps/api/src/modules/chat/messages*.ts',
  'apps/api/src/modules/mail/**/*messages*.ts',
  'apps/api/src/modules/mail/security*.ts',
  'apps/api/src/modules/mail/template.ts',
  'apps/api/src/modules/users/export-labels.ts',
  'apps/api/src/modules/vcs/smart-locales.ts',
  'packages/shared/src/modules/localization/text*.ts',
  'clients/shared/messages.ts',
];

function invalidForms(text: string, locale: Locale) {
  const spelling = /Taskcup[\p{Script=Latin}\p{Script=Cyrillic}\p{M}]*(?:['’][\p{Script=Latin}\p{M}]+)?/gu;
  const permitted: readonly string[] = forms[locale];
  return Array.from(text.matchAll(spelling), ([word]) => word)
    .filter(word => !permitted.includes(locale === 'tr' ? word.replace('’', "'") : word));
}

function inspectTranslations(path: string) {
  const contents = readFileSync(path, 'utf8');
  const source = ts.createSourceFile(path, contents, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];
  const paired = path.startsWith('apps/web/src/modules/');
  const fileLocale = basename(path, '.ts');

  function visit(node: ts.Node, locale: Locale) {
    if (ts.isPropertyAssignment(node)) {
      const {name, initializer} = node;
      const key = ts.isIdentifier(name) || ts.isStringLiteral(name) ? name.text : '';
      visit(initializer, !paired && isLocale(key) ? key : locale);
      return;
    }
    if (paired && ts.isArrayLiteralExpression(node) && node.elements.length === 2) {
      node.elements.forEach((value, index) => visit(value, index === 0 ? 'ru' : 'en'));
      return;
    }
    if (ts.isConditionalExpression(node) && node.condition.getText(source) === 'ru') {
      visit(node.whenTrue, 'ru');
      visit(node.whenFalse, 'en');
      return;
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      for (const spelling of invalidForms(node.text, locale)) {
        const {line} = source.getLineAndCharacterOfPosition(node.getStart(source));
        errors.push(`${path}:${line + 1} (${locale}) ${spelling}`);
      }
    }
    ts.forEachChild(node, child => visit(child, locale));
  }

  visit(source, isLocale(fileLocale) ? fileLocale : 'en');
  return errors;
}

function inspectClientTranslations() {
  const files = [
    ...globSync('clients/jetbrains/src/main/resources/messages/*.properties'),
    ...globSync('clients/vscode/package.nls*.json'),
  ].sort();
  return files.flatMap(path => {
    const tag = /(?:\.nls\.|_)([a-z-]+)\.(?:json|properties)$/iu.exec(basename(path))?.[1]?.toLowerCase();
    const locale = (Object.keys(forms) as Locale[]).find(language => language.toLowerCase() === tag) ?? 'en';
    const contents = readFileSync(path, 'utf8');
    const entries = path.endsWith('.json') ? Object.values(JSON.parse(contents) as Record<string, string>) :
      contents.split('\n').flatMap(line => /^\s*[^#!\s][^=]*=(.*)$/u.exec(line)?.[1] ?? []);
    return entries.flatMap(entry => invalidForms(entry, locale).map(word => `${path} (${locale}) ${word}`));
  });
}

it('uses only the permitted forms of Taskcup in each locale', () => {
  expect([...sources.flatMap(pattern => globSync(pattern).sort().flatMap(inspectTranslations)), ...inspectClientTranslations()])
    .toEqual([]);
});
