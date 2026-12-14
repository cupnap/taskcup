import assert from 'node:assert/strict';
import {test} from 'node:test';
import {compileIcuMessage, localizationKeys, localizationText, supportedLocales} from '@taskcup/shared';
import {Database, EventBus} from '../src/core';
import {MailNotices} from '../src/modules/mail';
import {escapeMailHtml, mailTranslator} from '../src/modules/mail/messages';
import {incomingMailKeys} from '../src/modules/mail/incoming-messages';
import {notificationMailLabel} from '../src/modules/mail/notification-messages';

test('all supported languages cover system fields, mail actions and inbound processing messages', () => {
  const mailKeys = [
    'digest', 'openIssue', 'openBoard', 'openRelease', 'preferences', 'readMore', 'openComment', 'reply',
    'verification.subject', 'verification.body', 'share.subject', 'share.heading', ...incomingMailKeys,
  ];
  for (const language of supportedLocales) {
    const resolve = mailTranslator({language});
    for (const key of mailKeys) {
      // English and Russian actions are provided by their owning templates.
      if (['en', 'ru'].includes(language) && !key.startsWith('incoming.')) continue;
      const localized = resolve(key, 'missing translation');
      assert.notEqual(localized, 'missing translation', language + ' ' + key);
      const args = [...localized.matchAll(/\{(\w+)\}/g)].map(([, argument]) => argument);
      assert.deepEqual(args, key === 'share.subject' ? ['key'] : key === 'share.heading' ? ['sender'] : [], language + ' ' + key);
    }
  }
});

test('locale catalogs supply field, document, automation and security mail text in every locale', () => {
  for (const language of supportedLocales) {
    for (const key of localizationKeys) {
      const localized = localizationText(language, key);
      assert.ok(localized && localized.trim(), language + ' ' + key);
      assert.equal(localized.includes('{threshold}'), key.endsWith('budget.body'), language + ' ' + key);
    }
    if (['ru', 'en'].includes(language)) continue;
    for (const kind of ['invitation', 'password-reset', 'token-verification', 'sso-grace', 'sso-claimed', 'sso-released',
      'new-device', 'password-changed', 'token-created', 'factor-changed', 'oauth-refresh-reuse', 'oauth-code-reuse', 'factor-reset']) {
      for (const section of ['subject', 'body']) {
        const key = 'security.' + kind + '.' + section;
        const translate = mailTranslator({language});
        const pattern = translate(key, 'missing translation');
        assert.notEqual(pattern, 'missing translation', language + ' ' + key);
        assert.doesNotThrow(() => compileIcuMessage(pattern, language).format({domain: 'fleet.example', date: '2027-01-21'}));
      }
    }
  }
});

test('translating a notice body preserves its HTML action and escapes the translated text', async t => {
  const db = new Database(new EventBus());
  t.after(() => db.pool.end());
  const notices = new MailNotices(db);
  notices.register('test', async () => ({
    subject: 'Policy updated',
    text: 'Open your account.',
    renderHtml: body => '<p>' + escapeMailHtml(body) + '</p><a href="/profile">Review</a>',
  }));
  const message = await notices.render('test', 'record',
    {id: 'actor', sysadmin: false, sessionId: '', language: 'de'}, {query: () => {throw Error('Unexpected query');}},
    {language: 'de', overlay: {'mail.template.notice.test.body': '<Profil> öffnen'}});
  assert.equal(message?.text, '<Profil> öffnen');
  assert.match(message?.html ?? '', /&lt;Profil&gt; öffnen<\/p><a href="\/profile">Review<\/a>/);
});

test('French and Spanish email uses the same work item terminology as the interface', () => {
  const french = mailTranslator({language: 'fr'});
  const spanish = mailTranslator({language: 'es'});
  assert.equal(french('openIssue', ''), 'Ouvrir le ticket');
  assert.equal(french('share.subject', ''), 'Le ticket {key} a été partagé avec vous');
  assert.equal(notificationMailLabel('fr', 'created', ''), 'Ticket créé');
  assert.equal(spanish('openIssue', ''), 'Abrir incidencia');
  assert.equal(spanish('share.subject', ''), 'Se ha compartido contigo la incidencia {key}');
  assert.equal(notificationMailLabel('es', 'created', ''), 'Incidencia creada');
});
