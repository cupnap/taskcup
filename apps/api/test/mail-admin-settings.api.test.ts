import assert from 'node:assert/strict';
import {test} from 'node:test';
import {defaultMailPreferences} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('mail uses the site link origin and text default, while a recipient can prefer HTML', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  await response(await f.request(f.admin,'/admin/settings','PATCH',{
    version:1, baseUrl:'https://taskcup.example.test',
    defaults:{emailFormat:'text',notifyOwnChanges:false,shareByDefault:false},
  }),200);
  const preferences = {...defaultMailPreferences, timing:'immediate' as const};
  const recipient = await f.recipient(f.member,preferences);
  const textIssue = await f.issue('Проверить план запуска ночной смены');
  const first = await eventually(async () => (await readMailbox(recipient))[0], 'Expected plain text mail');
  assert.ok(first.text?.includes('https://taskcup.example.test/browse/' + textIssue.key));
  assert.ok(!first.html);
  await response(await f.request(f.member,'/mail/preferences','PUT',{
    ...preferences,enabled:true,format:'html',
  }),200);
  const htmlIssue = await f.issue('Сверить документы по отправке хрупкого груза');
  const second = await eventually(async () =>
    (await readMailbox(recipient)).find(mail => mail.subject?.includes(htmlIssue.title)), 'Expected HTML mail');
  assert.ok(typeof second.html === 'string' && second.html.includes('https://taskcup.example.test/browse/' + htmlIssue.key));
});
