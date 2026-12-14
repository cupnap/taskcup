import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultMailPreferences, type DeliveredEvent } from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { MailEnqueue } from '../src/modules/mail/enqueue';
import { readMailbox } from './fixtures/greenmail';
import { eventually, mailFixture } from './fixtures/mail-test';
import { response } from './issues-fixture';

test('Changes a few milliseconds apart across a clock boundary share the same pending issue email', async t => {
  const f = await mailFixture(t);
  const issue = await f.issue('Уточнить время выгрузки контейнеров');
  await f.configureSmtp();
  await f.recipient(f.member);
  const payload = {projectId: f.main.id, issueId: issue.id, actorId: f.admin.id, fields: ['title']};
  await f.db.pool.query(`
    INSERT INTO outbox_events(type,payload,created_at)
    SELECT 'issue.updated',$1::jsonb,date_trunc('hour',clock_timestamp())-interval '30 minutes'+offset_ms * interval '1 millisecond'
    FROM unnest(ARRAY[-1,1]) offset_ms`, [payload],
  );
  const groups = await eventually(async () => {
    const {rows} = await f.db.pool.query<{count: number}>(`
      SELECT count(*)::integer AS count FROM mail_delivery d CROSS JOIN LATERAL jsonb_array_elements(d.items) item
      WHERE issue_id=$1 AND item->>'kind'='updated' GROUP BY d.id`, [issue.id]);
    return rows.reduce((sum, row) => sum + row.count, 0) === 2 ? rows : undefined;
  }, 'Both changes must reach the mail queue');
  assert.deepEqual(groups, [{count: 2}]);
});

test('Daily digest waits for local 08:00 and summarizes visible issues in one GreenMail message', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member, {...defaultMailPreferences, digest: 'daily'});
  const first = await f.issue('Согласовать въезд на склад');
  const second = await f.issue('<img src=x onerror=alert(1)> Передать смену на погрузке');
  const hidden = await f.issue('СЕКРЕТНО: Отмена заказа подрядчика');

  const delivery = await eventually(async () => {
    const {rows} = await f.db.pool.query<{id: string; count: number; hour: number; future: boolean}>(`
      SELECT id,(jsonb_array_length(items)+(SELECT count(*) FROM mail_digest_items x WHERE x.delivery_id=mail_delivery.id))::int AS count,
        extract(hour FROM available_at AT TIME ZONE 'Europe/Athens')::integer AS hour,
        available_at > statement_timestamp() AS future
      FROM mail_delivery WHERE user_id=$1 AND digest`, [f.member.id]);
    return rows.length === 1 && rows[0]?.count === 3 ? rows[0] : undefined;
  }, 'Changes for both issues must reach one digest');
  assert.equal(delivery.hour, 8);
  assert.equal(delivery.future, true);
  assert.deepEqual(await readMailbox(recipient), []);

  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + f.main.id + '/permission-levels','POST',
    {name:'Закрытые закупки', principals:['role:admin']}),201);
  await response(await f.request(f.admin,'/issues/' + hidden.key + '/security','PUT',{levelId:level.id}),204);
  await f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE id=$1', [delivery.id]);
  const mail = await eventually(async () => (await readMailbox(recipient))[0], 'Digest was not sent');
  assert.equal(mail.subject, 'Taskcup daily digest');
  assert.ok(!String(mail.html).includes(hidden.key) && !String(mail.text).includes(hidden.title));
  assert.ok(String(mail.html).includes('&lt;img src=x') && !String(mail.html).includes('<img src=x'));
  for (const issue of [first, second]) {
    assert.ok(mail.text?.includes(issue.title));
    assert.ok(mail.text?.includes('/browse/' + issue.key));
  }
  assert.equal((await readMailbox(recipient)).length, 1);
});

