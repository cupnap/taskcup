import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderMail, type MailSummary } from '../src/modules/mail/template';

const issue: MailSummary = {
  key: 'OPS-127',
  title: 'Приём поставок <img src=x onerror=alert(1)>',
  at: new Date('2026-11-28T23:47:00Z'),
  counts: {updated: 1234, commented: 2},
  url: 'https://taskcup.example.test/browse/OPS-127?from=mail&tab=activity',
};

test('the French daily digest uses the recipient locale and safely escapes a language pack overlay', () => {
  const rendered = renderMail({
    language: 'fr', zone: 'Europe/Paris', digest: true, groups: [issue],
    overlay: {
      'mail.template.digest': 'Sommaire <personnalisé>',
      'mail.template.openIssue': 'Voir <la demande>',
      'mail.template.count.updated': '{count, plural, one {Un champ modifié} other {# champs modifiés}}',
    },
    regionalFormats: {dateFormat: 'iso', hourCycle: 'h23', firstDayOfWeek: 'locale'},
  });
  assert.equal(rendered.subject, 'Sommaire <personnalisé>');
  assert.match(rendered.text, /2026-11-29.*00:47/);
  assert.match(rendered.text, /1\s234 champs modifiés/);
  assert.match(rendered.html, /Sommaire &lt;personnalisé&gt;/);
  assert.match(rendered.html, /Voir &lt;la demande&gt;/);
});

test('localized issue email has one heading, the recipient time and escaped text in dark-capable HTML', () => {
  const mail = renderMail({
    language: 'ru', zone: 'Europe/Athens', digest: false, groups: [issue],
    preferencesUrl: 'https://taskcup.example.test/profile#notifications',
  });
  assert.equal(mail.subject, '[OPS-127] ' + issue.title);
  assert.match(mail.text, /29 нояб\. 2026 г\., 01:47/);
  assert.match(mail.text, /1\s234/);
  assert.match(mail.text, /Настройки уведомлений: https:\/\/taskcup\.example\.test\/profile#notifications/);
  assert.match(mail.html, /name="supported-color-schemes" content="light dark"/);
  assert.match(mail.html, /prefers-color-scheme: dark/);
  assert.match(mail.html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(mail.html, /<img src=x/);
  assert.equal(mail.html.match(/Приём поставок/g)?.length, 1);
  assert.match(mail.html, /href="https:\/\/taskcup\.example\.test\/browse\/OPS-127\?from=mail&amp;tab=activity"/);
  assert.match(mail.html, /href="https:\/\/taskcup\.example\.test\/profile#notifications"/);
});

test('English daily digest groups separate issues and omits the one-click address from its body', () => {
  const mail = renderMail({
    language: 'en', zone: 'America/New_York', digest: true,
    groups: [issue, {...issue, key: 'OPS-128', title: 'Reconcile incoming inventory', counts: {assigned: 3}}],
    unsubscribeUrl: 'https://taskcup.example.test/api/mail/unsubscribe/signed-opaque-value',
  });
  assert.equal(mail.subject, 'Taskcup daily digest');
  assert.match(mail.text, /Nov 28, 2026, 6:47 PM/);
  assert.match(mail.text, /Fields updated × 1,234/);
  assert.match(mail.text, /\[OPS-128\] Reconcile incoming inventory/);
  assert.equal(mail.html.match(/class="mail-item\b/g)?.length, 2);
  assert.doesNotMatch(mail.text + mail.html, /signed-opaque-value/);
});

test('a test message explains the successful SMTP delivery in both parts', () => {
  for (const language of ['en', 'ru'] as const) {
    const mail = renderMail({language, zone: 'UTC', digest: false, groups: [], test: true});
    const success = language === 'en' ? 'Taskcup sent this message through the configured SMTP server.'
      : 'Taskcup отправил это письмо через настроенный SMTP-сервер.';
    assert.ok(mail.text.includes(success));
    assert.ok(mail.html.includes(success));
  }
});

test('Field changes format numbers and timestamps in the recipient locale and link to extended text', () => {
  const body = 'Long note. '.repeat(90) + 'OMITTED';
  const mail = renderMail({language:'en',zone:'Asia/Yekaterinburg',digest:false,groups:[{...issue,details:[{
    kind:'updated',actor:'Maria Orlova', fields:[
      {field:'productionDate',name:'Production time',fieldKind:'datetime',before:null,after:'2026-11-28T23:47:00Z'},
      {field:'totalUnits',name:'Units',fieldKind:'number',before:'1000',after:'2500.5'},
      {field:'description',before:'Change the pickup time.',after:body},
    ],
  }]}]});
  assert.match(mail.text,/Production time: — → Nov 29, 2026, 4:47 AM/);
  assert.match(mail.text,/Units: 1,000 → 2,500\.5/);
  assert.match(mail.text,/Read more: .*OPS-127/);
  assert.doesNotMatch(mail.text + mail.html,/OMITTED/);
});

test('an issue email that accepts replies says a reply becomes a comment, others stay silent about it', () => {
  const ru = renderMail({language:'ru', zone:'UTC', digest:false, groups:[issue], replyHint:true,
    preferencesUrl:'https://taskcup.example.test/profile#notifications'});
  assert.match(ru.text, /Ответьте на это письмо, чтобы добавить комментарий к задаче\./);
  assert.match(ru.html, /Ответьте на это письмо, чтобы добавить комментарий к задаче\./);
  const en = renderMail({language:'en', zone:'UTC', digest:false, groups:[issue], replyHint:true});
  assert.match(en.text + en.html, /Reply to this email to add a comment to the issue\./);
  const silent = renderMail({language:'ru', zone:'UTC', digest:false, groups:[issue]});
  assert.doesNotMatch(silent.text + silent.html, /Ответьте на это письмо/);
});
