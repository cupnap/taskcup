import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMailPreferences, type Notification, type Page } from '@taskcup/shared';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { response } from './issues-fixture';

test('a release approval is delivered once, and pending release mail rechecks access before sending', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member, {...defaultMailPreferences, timing: 'immediate'});
  const path = '/projects/' + f.main.id + '/versions';
  const name = 'Отгрузка оборудования & подготовка актов';
  const {id} = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name}), 201);
  await response(await f.request(f.admin, path + '/' + id + '/approvers', 'PUT', {items: [{userId: f.member.id}]}), 200);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'approval request was not emailed');
  assert.ok(mail.subject?.includes(name));
  assert.ok(String(mail.text).includes('/projects/' + f.main.id + '/releases/' + id));
  assert.ok(String(mail.html).includes('Отгрузка оборудования &amp; подготовка актов'));
  const inbox = await eventually(async () => {
    const page = await response<Page<Notification>>(await f.request(f.member, '/notifications'), 200);
    return page.items.find(item => item.changes.some(change => change.kind === 'versionApprovalRequested'));
  }, 'approval request was not added to notifications');
  assert.equal(inbox.release?.id, id);
  await response(await f.request(f.admin, path + '/' + id + '/approvers', 'PUT', {items: [{userId: f.member.id, description: 'Обновлённый контекст'}]}), 200);
  await f.db.pool.query("UPDATE mail_smtp SET retry_after=clock_timestamp()+interval '1 day'");
  await response(await f.request(f.admin, path + '/' + id + '/release', 'POST', {}), 200);
  const job = await eventually(async () => (await f.db.pool.query<{id: string}>(
    "SELECT id FROM mail_delivery WHERE user_id=$1 AND items @> $2::jsonb", [f.member.id, JSON.stringify([{kind: 'versionReleased', versionId: id}])],
  )).rows[0], 'release notice was not queued during SMTP downtime');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  await f.db.pool.query('UPDATE mail_smtp SET retry_after=NULL');
  await eventually(async () => (await f.db.pool.query("SELECT 1 FROM mail_delivery WHERE id=$1 AND state='skipped'", [job.id])).rowCount
    ? true : undefined, 'queued notice for disabled actor was not skipped');
  assert.equal((await readMailbox(recipient)).length, 1);
});