test('Concurrent digest batches preserve per-event visibility and recipient preferences without duplicate items', async t => {
  const f = await mailFixture(t, async () => {
    const app = await createApp();
    app.get(MailEnqueue).onModuleInit = () => undefined;
    return app;
  });
  await f.configureSmtp();
  const daily = {...defaultMailPreferences, digest: 'daily' as const};
  await f.recipient(f.member, daily);
  await f.recipient(f.viewer, {...daily, events: {...daily.events, updated: false}});
  await f.recipient(f.outsider, daily);
  const visible = await f.issue('Приёмка груза после снегопада');
  const restricted = await f.issue('Расхождение в закрытом складском отчёте');
  const level = await response<{id:string}>(await f.request(f.admin,'/projects/' + f.main.id + '/permission-levels','POST',
    {name:'Проверка склада', principals:['role:admin','role:viewer']}),201);
  await response(await f.request(f.admin,'/issues/' + restricted.key + '/security','PUT',{levelId:level.id}),204);
  await f.db.pool.query(`INSERT INTO issue_watchers(issue_id,user_id)
    SELECT i.id,u.id FROM unnest($1::uuid[]) i(id) CROSS JOIN unnest($2::uuid[]) u(id) ON CONFLICT DO NOTHING`,
  [[visible.id, restricted.id], [f.member.id, f.viewer.id, f.outsider.id]]);

  const changes = [
    {issueId: visible.id, actorId: f.admin.id, fields: ['title']},
    {issueId: restricted.id, actorId: f.admin.id, fields: ['statusId']},
    {issueId: visible.id, actorId: f.member.id, fields: ['statusId']},
  ].map(change => ({projectId: f.main.id, ...change}));
  const {rows: events} = await f.db.pool.query<DeliveredEvent>(`
    INSERT INTO outbox_events(type,payload)
    SELECT 'issue.updated',payload FROM unnest($1::jsonb[]) payload RETURNING id,type,payload`, [changes]);
  const enqueue = f.app.get(MailEnqueue);
  await Promise.all([enqueue.enqueueBatch(events), enqueue.enqueueBatch(events.slice(1))]);

  const {rows} = await f.db.pool.query<{id: string; user: string; kinds: string[]}>(`
    SELECT m.event_id AS id,d.user_id AS user,i.kinds
    FROM mail_source_events m JOIN mail_digest_items i ON i.source_id=m.digest_id
    JOIN mail_delivery d ON d.id=i.delivery_id WHERE m.event_id=ANY($1::uuid[])`, [events.map(event => event.id)]);
  const labels = events.map(event => event.id);
  assert.deepEqual(rows.sort((a,b) => labels.indexOf(a.id)-labels.indexOf(b.id)), [
    {id: labels[0], user: f.member.id, kinds: ['updated']},
    {id: labels[1], user: f.viewer.id, kinds: ['statusChanged']},
    {id: labels[2], user: f.viewer.id, kinds: ['statusChanged']},
  ]);
});

test('Successive issue emails keep the first Message-ID in their reply headers even after renaming', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const recipient = await f.recipient(f.member,{...defaultMailPreferences,timing:'immediate'});
  const issue = await f.issue('Уточнить время доставки');
  const first = await eventually(async () => (await readMailbox(recipient))[0], 'Initial issue email was not sent');
  assert.ok(first.messageId);
  const title = 'Согласовать новый маршрут после снегопада';
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {title}), 200);
  const second = await eventually(async () =>
    (await readMailbox(recipient)).find(mail => mail.subject?.includes(title)), 'Updated issue email was not sent',
  );
  assert.notEqual(second.messageId, first.messageId);
  assert.equal(second.inReplyTo, first.messageId);
  assert.ok(second.references?.includes(first.messageId));
});

test('a queued shared-board sprint digest rechecks filter access before it sends', async t => {
  const f = await mailFixture(t);
  await f.configureSmtp();
  const mailbox = await f.recipient(f.viewer, {...defaultMailPreferences, digest: 'daily'});
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Поставка временных пропусков', q: 'project = SHIP', share: {kind: 'all'},
  }), 201);
  const board = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Подготовка пропускного пункта', kind: 'scrum', filterId: filter.id,
  }), 201);
  const title = 'Проверка пропусков вечерней смены';
  const sprint = await response<{id: string}>(await f.request(f.admin, '/boards/' + board.id + '/sprints', 'POST', {name: title}), 201);
  const path = '/boards/' + board.id + '/sprints/' + sprint.id;
  const share = (kind: 'private' | 'all') => f.request(f.admin, '/query/filters/' + filter.id, 'PATCH', {share: {kind}});
  const pending = () => eventually(async () => (await f.db.pool.query<{id: string}>(
    "SELECT id FROM mail_delivery WHERE user_id=$1 AND digest AND state='queued'", [f.viewer.id],
  )).rows[0], 'A visible sprint must reach the daily digest');
  const release = (id: string) => f.db.pool.query('UPDATE mail_delivery SET available_at=clock_timestamp() WHERE id=$1', [id]);

  await response(await f.request(f.admin, path + '/start', 'POST'), 200);
  const queued = await pending();
  await response(await share('private'), 200);
  await release(queued.id);
  await eventually(async () => (await f.db.pool.query<{state: string}>(
    'SELECT state FROM mail_delivery WHERE id=$1', [queued.id],
  )).rows[0]?.state === 'skipped' || undefined, 'The worker must skip a sprint whose board became private');
  assert.deepEqual(await readMailbox(mailbox), []);

  await response(await share('all'), 200);
  await response(await f.request(f.admin, path + '/complete', 'POST', {nextSprintId: null}), 200);
  await release((await pending()).id);
  const message = await eventually(async () => (await readMailbox(mailbox))[0], 'The visible sprint completion was not sent');
  assert.ok(message.text?.includes(title));
  assert.ok(message.text?.includes(board.id));
  assert.ok(message.text?.includes('Sprint completed'));
});
