import {RuleTester} from 'eslint';
import {describe, it} from 'node:test';
import {parser} from 'typescript-eslint';
import {bilingualDictionary} from './bilingual-dictionary.mjs';

RuleTester.describe = describe;
RuleTester.it = it;

const filename = 'messages.fixture.tsx';
new RuleTester({languageOptions: {parser, parserOptions: {ecmaFeatures: {jsx: true}}}}).run(
  'bilingual-dictionary', bilingualDictionary, {
    valid: [
      'const copy = {ru: russian, en: english, de: german};',
      'const copy = {ru: russian, en: english, ...otherLocales};',
      'const copy = {en: english};',
      'const copy = {enabled: true, source: "en"};',
      'type ManifestTitle = {ru: string; en: string};',
    ].map(code => ({code, filename})),
    invalid: [
      'const copy = {ru: russian, en: english};',
      'const copy = {"en": english, "ru": russian};',
      'const copy = {["en"]: english, ["ru"]: russian};',
      'const copy = {ru, en};',
      'const copy = {label: {ru: russian, en: english}};',
      'const copy = {en: {title: "Title"}, ru: russian} as const;',
      '<button data-copy={{ru: russian, en: english}} />;',
    ].map(code => ({code, filename, errors: [{messageId: 'messages'}]})).concat([
      "const preferred = language ?? 'ru';",
      "const preferred = locale || 'ru';",
      "function choose(fallback = 'ru') {}",
      "const title = language === 'ru' ? 'Задача' : 'Task';",
      "const title = isRussian ? copy.ru : copy.en;",
      "const title = bilingualText(locale, copy);",
    ].map(code => ({code, filename, errors: [{messageId: 'messages'}]}))),
  },
);
