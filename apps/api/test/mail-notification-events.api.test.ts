import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, ProjectNotificationScheme} from '@taskcup/shared';
import {readMailbox} from './fixtures/greenmail';
import {eventually, mailFixture} from './fixtures/mail-test';
import {response} from './issues-fixture';

test('a deletion mails a visible tombstone and suppresses older queued work item content', async t => {
  const f = await mailFixture(t);
  const viewer = await f.recipient(f.member);
  const outsider = await f.recipient(f.outsider);
  await f.configureSmtp();
  const scheme = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectNotificationScheme>(await f.request(f.admin, scheme), 200);
  await response(await f.request(f.admin, scheme, 'PATCH', {
    schemeId:current.scheme.id, version:current.scheme.version, projectVersion:current.projectVersion,
    rules:{deleted:['assignee', 'user:' + f.outsider.id]},
  }), 200);
  const description = 'Внутренняя сверка номеров документов и пломб';
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title:'Приостановить выдачу груза', description, assigneeId:f.member.id,
  }), 201);
  const pending = await eventually(async () => (await f.queue(issue.id)).find(row => row.state === 'queued'), 'creation email was not grouped');

  await response(await f.request(f.admin, '/issues/' + issue.key, 'DELETE'), 204);
  const message = await eventually(async () => (await readMailbox(viewer))[0], 'deleted event was not emailed');
  assert.match(message.subject ?? '', /Приостановить выдачу груза/);
  for (const body of [message.text ?? '', String(message.html)]) {
    assert.match(body, /Issue deleted/);
    assert.ok(!body.includes(description));
    assert.ok(!body.includes('/browse/'));
  }
  await f.db.pool.query('UPDATE mail_delivery SET available_at=now() WHERE id=$1', [pending.id]);
  await eventually(async () => (await f.queue(issue.id)).find(row => row.id === pending.id && row.state === 'skipped'), 'stale content was not skipped');
  assert.equal((await readMailbox(viewer)).length, 1);
  assert.equal((await readMailbox(outsider)).length, 0);
});
