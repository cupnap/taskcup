import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Notification, Page} from '@taskcup/shared';
import {notifyExportOwner} from '../src/modules/notifications';
import {issueFixture, response} from './issues-fixture';

test('export ready notification discloses an unexpired download only to its owner', async t => {
  const f = await issueFixture(t);
  const {rows: [job]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO issue_export_jobs(actor_id,credential,request,state,total,processed,expires_at)
     VALUES($1,'{}',$2,'completed',1,1,now()+interval '1 day') RETURNING id`,
    [f.viewer.id, {q: 'project = SHIP AND text ~ "Отгрузка ноября"', format: 'csv'}],
  );
  const people = [f.viewer.id, f.member.id];
  await f.db.pool.query(
    'INSERT INTO notification_state(user_id,unread_count) SELECT unnest($1::uuid[]),1', [people],
  );
  const {rows: notices} = await f.db.pool.query<{id: string; recipient: string}>(
    `INSERT INTO notifications(user_id,actor_id,system_notice,first_event_at,last_event_at)
     SELECT person,person,$2,statement_timestamp(),statement_timestamp()
     FROM unnest($1::uuid[]) person RETURNING id,user_id AS recipient`,
    [people, 'export.ready.' + job!.id],
  );
  const owner = await response<Page<Notification>>(await f.request(f.viewer, '/notifications'), 200);
  const link = '/api/export/jobs/' + job!.id + '/file';
  assert.deepEqual(owner.items[0]?.exportJob, {downloadUrl: link});
  assert.equal(owner.items[0]?.systemNotice, undefined);
  const foreign = await response<Page<Notification>>(await f.request(f.member, '/notifications'), 200);
  assert.doesNotMatch(JSON.stringify(foreign), new RegExp(job!.id));
  const own = notices.find(notice => notice.recipient === f.viewer.id)!;
  const hidden = await response(await f.request(f.member, '/notifications/' + own.id + '/read', 'PATCH'), 404);
  const missing = await response(await f.request(f.member, '/notifications/' + job!.id + '/read', 'PATCH'), 404);
  assert.deepEqual(hidden, missing);
  await f.db.pool.query("UPDATE issue_export_jobs SET expires_at=now()-interval '1 minute' WHERE id=$1", [job!.id]);
  const expired = await response<Page<Notification>>(await f.request(f.viewer, '/notifications'), 200);
  assert.deepEqual(expired.items[0]?.exportJob, {downloadUrl: null});
});

test('repeated export completion publishes one notice and only increments the owner unread count once', async t => {
  const f = await issueFixture(t);
  const {rows: [job]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO issue_export_jobs(actor_id,credential,request,state,total,processed,expires_at)
     VALUES($1,'{}',$2,'completed',1,1,now()+interval '1 day') RETURNING id`,
    [f.viewer.id, {q: 'project = SHIP ORDER BY key DESC', format: 'xlsx'}],
  );
  const notify = (userId: string) => f.db.transaction(tx => notifyExportOwner(tx, userId, job!.id));
  await Promise.all([notify(f.viewer.id), notify(f.viewer.id), notify(f.member.id)]);
  const owner = await response<Page<Notification>>(await f.request(f.viewer, '/notifications?unread=true'), 200);
  assert.deepEqual(owner.items.map(item => item.exportJob), [{downloadUrl: '/api/export/jobs/' + job!.id + '/file'}]);
  assert.deepEqual(await response(await f.request(f.viewer, '/notifications/unread-count'), 200), {count: 1});
  assert.deepEqual(await response(await f.request(f.member, '/notifications/unread-count'), 200), {count: 0});
  await response(await f.request(f.viewer, '/notifications/' + owner.items[0]!.id + '/read', 'PATCH'), 204);
  await notify(f.viewer.id);
  assert.deepEqual(await response(await f.request(f.viewer, '/notifications/unread-count'), 200), {count: 0});
});
