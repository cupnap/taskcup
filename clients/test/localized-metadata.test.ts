import assert from 'node:assert/strict';
import {existsSync, readdirSync, readFileSync} from 'node:fs';
import test from 'node:test';
import {language, messages} from '../shared/messages.ts';
import {supportedLocales} from '../../packages/shared/src/modules/localization/schemas.ts';
import {pluginModuleTitle, pluginTitlesSchema} from '../../packages/shared/src/modules/plugins/titles.ts';

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as unknown;
}

test('VS Code contribution messages cover every supported locale', () => {
  const files = readdirSync(new URL('../vscode/', import.meta.url)).filter(file => /^package\.nls(?:\..+)?\.json$/.test(file));
  assert.deepEqual(files.sort(), supportedLocales.map(locale =>
    locale === 'en' ? 'package.nls.json' : `package.nls.${locale.toLowerCase()}.json`).sort());
  const english = readJson('../vscode/package.nls.json') as Record<string, string>;
  for (const locale of supportedLocales) {
    if (locale === 'en') continue;
    const messages = readJson(`../vscode/package.nls.${locale.toLowerCase()}.json`) as Record<string, string>;
    assert.deepEqual(Object.keys(messages).sort(), Object.keys(english).sort(), locale);
    assert.ok(Object.values(messages).every(message => message.trim()), locale);
    assert.notDeepEqual(messages, english, locale);
  }
});

test('every bundled plugin module title covers exactly the supported locales', () => {
  const plugins = new URL('../../plugins/', import.meta.url);
  for (const entry of readdirSync(plugins, {withFileTypes: true})) {
    if (!entry.isDirectory()) continue;
    const path = `../../plugins/${entry.name}/taskcup/manifest.json`;
    if (!existsSync(new URL(path, import.meta.url))) continue;
    const manifest = readJson(path) as {modules: {key: string; title: unknown}[]};
    for (const module of manifest.modules) {
      const location = entry.name + '/' + module.key;
      const titles = pluginTitlesSchema.parse(module.title);
      assert.deepEqual(Object.keys(titles).sort(), [...supportedLocales].sort(), location);
      for (const locale of supportedLocales)
        assert.equal(pluginModuleTitle(titles, locale), titles[locale], location + ' ' + locale);
    }
  }
});

test('client runtime messages cover every language and resolve regional variants', () => {
  assert.deepEqual(Object.keys(messages).sort(), [...supportedLocales].sort());
  assert.equal(language('es-MX'), 'es');
  assert.equal(messages[language('es-MX')].project, 'Proyecto');
  assert.equal(language('sw'), 'en');
  assert.equal(language('ru-RU'), 'ru');
});

test('JetBrains bundles cover the supported languages and all runtime keys', () => {
  const bundleDir = new URL('../jetbrains/src/main/resources/messages/', import.meta.url);
  const files = readdirSync(bundleDir);
  const keys = (file: string) => Object.keys(Object.fromEntries(readFileSync(new URL(file, bundleDir), 'utf8')
    .trim().split('\n').map(line => line.split('=', 2)))).sort();
  const base = keys('TaskcupBundle.properties');
  const bundles = supportedLocales.map(locale => locale === 'en'
    ? 'TaskcupBundle.properties' : 'TaskcupBundle_' + locale.replace('-', '_') + '.properties');
  assert.deepEqual(files.sort(), bundles.sort());
  for (const bundle of bundles) assert.deepEqual(keys(bundle), base, bundle);
});

test('Outlook manifest copy covers the supported languages', () => {
  const manifest = readFileSync(new URL('../outlook/manifest.xml', import.meta.url), 'utf8');
  assert.match(manifest, /<DefaultLocale>en-US<\/DefaultLocale>/);
  for (const prefix of ['', 'bt:']) {
    const locales = [...manifest.matchAll(new RegExp('<' + prefix + 'Override Locale="([^"]+)"', 'g'))]
      .map(match => language(match[1]!));
    assert.deepEqual(locales.sort(), supportedLocales.filter(locale => locale !== 'en').sort());
  }
});
