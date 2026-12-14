import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultMailPreferences} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('mail uses the installed pack and fills omitted keys from built-in translations', async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, format: 'html', timing: 'immediate'});
  await response(await f.request(f.admin, '/admin/settings/language-packs/pt-BR', 'PUT', {
    version: 1, messages: {'mail.template.openIssue': 'Consultar o registro', 'mail.template.readMore': 'Ler o histórico completo'},
  }), 200);
  await response(await f.request(f.member, '/profile', 'PATCH', {
    name: 'Inês Moura', language: 'pt-BR', theme: 'dark',
  }), 200);
  await f.configureSmtp();
  const issue = await f.issue('Inventário da alfândega');
  const message = await eventually(async () => (await readMailbox(inbox)).find(mail => mail.subject?.includes(issue.key)), 'Expected localized delivery');
  assert.match(typeof message.html === 'string' ? message.html : '', /Consultar o registro/);
  assert.match(message.text ?? '', /Configurações de notificações/);
});

test('mail resolves the current recipient language and current language pack at delivery time', async t => {
  const f = await mailFixture(t);
  const inbox = await f.recipient(f.member, {...defaultMailPreferences, format: 'html', timing: 'immediate'});
  // An unavailable SMTP dependency keeps the first job pending while language preferences change.
  await f.configureSmtp('127.0.0.1', 1);
  const issue = await f.issue('Повторная проверка грузовой накладной');
  await eventually(async () => (await f.queue(issue.id))[0], 'Expected a queued delivery');
  const {version} = await response<{version: number}>(await f.request(f.admin, '/admin/settings/language-packs/fr', 'PUT', {
    version: 1, messages: {'mail.template.openIssue': '<Ouvrir cette demande>', 'mail.template.preferences': 'Paramètres de suivi'},
  }), 200);
  await response(await f.request(f.member, '/profile', 'PATCH', {
    name: 'Диспетчер Приёмки', language: 'fr', theme: 'dark', regionalFormatsVersion: 1,
    regionalFormats: {dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 'locale'},
  }), 200);
  await f.configureSmtp();
  const first = await eventually(async () => (await readMailbox(inbox)).find(mail => mail.subject?.includes(issue.key)), 'Expected localized delivery');
  assert.match(first.text ?? '', /Paramètres de suivi/);
  assert.match(first.text ?? '', /\b\d{4}-\d{2}-\d{2} \d{2}:\d{2}\b/);
  assert.ok(typeof first.html === 'string');
  assert.match(first.html, /<html lang="fr"/);
  assert.match(first.html, /&lt;Ouvrir cette demande&gt;/);
  assert.doesNotMatch(first.html, /<Ouvrir cette demande>/);
  await response(await f.request(f.admin, '/admin/settings/language-packs/fr', 'DELETE', {version}), 200);
  const later = await f.issue('Перенос погрузки на утро');
  const second = await eventually(async () => (await readMailbox(inbox)).find(mail => mail.subject?.includes(later.key)), 'Expected stock French delivery');
  assert.ok(typeof second.html === 'string');
  assert.match(second.html, /Ouvrir le ticket/);
  assert.doesNotMatch(second.text ?? '', /Paramètres de suivi/);
});

for (const [language, type, status, priority, direction] of [
  ['de', 'Typ: Aufgabe', 'Status: Zu erledigen', 'Priorität: Mittel', ''],
  ['id', 'Jenis: Tugas', 'Status: Perlu Dikerjakan', 'Prioritas: Sedang', ''],
  ['fa', 'نوع: کار', 'وضعیت: آمادهٔ انجام', 'اولویت: متوسط', ' dir="rtl"'],
  ['ja', 'タイプ: タスク', 'ステータス: 未着手', '優先度: 中', ''],
] as const) {
  test('mail sends stock issue labels in the recipient language ' + language, async t => {
    const f = await mailFixture(t);
    const inbox = await f.recipient(f.member, {...defaultMailPreferences, format: 'html', timing: 'immediate'});
    await response(await f.request(f.admin, '/profile', 'PATCH', {name: 'Диспетчер Приёмки', language: 'ru', theme: 'light'}), 200);
    await response(await f.request(f.member, '/profile', 'PATCH', {name: 'Noora Laine', language, theme: 'light'}), 200);
    await f.configureSmtp();
    const issue = await f.issue('Проверка пломб перед выгрузкой');
    const message = await eventually(async () => (await readMailbox(inbox)).find(mail => mail.subject?.includes(issue.key)),
      'Expected stock labels in a delivered email');
    for (const field of [type, status, priority])
      assert.ok(message.text?.includes(field), 'Expected ' + field + ' in ' + message.text);
    if (language === 'fa') assert.match(message.text ?? '', /[۰-۹]{4}/u);
    assert.ok(typeof message.html === 'string' && message.html.includes('<html lang="' + language + '"' + direction + '>'));
  });
}
