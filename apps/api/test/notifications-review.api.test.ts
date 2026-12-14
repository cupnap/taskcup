import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {mentionToken, type Issue} from '@taskcup/shared';
import {eventually} from './fixtures/mail-test';
import {issueFixture, response} from './issues-fixture';

test('archived issue keeps description mention names', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue & {mentions?: unknown}>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверка архива', description: 'Уточнить у ' + mentionToken(f.member.id),
  }), 201);
  await f.db.pool.query('UPDATE issues SET unchecked_mentions=true WHERE id=$1', [issue.id]);
  const live = await response<{mentions?: unknown}>(await f.request(f.admin, '/issues/' + issue.key), 200);
  const archived = await f.request(f.admin, '/issues/' + issue.key + '/archive', 'POST');
  const after = await response<{mentions?: unknown; archivedAt?: string}>(await f.request(f.admin, '/issues/' + issue.key), 200);
  assert.ok(archived.ok);
  assert.ok(after.archivedAt);
  assert.ok(Object.keys(live.mentions ?? {}).length);
  console.log('mentions live', JSON.stringify(live.mentions), 'archive', archived.status,
    'archived', !!after.archivedAt, JSON.stringify(after.mentions));
  assert.deepEqual(after.mentions, live.mentions);
});

const routes = (projectId: string, key: string) => [
  ['GET', '/projects/not-a-uuid/notification-scheme/fields/userField'],
  ['GET', '/projects/' + randomUUID() + '/notification-scheme/fields/userField'],
  ['GET', '/projects/' + projectId + '/notification-scheme/fields/bogus'],
  ['GET', '/notifications/schemes/fields/userField?q=' + encodeURIComponent('\u0000')],
  ['GET', '/admin/helpers/notifications?issueKey=' + key + '&userId=bad&event=created'],
  ['GET', '/admin/helpers/notifications?issueKey=' + key + '&userId=' + randomUUID() + '&event=custom:bad'],
  ['GET', '/admin/helpers/notifications?issueKey=' + key + '&userId=' + randomUUID() + '&event=created'],
  ['GET', '/admin/helpers/notifications?issueKey=' + key + '&userId=' + randomUUID() + '&event=custom:' + randomUUID()],
  ['GET', '/admin/helpers/notifications?issueKey=ZZZ-1&userId=' + randomUUID() + '&event=created'],
  ['GET', '/admin/helpers/fields?issueKey=' + key + '&fieldId=bogus'],
  ['GET', '/admin/helpers/fields?issueKey=' + key + '&fieldId=' + randomUUID()],
  ['GET', '/admin/helpers/fields/options/bad%20key'],
  ['PATCH', '/notifications/custom-events/not-a-uuid'],
  ['PATCH', '/notifications/custom-events/' + randomUUID()],
  ['POST', '/issues/' + key + '/notification-events'],
  ['GET', '/admin/mail/templates/bogus/ru'],
  ['GET', '/admin/mail/templates/digest/de'],
  ['PUT', '/admin/mail/templates/digest/ru'],
  ['POST', '/admin/mail/templates/digest/ru/preview'],
  ['GET', '/admin/mail/queue?state=errors'],
  ['GET', '/admin/mail/queue?state=bogus'],
] as const;

test('garbage and access on new routes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проба маршрутов'}), 201);
  const bodies: Record<string, unknown> = {
    PATCH: {version: 1, name: 'x'}, POST: {eventId: randomUUID()}, PUT: {version: 1, template: {subject: 'a\r\nBcc: x@example.test', text: '{{content}}', html: '{{content}}'}},
  };
  const failures: string[] = [];
  for (const who of ['admin', 'member'] as const) {
    for (const [method, path] of routes(f.main.id, issue.key)) {
      const body = path.endsWith('/preview') ? {template: {subject: '{{issueTitle}}', text: '{{content}}', html: '<b>{{content}}</b>'}} : bodies[method];
      const res = await f.request(f[who], path, method, method === 'GET' ? undefined : body);
      if (res.status >= 500) failures.push(who + ' ' + method + ' ' + path + ' returned ' + res.status);
      const text = (await res.text()).slice(0, 160);
      console.log(who, res.status, method, path.replace(/[0-9a-f-]{36}/g, '<uuid>'), text.replace(/\s+/g, ' '));
    }
  }
  assert.deepEqual(failures, []);
  const path = '/notification-scheme/fields/userField';
  await response(await f.request(f.admin, '/projects/not-a-uuid' + path), 400);
  await response(await f.request(f.admin, '/projects/' + f.main.id + path), 200);
  await response(await f.request(f.member, '/projects/' + f.main.id + path), 403);
  await response(await f.request(f.outsider, '/profile', 'PATCH', {language:'en'}),200);
  const hidden = await response(await f.request(f.outsider, '/projects/' + f.main.id + path), 404);
  const absent = await response(await f.request(f.outsider, '/projects/' + randomUUID() + path), 404);
  assert.deepEqual(hidden, absent);
  assert.deepEqual(absent, {error:{code:'NOT_FOUND',message:'Resource not found'}});
});

test('default scheme: edits, comment removal and issue deletion reach the reporter, assignee and watcher', async t => {
  const f = await issueFixture(t);
  const assignee = await f.user('Координатор приёмки');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')",[f.main.id,assignee.id]);
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{
    title:'Проба схемы по умолчанию',assigneeId:assignee.id,
  }),201);
  const url = '/issues/' + issue.key;
  await response(await f.request(f.viewer,url + '/watchers','PUT'),200);
  const comment = await response<{id: string; version: number}>(await f.request(f.admin, url + '/comments', 'POST', {body: 'Первый вариант'}), 201);
  await response(await f.request(f.admin, url + '/comments/' + comment.id, 'PATCH', {version: comment.version, body: 'Второй вариант'}), 200);
  type Inbox = {items: {changes: {kind: string}[]}[]};
  const notificationKinds = async () => {
    return Promise.all([f.member,assignee,f.viewer].map(async person => {
      const {items} = await response<Inbox>(await f.request(person,'/notifications'),200);
      return items.flatMap(item => item.changes.map(change => change.kind));
    }));
  };
  const delivered = async (type: string) => eventually(async () => {
    const result = await f.db.pool.query(`SELECT FROM outbox_consumers c
      JOIN outbox_events e ON e.type=$1 AND e.payload->>'issueId'=$2
      WHERE c.consumer='notifications.deliver' AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`,[type,issue.id]);
    return result.rowCount ? true : undefined;
  },'Outbox did not deliver ' + type);
  await delivered('issue.comment.edited');
  const edited = await notificationKinds();
  await response(await f.request(f.admin, url + '/comments/' + comment.id, 'DELETE'),204);
  await delivered('issue.comment.deleted');
  const removed = await notificationKinds();
  await response(await f.request(f.admin, url, 'DELETE'),204);
  await delivered('issue.deleted');
  const deleted = await notificationKinds();
  console.log('default scheme', {edited, removed, deleted});
  assert.ok(edited.every(kinds => kinds.includes('commentEdited')));
  assert.ok(removed.every(kinds => kinds.includes('commentDeleted')));
  assert.ok(deleted.every(kinds => kinds.includes('deleted')));
});
