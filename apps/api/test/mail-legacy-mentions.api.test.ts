import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { IssueComment } from '@taskcup/shared';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { response } from './issues-fixture';
import { mentionedPeople, markdownWithUncheckedMentions, token } from './legacy-mentions-fixture';

const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const p = (...content: unknown[]) => ({type: 'paragraph', content});

test('emails name only those mentioned in legacy Markdown who may view the issue; checked mentions keep names', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const people = await mentionedPeople(f);
  const issue = await f.issue('Приёмка поставки в старом формате');
  const path = '/issues/' + issue.key + '/comments';
  const legacy = await response<IssueComment>(await f.request(f.admin, path, 'POST', {body: 'Черновик комментария'}), 201);
  await response(await f.request(f.admin, path, 'POST', {body: doc(p({type: 'text', text: 'Акт подписала '}, {type: 'mention', attrs: {id: f.viewer.id}}))}), 201);
  await eventually(async () => (await f.queue(issue.id)).some(job => job.count >= 3) || undefined, 'changes were not queued');
  await f.db.pool.query('UPDATE issues SET description=$2,description_doc=NULL,unchecked_mentions=true WHERE id=$1', [issue.id, markdownWithUncheckedMentions(people.all)]);
  await f.db.pool.query('UPDATE issue_comments SET body=$2,body_doc=NULL,unchecked_mentions=true WHERE id=$1',
    [legacy.id, 'Комментарий в старом формате: ' + people.all.map(token).join(' ')]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'issue email was not sent');

  const html = String(mail.html);
  const plain = mail.text ?? '';
  const {rows} = await f.db.pool.query<{email: string}>('SELECT email FROM users WHERE id=ANY($1::uuid[])', [people.hidden]);
  assert.ok(plain.includes('Приёмка на складе Подольск: ответственный @Ведущий Карандашей, в копии @…, @…, @…, @….'), plain);
  assert.ok(plain.includes('Комментарий в старом формате: @Ведущий Карандашей @… @… @… @…'), plain);
  assert.ok(plain.includes('Акт подписала @Единый Переплётчик'), plain);
  assert.equal(html.split('>@Ведущий Карандашей</span>').length - 1, 2, html);
  assert.equal(html.split('>@…</span>').length - 1, 8, html);
  assert.ok(html.includes('>@Единый Переплётчик</span>'), html);
  for (const body of [html, plain]) {
    for (const secret of ['Оператор Гобеленов', 'Проектный Аудитор', 'Робот выгрузки', '@[', ...rows.map(({email}) => email)])
      assert.ok(!body.includes(secret), secret);
  }
});

test('mail grouped across archiving preserves readable mentions in a legacy Markdown description', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member);
  const issue = await f.issue('Акт приёмки сдан в архив');
  await eventually(async () => (await f.queue(issue.id)).some(job => job.count === 1) || undefined, 'creation was not queued');
  await f.db.pool.query('UPDATE issues SET description=$2,description_doc=NULL,unchecked_mentions=true WHERE id=$1',
    [issue.id, 'Согласовано с ' + token(f.member.id) + '; копия ' + token(f.outsider.id)]);

  await response(await f.request(f.admin, '/issues/' + issue.key + '/archive', 'POST'), 204);
  await eventually(async () => (await f.queue(issue.id)).some(job => job.count >= 2) || undefined, 'archiving was not queued');
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE issue_id=$1', [issue.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'archived issue email was not sent');
  assert.match(mail.text ?? '', /Согласовано с @Ведущий Карандашей; копия @…/);
  assert.match(String(mail.html), />@Ведущий Карандашей<\/span>/);
  assert.doesNotMatch((mail.text ?? '') + String(mail.html), /Оператор Гобеленов/);
});
