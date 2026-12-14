import assert from 'node:assert/strict';
import test from 'node:test';
import {formExportRequestSchema, formLinkSchema, type AppLocale} from '@taskcup/shared';
import {chartPoints} from '../src/modules/ai-drafts/insights';
import {analyticsText} from '../src/modules/export/analytics-messages';
import {renderCollector} from '../src/modules/forms/public-widget';
import {responseWorkbookLabels} from '../src/modules/forms/response-documents';
import {renderMail} from '../src/modules/mail/template';

test('analytics report uses the board terminology in the selected language', () => {
  assert.equal(analyticsText('de', 'sprint'), 'Sprint-Bericht');
  assert.equal(analyticsText('de', 'points'), 'Story Points');
});

test('insights translate the aggregated chart bucket and retain its total', () => {
  const status = Array.from({length: 51}, (_, index) => ({label: String(index), count: 2}));
  const charts = {status, priority: [], type: [], assignee: []};
  assert.deepEqual(chartPoints(charts, 'status', 'de').at(-1), {label: 'Andere Werte', count: 4});
});

test('form export accepts the selected language and localizes the response status', () => {
  assert.ok(formExportRequestSchema.safeParse({language: 'ja'}).success);
  const {header, status} = responseWorkbookLabels('de', 'submitted');
  assert.equal(header[2], 'Status');
  assert.equal(status, 'Eingereicht');
});

test('public form renders Persian labels and direction while preserving the original form title', () => {
  const form = formLinkSchema.parse({
    id: '00000000-0000-4000-8000-000000000001', name: 'Engineering feedback',
    description: '', access: 'public', version: 1, fields: [],
  });
  const html = renderCollector({
    form, buttonText: 'Send', grant: 'test-grant', parent: 'https://example.test',
    nonce: 'example-nonce', language: 'fa', environment: ['browser'],
  });
  assert.match(html, /<html lang="fa" dir="rtl">/);
  assert.match(html, /Engineering feedback/);
  assert.match(html, /نام مرورگر/);
  assert.doesNotMatch(html, /Your email/);
});

test('activity summary subject follows the recipient language', () => {
  const mail = (language: AppLocale) => renderMail({
    language, zone: 'UTC', digest: false, summary: true,
    groups: [{title: 'Example issue', url: 'https://example.test', at: new Date(0), counts: {}}],
  });
  assert.notEqual(mail('ja').subject, mail('en').subject);
  assert.match(mail('ja').subject, /課題/);
});
