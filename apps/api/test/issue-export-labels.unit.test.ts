import assert from 'node:assert/strict';
import test from 'node:test';
import {issueExportColumnText, supportedLocales} from '@taskcup/shared';
import {localValues, serializeExport} from '../src/modules/export/formats';
import {issueExportMessages} from '../src/modules/export/issue-export-messages';
import {renderIssuePdf} from '../src/modules/export/pdf-issues';
import {inspectPdf} from './pdf-inspect';

test('issue export renders headings and notices for the selected language', () => {
  const german = issueExportMessages('de');
  assert.ok(german, 'German export copy is missing');
  assert.equal(german.title, 'Vorgangsexport');
  for (const [key, value] of Object.entries(issueExportMessages('en'))) {
    assert.notEqual(german[key as keyof typeof german], value);
  }
});

test('export catalogs cover the supported locales and format values with Intl', () => {
  for (const locale of supportedLocales) {
    const copy = issueExportMessages(locale);
    assert.ok(Object.values(copy).every(Boolean), locale);
    assert.ok(issueExportColumnText(locale, 'storyPoints'), locale);
  }
  assert.equal(issueExportColumnText('ja', 'sprint'), 'スプリント');
  assert.equal(localValues('de', 'UTC')(1234.5), new Intl.NumberFormat('de').format(1234.5));
  const date = new Date('2026-01-02T00:00:00Z');
  assert.notEqual(localValues('de', 'UTC')(date), localValues('en', 'UTC')(date));
  assert.match(String(localValues('fa', 'UTC')(date)), /۲۰۲۶/u);
});

test('issue PDF embeds the localized report and column headings', async () => {
  const chunks: Buffer[] = [];
  const language = 'ja';
  const label = issueExportColumnText(language, 'sprint')!;
  async function* rows() {
    yield {sprint: 'Release validation'};
  }
  await renderIssuePdf({
    columns: [{name: 'sprint', label}], rows: rows(), language,
    timeZone: 'UTC', scope: 'full', detailed: false,
  }, async part => {chunks.push(part);});
  const pages = await inspectPdf(Buffer.concat(chunks));
  const text = pages.flatMap(page => page.text.map(item => item.value)).join('\n');
  assert.ok(text.includes(issueExportMessages(language).title), JSON.stringify(text));
  assert.ok(text.includes(label), JSON.stringify(text));
});

test('Persian CSV uses ASCII digits for numbers, dates and keys', () => {
  const csv = serializeExport('csv', [{name: 'key'}, {name: 'points'}, {name: 'due', date: 'day'}], 'fa', 'UTC', 'full');
  const row = csv.row({key: 'SHIP-42', points: 42, due: '2026-01-02'});
  assert.match(row, /^SHIP-42,42,/);
  assert.match(row, /2026/);
  assert.doesNotMatch(row, /[۰-۹]/u);
});

test('Persian PDF renders Gregorian dates and numbers with Persian digits', async () => {
  const chunks: Buffer[] = [];
  async function* rows() {
    yield {key: 'SHIP-42', points: 42, due: '2026-01-02'};
  }
  await renderIssuePdf({
    columns: [{name: 'key'}, {name: 'points'}, {name: 'due', date: 'day'}], rows: rows(), language: 'fa',
    timeZone: 'UTC', scope: 'full', detailed: false,
  }, async part => {chunks.push(part);});
  const pages = await inspectPdf(Buffer.concat(chunks));
  const text = pages.flatMap(page => page.text.map(item => item.value)).join('\n');
  assert.match(text, /SHIP-42/u);
  const glyphs = pages.flatMap(page => page.glyphs.map(item => item.unicode)).join('');
  assert.match(glyphs, /۴۲/u);
  assert.match(glyphs, /۲۰۲۶/u);
});
