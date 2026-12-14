import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { io } from 'socket.io-client';
import {defaultNotificationPreferences, type Issue, type IssueComment, type IssueOptions, type Page, type WorkflowState, type Worklog} from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

type Change = {kind: string; fields?: string[]; commentId?: string; count?: number; customEventName?: string};
type Notice = {
  id: string;
  read: boolean;
  createdAt: string;
  issue: {key: string; title: string; deleted?: boolean} | null;
  actor: {id: string; name: string} | null;
  changes: Change[];
  moreChanges?: number;
};
type Preferences = {events: Record<string, boolean>; muteOwnActions: boolean};

const deliveryLock = "hashtextextended('notifications.deliver',834275)";
async function notificationsFixture(t: TestContext) {
  const f = await issueFixture(t);
  const notices = (user: IssueTestUser, query = '') =>
    f.request(user, '/notifications' + query).then((res) => response<Page<Notice>>(res, 200));
  const unread = async (user: IssueTestUser) =>
    (await response<{count: number}>(await f.request(user, '/notifications/unread-count'), 200)).count;
  const create = (user: IssueTestUser, body: Partial<Issue> = {}) =>
    f.request(user, f.list, 'POST', { title: 'Перенос выдачи в сортировочный центр', ...body })
      .then((res) => response<Issue>(res, 201));
  const settings = (user: IssueTestUser) =>
    f.request(user, '/notifications/preferences').then((res) => response<Preferences>(res, 200));
  const paused = async <T>(work: () => Promise<T>) => {
    const client = await f.db.pool.connect();
    try {
      await client.query('SELECT pg_advisory_lock(' + deliveryLock + ')');
      return await work();
    } finally {
      await client.query('SELECT pg_advisory_unlock(' + deliveryLock + ')');
      client.release();
    }
  };
  // A later issue event acts as a barrier for the actual durable consumer.
  const delivered = async (type = 'issue.%') => {
    const {rows: [event]} = await f.db.pool.query<{id: string}>(
      "SELECT id FROM outbox_events WHERE type LIKE $1 OR ($1 = 'issue.%' AND type='comment.reaction.changed') ORDER BY position DESC LIMIT 1", [type],
    );
    assert.ok(event);
    for (let attempt = 0; attempt < 80; attempt++) {
      const {rowCount} = await f.db.pool.query(
        `SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.id=$1
         WHERE c.consumer='notifications.deliver'
           AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`, [event.id],
      );
      if (rowCount) return;
      await delay(25);
    }
    assert.fail('Issue event was not delivered by the durable consumer');
  };
  const readAll = (user: IssueTestUser) =>
    f.request(user, '/notifications/read-all', 'PATCH').then((res) => response(res, 204));
  return {...f, notices, unread, create, delivered, paused, settings, readAll};
}

test('creation, assignment, transition, edits and comments notify watchers, assignee and author; group by actor', async (t) => {
  const f = await notificationsFixture(t);
  await f.notices(f.admin);
  const issue = await f.create(f.admin, {assigneeId: f.member.id});
  await f.delivered();
  assert.deepEqual((await f.notices(f.member)).items.map(({changes}) => changes.map(({kind}) => kind)), [['created']]);
  assert.equal(await f.unread(f.admin), 0);
  await f.readAll(f.member);
  const url = '/issues/' + issue.key;
  await response(await f.request(f.viewer, url + '/watchers', 'PUT'), 200);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await f.paused(async () => {
    await response(await f.request(f.admin, url, 'PATCH', {assigneeId: null}), 200);
    await response(await f.request(f.admin, url, 'PATCH', {assigneeId: f.member.id}), 200);
    await response(await f.request(f.admin, url, 'PATCH', {
      statusId: options.statuses.find((status) => status.category === 'done')!.id,
    }), 200);
    await response(await f.request(f.admin, url, 'PATCH', {
      title: 'Уточнить адрес сортировочного центра', labels: ['вечерняя смена'],
    }), 200);
  });
  await f.delivered();
  const expected = ['assigned', 'statusChanged', 'updated'];
  for (const recipient of [f.member, f.viewer]) {
    const {items} = await f.notices(recipient, '?unread=true');
    assert.equal(await f.unread(recipient), 1);
    assert.deepEqual(items.map(({changes}) => changes.map(({kind}) => kind)), [recipient === f.member ? ['created', ...expected] : expected]);
    assert.equal(items[0]!.changes.find(({kind}) => kind === 'assigned')?.count, 2);
    assert.deepEqual(items[0]!.changes.at(-1)!.fields?.sort(), ['labels', 'title']);
    assert.deepEqual(items[0]!.issue, {key: issue.key, title: 'Уточнить адрес сортировочного центра'});
  }
  const {id: commentId} = await response<IssueComment>(
    await f.request(f.member, url + '/comments', 'POST', {body: 'Передали листы вечерней смене.'}), 201,
  );
  await f.delivered();
  assert.equal(await f.unread(f.member), 1);
  const [author] = (await f.notices(f.admin)).items;
  assert.deepEqual(author?.changes, [{kind: 'commented', commentId}]);
  assert.equal(author?.actor?.id, f.member.id);
  assert.equal(await f.unread(f.viewer), 2);
});

test('delivery checks current access, deleted issues and inactive mentions; a lost issue disappears until access returns', async (t) => {
  const f = await notificationsFixture(t);
  await f.notices(f.admin);
  const issue = await f.create(f.admin);
  const url = '/issues/' + issue.key;
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Внутреннее согласование', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.viewer, url + '/watchers', 'PUT'), 200);
  await f.db.pool.query('INSERT INTO issue_watchers(issue_id,user_id) VALUES($1,$2)', [issue.id, f.outsider.id]);
  const mention = (id: string) => '@[' + id + ']';
  await response(await f.request(f.admin, url + '/comments', 'POST', {
    body: 'Вечерняя выдача ' + mention(f.member.id),
  }), 201);
  await f.delivered();
  assert.equal(await f.unread(f.viewer), 1);
  assert.equal(await f.unread(f.outsider), 0);
  const memberNotice = (await f.notices(f.member)).items[0];
  assert.deepEqual(memberNotice?.changes.map(({kind}) => kind), ['mentioned']);
  const viewerNotice = (await f.notices(f.viewer)).items[0]!;
  await f.paused(async () => {
    const other = await f.create(f.admin, {assigneeId: f.member.id});
    await response(await f.request(f.admin, '/issues/' + other.key, 'DELETE'), 204);
    await response(await f.request(f.admin, url + '/comments', 'POST', {body: 'Новая партия ' + mention(f.member.id)}), 201);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
    await response(await f.request(f.admin, url + '/security', 'PUT', {levelId: level.id}), 204);
  });
  await f.delivered();
  assert.deepEqual(await f.notices(f.viewer,'?limit=1'),{items:[],nextCursor:null});
  assert.deepEqual((await f.notices(f.viewer,'?unread=true')).items,[]);
  assert.equal(await f.unread(f.viewer),0);
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1', [f.member.id]);
  assert.equal(await f.unread(f.member), 0);
  await response(await f.request(f.admin, url + '/security', 'PUT', {levelId: null}), 204);
  assert.deepEqual((await f.notices(f.viewer)).items,[viewerNotice]);
  assert.equal(await f.unread(f.viewer),1);
  await f.paused(async () => {
    await response(await f.request(f.admin, url + '/comments', 'POST', {body: 'Сообщение деактивированному ' + mention(f.member.id)}), 201);
    await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  });
  await f.delivered();
  await f.db.pool.query('UPDATE users SET active=true WHERE id=$1', [f.member.id]);
  assert.equal(await f.unread(f.member), 1);
});

test('two replicas deliver once and checkpoint replay cannot duplicate a change or raise the counter', async (t) => {
  const f = await notificationsFixture(t);
  await f.notices(f.member);
  const replica = await createApp();
  try {
    await replica.listen(0, '127.0.0.1');
    const issue = await f.create(f.admin, {assigneeId: f.member.id});
    await f.delivered();
    await f.paused(async () => {
      await f.db.pool.query(
        `UPDATE outbox_consumers SET position=0,writer_xid='0'::xid8,start_snapshot=NULL
         WHERE consumer='notifications.deliver'`,
      );
    });
    await f.delivered();
    assert.equal(await f.unread(f.member), 1);
    assert.deepEqual((await f.notices(f.member)).items.map(({issue: task, changes}) => ({
      key: task?.key, changes,
    })), [{key: issue.key, changes: [{kind: 'created'}]}]);
  } finally {
    await replica.close();
  }
});

test('preferences, unread filters, read mutations and invalid or foreign input use the authenticated recipient', async (t) => {
  const f = await notificationsFixture(t);
  const settings = await f.settings(f.member);
  assert.equal(settings.muteOwnActions, true);
  const legacyEvents = {
    created: true, assigned: true, statusChanged: true, commented: true, updated: true, mentioned: true,
    sprintStarted: true, sprintCompleted: true, versionReleased: true, versionApprovalRequested: true,
  };
  assert.deepEqual(settings.events, defaultNotificationPreferences.events);
  await response(await f.request(f.member, '/notifications/preferences', 'PUT', {
    muteOwnActions: false, events: {...legacyEvents, commented: false},
  }), 200);
  const issue = await f.create(f.member);
  await f.delivered();
  const [own] = (await f.notices(f.member, '?unread=true&limit=1')).items;
  assert.ok(own);
  assert.equal(own.actor?.id, f.member.id);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/comments', 'POST', {body: 'Проверил журнал'}), 201);
  await f.delivered();
  assert.equal(await f.unread(f.member), 1);
  assert.deepEqual((await f.notices(f.member)).items[0]?.changes, [{kind: 'created'}]);
  await rejected(await f.request(f.admin, '/notifications/' + own.id + '/read', 'PATCH'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, '/notifications/' + randomUUID() + '/read', 'PATCH'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, '/notifications/чужой/read', 'PATCH'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/notifications?unread=нет&limit=500'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/notifications?cursor=bad.' + 'a'.repeat(43)), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/notifications/preferences', 'PUT', {muteOwnActions: 'да'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/notifications/read-all', 'PATCH', {userId: f.admin.id}), 400, 'INVALID_INPUT');
  await response(await f.request(f.member, '/notifications/' + own.id + '/read', 'PATCH'), 204);
  await response(await f.request(f.member, '/notifications/' + own.id + '/read', 'PATCH'), 204);
  assert.equal(await f.unread(f.member), 0);
  assert.deepEqual((await f.notices(f.member, '?unread=true')).items, []);
  assert.equal((await f.notices(f.member)).items[0]?.read, true);
});


test('live invalidation reaches the authenticated recipient across replicas without exposing the issue', async (t) => {
  const f = await notificationsFixture(t);
  const replica = await createApp();
  await replica.listen(0, '127.0.0.1');
  const client = (user: IssueTestUser) => io(new URL(f.base).origin, {
    transports: ['websocket'], reconnection: false, timeout: 2000,
    extraHeaders: {cookie: user.cookie, origin: 'http://taskcup.test'},
  });
  const recipient = client(f.member);
  const outsider = client(f.outsider);
  try {
    await Promise.all([recipient, outsider].map((socket) => new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
    })));
    for (const socket of [recipient, outsider])
      assert.deepEqual(await socket.timeout(1000).emitWithAck('user.subscribe'), {ok: true});
    const leaked: unknown[] = [];
    outsider.on('notification.changed', (...args) => leaked.push(args));
    const invalidated = new Promise<unknown[]>((resolve, reject) => {
      const deadline = setTimeout(() => reject(Error('No notification invalidation')), 2000);
      recipient.once('notification.changed', (...args) => {
        clearTimeout(deadline);
        resolve(args);
      });
    });
    await response(await fetch((await replica.getUrl()) + '/api' + f.list, {
      method: 'POST',
      headers: {cookie: f.admin.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
      body: JSON.stringify({title: 'Принять груз на резервном терминале', assigneeId: f.member.id}),
    }), 201);
    assert.deepEqual(await invalidated, []);
    assert.equal(await f.unread(f.member), 1);
    assert.deepEqual(leaked, []);
  } finally {
    recipient.disconnect();
    outsider.disconnect();
    await replica.close();
  }
});


test('a new change reopens a read group inside the window and starts another after the window', async (t) => {
  const f = await notificationsFixture(t);
  const issue = await f.create(f.admin, {assigneeId: f.member.id});
  await f.delivered();
  const [created] = (await f.notices(f.member)).items;
  assert.ok(created);
  await f.readAll(f.member);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {labels: ['согласовано']}), 200);
  await f.delivered();
  const reopened = await f.notices(f.member);
  assert.equal(reopened.items.length, 1);
  assert.equal(reopened.items[0]?.id, created.id);
  assert.equal(reopened.items[0]?.read, false);
  assert.deepEqual(reopened.items[0]?.changes, [{kind: 'created'}, {kind: 'updated', fields: ['labels']}]);
  assert.equal(await f.unread(f.member), 1);
  await f.db.pool.query(
    `UPDATE notifications SET first_event_at=first_event_at-interval '3 minutes',
       last_event_at=last_event_at-interval '3 minutes' WHERE id=$1`, [created.id],
  );
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {dueDate: '2027-06-15'}), 200);
  await f.delivered();
  const first = await f.notices(f.member, '?limit=1');
  assert.ok(first.nextCursor);
  assert.deepEqual(first.items[0]?.changes, [{kind: 'updated', fields: ['dueDate']}]);
  assert.equal((await f.notices(f.member, '?limit=1&cursor=' + first.nextCursor)).items[0]?.id, created.id);
  assert.equal(await f.unread(f.member), 2);
});

for (const [name, step] of [
  ['three edits within one second group after delayed delivery', '400 milliseconds'],
  ['the event window rolls forward from the last change after delayed delivery', '90 seconds'],
] as const) {
  test(name, async (t) => {
    const f = await notificationsFixture(t);
    const issue = await f.create(f.admin);
    const url = '/issues/' + issue.key;
    await f.delivered();
    await response(await f.request(f.member, url + '/watchers', 'PUT'), 200);
    await f.paused(async () => {
      await response(await f.request(f.admin, url, 'PATCH', {labels: ['ночная смена']}), 200);
      await response(await f.request(f.admin, url, 'PATCH', {labels: ['выдача перенесена']}), 200);
      await response(await f.request(f.admin, url, 'PATCH', {labels: ['ведомость обновлена']}), 200);
      await f.db.pool.query(
        `WITH edits AS (
           SELECT id,row_number() OVER (ORDER BY position DESC)-1 AS steps
           FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1
         )
         UPDATE outbox_events e SET created_at=statement_timestamp()-interval '3 minutes'-edits.steps*$2::interval
         FROM edits WHERE e.id=edits.id`, [issue.id, step],
      );
      assert.deepEqual((await f.notices(f.member)).items, []);
    });
    await f.delivered();
    assert.equal(await f.unread(f.member), 1);
    assert.deepEqual((await f.notices(f.member)).items.map(({issue, changes}) => [issue?.key, changes]), [
      [issue.key, [{kind: 'updated', fields: ['labels'], count: 3}]],
    ]);
  });
}

test('the background sweep deletes groups older than ninety days and adjusts only unread counts', async (t) => {
  const f = await notificationsFixture(t);
  const oldRead = await f.create(f.admin, {assigneeId: f.member.id});
  await f.delivered();
  await f.readAll(f.member);
  const oldUnread = await f.create(f.admin, {assigneeId: f.member.id});
  const fresh = await f.create(f.admin, {assigneeId: f.member.id});
  await f.delivered();
  assert.equal(await f.unread(f.member), 2);
  await f.db.pool.query(
    `UPDATE notifications SET first_event_at=first_event_at-interval '91 days',
       last_event_at=last_event_at-interval '91 days' WHERE issue_id=ANY($1::uuid[])`,
    [[oldRead.id, oldUnread.id]],
  );
  const replica = await createApp();
  try {
    await replica.listen(0, '127.0.0.1');
    for (let attempt = 0; attempt < 200 && await f.unread(f.member) !== 1; attempt++) await delay(25);
    assert.equal(await f.unread(f.member), 1);
    assert.deepEqual((await f.notices(f.member)).items.map(({issue}) => issue?.key), [fresh.key]);
  } finally {
    await replica.close();
  }
});

test('an older event replay joins the same two-minute group in chronological order', async (t) => {
  const f = await notificationsFixture(t);
  const issue = await f.create(f.admin, {assigneeId: f.member.id});
  await f.delivered();
  await f.paused(async () => {
    await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {
      labels: ['рейс перенесён'],
    }), 200);
    await f.db.pool.query(
      `UPDATE outbox_events SET created_at=created_at-interval '30 seconds'
       WHERE type='issue.updated' AND payload->>'issueId'=$1`, [issue.id],
    );
  });
  await f.delivered();
  assert.equal(await f.unread(f.member), 1);
  assert.deepEqual((await f.notices(f.member)).items.map(({changes}) => changes), [
    [{kind: 'updated', fields: ['labels']}, {kind: 'created'}],
  ]);
});

for (const action of ['rank', 'sprint'] as const) {
  test('board ' + action + ' changes do not send per-issue notices while task edits still notify', async (t) => {
    const f = await notificationsFixture(t);
    const issue = await f.create(f.admin, {assigneeId: f.member.id});
    const {rows: [board]} = await f.db.pool.query<{id: string; version: number}>(
      'SELECT id,version FROM boards WHERE project_id=$1', [f.main.id],
    );
    assert.ok(board);
    const boardPath = '/boards/' + board.id;
    const sprint = action === 'sprint' ? await response<{id: string}>(
      await f.request(f.admin, boardPath + '/sprints', 'POST', {name: 'Передача вечерней смены'}), 201,
    ) : undefined;
    if (sprint) {
      await response(await f.request(f.admin, boardPath + '/move', 'POST', {
        version: board.version, issueIds: [issue.id], sprintId: sprint.id,
      }), 200);
      await response(await f.request(f.admin, boardPath + '/sprints/' + sprint.id + '/start', 'POST'), 200);
    }
    await f.delivered();
    await f.readAll(f.member);
    const issueNotices = async () => (await f.notices(f.member)).items.filter(notice => notice.issue?.key === issue.key);
    const [before] = await issueNotices();
    if (sprint) {
      await response(await f.request(f.admin, boardPath + '/sprints/' + sprint.id + '/complete', 'POST', {
        nextSprintId: null,
      }), 200);
      assert.equal((await f.db.pool.query('SELECT board_sprint_id FROM issues WHERE id=$1', [issue.id])).rows[0]?.board_sprint_id, null);
    } else {
      await response(await f.request(f.admin, boardPath + '/move', 'POST', {
        version: board.version, issueIds: [issue.id],
      }), 200);
    }
    await f.delivered();
    assert.deepEqual(await issueNotices(), [before]);
    if (!sprint) assert.equal(await f.unread(f.member), 0);
    await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {labels: ['срочная выдача']}), 200);
    await f.delivered();
    assert.deepEqual((await issueNotices()).map(({read, changes}) => [read, changes]), [
      [false, [{kind: 'created'}, {kind: 'updated', fields: ['labels']}]],
    ]);
  });
}

test('a large notification group returns five distinct changes with counts and an overflow total', async (t) => {
  const f = await notificationsFixture(t);
  const issue = await f.create(f.admin, {assigneeId: f.member.id, description: 'Смена: @[' + f.member.id + ']'});
  const url = '/issues/' + issue.key;
  const first = await response<IssueComment>(
    await f.request(f.admin, url + '/comments', 'POST', {body: 'Принять термоконтейнеры.'}), 201,
  );
  for (let i = 1; i < 5; i++) {
    await response(await f.request(f.admin, url + '/comments', 'POST', {body: 'Сверить контейнер №' + i}), 201);
  }
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  await response(await f.request(f.admin, url, 'PATCH', {
    statusId: options.statuses.find((status) => status.category === 'done')!.id,
  }), 200);
  await response(await f.request(f.admin, url, 'PATCH', {labels: ['возврат']}), 200);
  await response(await f.request(f.admin, url, 'PATCH', {dueDate: '2027-06-15'}), 200);
  await f.delivered();
  const [group] = (await f.notices(f.member)).items;
  assert.ok(group);
  await f.db.pool.query(
    `WITH events AS (
       INSERT INTO notification_events(id) SELECT gen_random_uuid() FROM generate_series(1,2000) RETURNING id
     )
     INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
     SELECT id,$1,$2,statement_timestamp(),0,'[{"kind":"updated","fields":["dueDate"]}]' FROM events`,
    [f.member.id, group.id],
  );
  const listResponse = await f.request(f.member, '/notifications?limit=1');
  const raw = await listResponse.clone().text();
  const {items: [notice]} = await response<Page<Notice>>(listResponse, 200);
  assert.deepEqual(notice?.changes, [
    {kind: 'created'}, {kind: 'mentioned'}, {kind: 'commented', commentId: first.id, count: 5},
    {kind: 'statusChanged'}, {kind: 'updated', fields: ['labels']},
  ]);
  assert.equal(notice?.moreChanges, 1);
  assert.ok(Buffer.byteLength(raw) < 1500, 'A single group must stay small after thousands of changes');
});

test('project notification rules remove authors, add visible groups, and stay local to the project', async (t) => {
  const f = await notificationsFixture(t);
  const secondProject = await f.project('ROUTE');
  const path = '/projects/' + f.main.id + '/notification-scheme';
  const global = '/notifications/schemes';
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES('Диспетчеры склада') RETURNING id",
  );
  assert.ok(group);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3)', [group.id, f.viewer.id, f.outsider.id]);
  await rejected(await f.request(f.member, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  const current = await response<ProjectScheme>(await f.request(f.admin, path), 200);
  assert.ok(current.scheme.rules.commented.includes('author'));
  const patch = {schemeId: current.scheme.id, version: current.scheme.version, projectVersion: current.projectVersion,
    rules: {commented: ['watchers', 'assignee', 'group:' + group.id]}};
  await rejected(await f.request(f.member, path, 'PATCH', patch), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PATCH', {...patch, rules: {commented: ['sysadmin']}}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'PATCH', {...patch, rules: {commented: ['group:' + randomUUID()]}}), 404, 'NOT_FOUND');
  const saved = await response<ProjectScheme>(await f.request(f.admin, path, 'PATCH', patch), 200);
  assert.deepEqual(saved.scheme.rules.commented, patch.rules.commented);
  assert.deepEqual(saved.scheme.recipientNames, {['group:' + group.id]: 'Диспетчеры склада'});
  await rejected(await f.request(f.admin, path, 'PATCH', patch), 409, 'CONFLICT');
  const assigned = await f.create(f.admin);
  await f.db.pool.query('DELETE FROM issue_watchers WHERE issue_id=$1 AND user_id=$2', [assigned.id, f.admin.id]);
  await response(await f.request(f.member, '/issues/' + assigned.key + '/comments', 'POST', {body: 'Контейнеры пересчитаны.'}), 201);
  await f.delivered();
  assert.deepEqual((await f.notices(f.admin)).items, []);
  assert.deepEqual((await f.notices(f.outsider)).items, []);
  assert.deepEqual((await f.notices(f.viewer)).items.map(({issue, changes}) => [issue?.key, changes[0]?.kind]), [
    [assigned.key, 'commented'],
  ]);
  assert.ok((await response<ProjectScheme>(
    await f.request(f.admin, '/projects/' + secondProject.id + '/notification-scheme'), 200,
  )).scheme.rules.commented.includes('author'));
  await rejected(await f.request(f.admin, global), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/projects/' + randomUUID() + '/notification-scheme'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/projects/нет/notification-scheme'), 400, 'INVALID_INPUT');
});

type Scheme = {id: string; name: string; version: number; recipientNames: Record<string, string>; rules: Record<'created' | 'assigned' | 'statusChanged' | 'commented' | 'updated' | 'mentioned', string[]>};
type ProjectScheme = {scheme: Scheme; projectVersion: number; customized: boolean};

test('notification scheme routes close, resolve, reopen, edit, remove and delete independently', async (t) => {
  const f = await notificationsFixture(t);
  const path = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectScheme>(await f.request(f.admin, path), 200);
  const rules = Object.fromEntries(['resolved', 'closed', 'reopened', 'commentEdited', 'commentDeleted', 'deleted']
    .map(kind => [kind, ['user:' + f.viewer.id, 'user:' + f.outsider.id]]));
  await response(await f.request(f.admin, path, 'PATCH', {schemeId: current.scheme.id, version: current.scheme.version,
    projectVersion: current.projectVersion, rules}), 200);
  const issue = await f.create(f.admin);
  const url = '/issues/' + issue.key;
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const done = options.statuses.find(status => status.category === 'done')!;
  const progress = options.statuses.find(status => status.category === 'in_progress')!;
  const workflowPath = '/projects/' + f.main.id + '/workflow';
  const workflow = await response<WorkflowState>(await f.request(f.admin, workflowPath), 200);
  const closed = {id:randomUUID(), name:'Выдача закрыта', category:'done' as const, color:'#246d60'};
  workflow.live.statuses.push(closed);
  const flow = workflow.live.workflows.find(candidate => !candidate.typeIds.length)!;
  flow.statusIds.push(closed.id);
  flow.transitions.push({from:done.id, to:closed.id, name:closed.name});
  const draft = await response<WorkflowState>(await f.request(f.admin, workflowPath + '/draft', 'PUT', {version:workflow.version, scheme:workflow.live}), 200);
  await response(await f.request(f.admin, workflowPath + '/publish', 'POST', {version:draft.version}), 200);
  await f.paused(async () => {
    await response(await f.request(f.admin, url, 'PATCH', {statusId: done.id}), 200);
    await response(await f.request(f.admin, url, 'PATCH', {statusId: closed.id}), 200);
    await response(await f.request(f.admin, url, 'PATCH', {statusId: progress.id}), 200);
  });
  await f.delivered();
  const comment = await response<IssueComment>(await f.request(f.admin, url + '/comments', 'POST', {body:'Детали выдачи.'}), 201);
  await response(await f.request(f.admin, url + '/comments/' + comment.id, 'PATCH', {version:comment.version, body:'Детали защищённой выдачи.'}), 200);
  await f.delivered();
  await response(await f.request(f.admin, url + '/comments/' + comment.id, 'DELETE'), 204);
  await f.delivered();
  assert.deepEqual((await f.notices(f.viewer)).items.flatMap(item => item.changes.map(change => change.kind)),
    ['resolved', 'closed', 'reopened', 'commentEdited', 'commentDeleted']);
  await response(await f.request(f.admin, url, 'DELETE'), 204);
  await f.delivered();
  const {items: [deleted]} = await f.notices(f.viewer);
  assert.deepEqual(deleted?.issue, {key:issue.key, title:issue.title, deleted:true});
  assert.deepEqual(deleted?.changes, [{kind:'deleted'}]);
  assert.deepEqual((await f.notices(f.outsider)).items, []);
});

test('a move uses the destination notification scheme and reaches only destination readers', async t => {
  const f = await notificationsFixture(t);
  const destination = await f.project('ROUTE');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'viewer')", [destination.id,f.viewer.id]);
  const prefix = '/projects/' + destination.id;
  const scheme = prefix + '/notification-scheme';
  const current = await response<ProjectScheme>(await f.request(f.admin, scheme), 200);
  await response(await f.request(f.admin, scheme, 'PATCH', {schemeId:current.scheme.id, version:current.scheme.version,
    projectVersion:current.projectVersion, rules:{moved:['user:' + f.viewer.id,'user:' + f.member.id]}}), 200);
  const issue = await f.create(f.admin);
  const {types} = await response<IssueOptions>(await f.request(f.admin, prefix + '/issue-options'), 200);
  const moved = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key + '/move', 'POST', {
    projectId:destination.id, typeId:types.find(type => type.isDefault)!.id,
  }), 200);
  await f.delivered();
  assert.deepEqual((await f.notices(f.viewer)).items.map(({issue,changes}) => [issue?.key,changes[0]?.kind]), [[moved.key,'moved']]);
  assert.deepEqual((await f.notices(f.member)).items, []);
});

test('a named notification event is dispatched only by its workflow post-function, until archived', async (t) => {
  const f = await notificationsFixture(t);
  const sysadmin = await f.user('Наталья Соколова');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [sysadmin.id]);
  const directory = '/notifications/custom-events';
  const created = {name:'Подтверждена выдача партии', description:'После сверки складской ведомости'};
  await rejected(await f.request(f.admin, directory, 'POST', created), 403, 'FORBIDDEN');
  await rejected(await f.request(sysadmin, directory, 'POST', {...created, name:''}), 400, 'INVALID_INPUT');
  const custom = await response<{id:string; version:number}>(await f.request(sysadmin, directory, 'POST', created), 201);
  await rejected(await f.request(sysadmin, directory, 'POST', created), 409, 'CONFLICT');
  const project = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectScheme>(await f.request(f.admin, project), 200);
  await response(await f.request(f.admin, project, 'PATCH', {schemeId:current.scheme.id, version:current.scheme.version,
    projectVersion: current.projectVersion, rules:{['custom:' + custom.id]:['user:' + f.viewer.id]}}), 200);
  const issue = await f.create(f.admin);
  const path = '/issues/' + issue.key + '/notification-events';
  const missing = await response(await f.request(f.outsider, '/issues/MISSING-1/notification-events', 'POST', {eventId:custom.id}), 404);
  for (const caller of [f.outsider, f.member, f.admin, sysadmin]) {
    assert.deepEqual(await response(await f.request(caller, path, 'POST', {eventId:custom.id}), 404), missing);
    assert.equal((await f.request(caller, path)).status, 404);
  }
  const emitted = () => f.db.pool.query("SELECT id FROM outbox_events WHERE type=$1 AND payload->>'eventId'=$2",
    ['notification.event.emitted', custom.id]);
  assert.equal((await emitted()).rowCount, 0);
  const workflowPath = '/projects/' + f.main.id + '/workflow';
  const workflow = await response<WorkflowState>(await f.request(f.admin, workflowPath), 200);
  const flow = workflow.live.workflows.find(candidate => !candidate.typeIds.length)!;
  const next = flow.transitions.find(edge => (edge.from === null || edge.from === issue.statusId) && edge.to !== issue.statusId)!;
  next.notificationEventId = custom.id;
  next.permission = 'notification.event.emit';
  const draft = await response<WorkflowState>(await f.request(f.admin, workflowPath + '/draft', 'PUT', {version:workflow.version, scheme:workflow.live}), 200);
  await response(await f.request(f.admin, workflowPath + '/publish', 'POST', {version:draft.version}), 200);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {statusId:next.to}), 200);
  await f.delivered('notification.event.emitted');
  assert.equal((await emitted()).rowCount, 1);
  assert.equal((await f.notices(f.viewer)).items[0]?.changes[0]?.customEventName, created.name);
  await response(await f.request(sysadmin, directory + '/' + custom.id, 'PATCH', {version: custom.version, archived:true}), 200);
  await rejected(await f.request(sysadmin, directory + '/' + custom.id, 'PATCH', {version:custom.version, archived:false}), 409, 'CONFLICT');
  const nextIssue = await f.create(f.admin);
  await response(await f.request(f.member, '/issues/' + nextIssue.key, 'PATCH', {statusId:next.to}), 200);
  assert.equal((await emitted()).rowCount, 1);
});

test('worklog notice checks live audience again after removal and former recipients lose the notices', async t => {
  const f = await notificationsFixture(t);
  const scheme = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectScheme>(await f.request(f.admin, scheme), 200);
  const editor = await f.user('Диспетчер четвёртой смены');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [f.main.id, editor.id]);
  const recipients = ['user:' + f.member.id, 'user:' + f.viewer.id, 'user:' + f.outsider.id];
  await response(await f.request(f.admin, scheme, 'PATCH', {schemeId:current.scheme.id, version:current.scheme.version,
    projectVersion:current.projectVersion, rules:{worklogCreated:recipients, worklogUpdated:recipients, worklogDeleted:recipients}}), 200);
  const issue = await f.create(f.admin);
  const path = '/issues/' + issue.key + '/worklogs';
  const log = await response<Worklog>(await f.request(editor, path, 'POST', {seconds:'45m', startedAt:'2026-11-22T06:35:00Z',
    visibility:{kind:'role', id:'member'}, comment:'Сверка пломб в зоне разгрузки.'}), 201);
  await f.delivered('worklog.recorded');
  assert.deepEqual((await f.notices(f.member)).items.flatMap(item => item.changes.map(change => change.kind)), ['worklogCreated']);
  await response(await f.request(editor, path + '/' + log.id, 'PATCH', {comment:'Сверка пломб завершена.'}), 200);
  await f.delivered('worklog.recorded');
  assert.deepEqual((await f.notices(f.member)).items.flatMap(item => item.changes.map(change => change.kind)), ['worklogCreated','worklogUpdated']);
  await response(await f.request(editor, path + '/' + log.id, 'DELETE'), 204);
  await f.delivered('worklog.recorded');
  assert.deepEqual((await f.notices(f.member)).items.flatMap(item => item.changes.map(change => change.kind)), ['worklogDeleted']);
  assert.deepEqual((await f.notices(f.viewer)).items, []);
  assert.deepEqual((await f.notices(f.outsider)).items, []);
  await f.db.pool.query("UPDATE project_members SET role='viewer' WHERE project_id=$1 AND user_id=$2", [f.main.id,f.member.id]);
  assert.ok((await f.notices(f.member)).items.every(item => item.issue === null && !item.changes.length));
});

test('notification schemes resolve project lead and current actor with normal visibility and own-action rules', async (t) => {
  const f = await notificationsFixture(t);
  const path = '/projects/' + f.main.id + '/notification-scheme';
  const current = await response<ProjectScheme>(await f.request(f.admin, path), 200);
  const patch = {schemeId: current.scheme.id, version: current.scheme.version, projectVersion: current.projectVersion,
    rules: {created: [], commented: ['projectLead', 'currentUser', 'user:' + f.outsider.id]}};
  await rejected(await f.request(f.member, path, 'PATCH', patch), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PATCH', {...patch, rules: {commented: ['userField:не UUID']}}), 400, 'INVALID_INPUT');
  const saved = await response<ProjectScheme>(await f.request(f.admin, path, 'PATCH', patch), 200);
  assert.deepEqual(saved.scheme.rules.commented, patch.rules.commented);
  await rejected(await f.request(f.admin, path, 'PATCH', patch), 409, 'CONFLICT');
  const issue = await f.create(f.admin);
  const url = '/issues/' + issue.key + '/comments';
  await response(await f.request(f.member, url, 'POST', {body: 'Ведомость распределена между сменами.'}), 201);
  await f.delivered();
  assert.equal(await f.unread(f.member), 0);
  const preferences = await f.settings(f.member);
  await response(await f.request(f.member, '/notifications/preferences', 'PUT', {...preferences, muteOwnActions: false}), 200);
  await response(await f.request(f.member, url, 'POST', {body: 'Вечерняя смена получила ведомость.'}), 201);
  await f.delivered();
  assert.equal(await f.unread(f.member), 1);
  assert.equal(await f.unread(f.outsider), 0);
  assert.equal(await f.unread(f.admin), 1);
});

test('component leads and custom user and group values are expanded within the project and deduplicated', async t => {
  const f = await notificationsFixture(t);
  const prefix = '/projects/' + f.main.id;
  const component = await response<{id:string}>(await f.request(f.admin, prefix + '/components', 'POST', {
    name:'Погрузка и сортировка', leadId:f.viewer.id,
  }), 201);
  const userField = await response<{id:string}>(await f.request(f.admin, prefix + '/custom-fields', 'POST', {
    name:'Ответственные за ведомость', kind:'users',
  }), 201);
  const groupField = await response<{id:string}>(await f.request(f.admin, prefix + '/custom-fields', 'POST', {
    name:'Группа вечерней смены', kind:'group',
  }), 201);
  const textField = await response<{id:string}>(await f.request(f.admin, prefix + '/custom-fields', 'POST', {
    name:'Номер ведомости', kind:'text',
  }), 201);
  const additional = await f.user('Старший диспетчер');
  const {rows:[group]} = await f.db.pool.query<{id:string}>("INSERT INTO permission_groups(name) VALUES('Диспетчеры склада') RETURNING id");
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, additional.id]);
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2),($1,$3),($1,$4)', [group!.id, additional.id, f.viewer.id, f.outsider.id]);
  const scheme = prefix + '/notification-scheme';
  await rejected(await f.request(f.member, scheme + '/fields/userField'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, scheme + '/fields/not-a-field-kind'), 400, 'INVALID_INPUT');
  const fields = await response<Page<{id:string; name:string}>>(await f.request(f.admin, scheme + '/fields/userField'), 200);
  assert.deepEqual(fields.items, [{id:userField.id, name:'Ответственные за ведомость'}]);
  const current = await response<ProjectScheme>(await f.request(f.admin, scheme), 200);
  const patch = {schemeId:current.scheme.id, version:current.scheme.version, projectVersion:current.projectVersion};
  await rejected(await f.request(f.admin, scheme, 'PATCH', {...patch, rules:{commented:['userField:' + textField.id]}}), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, scheme, 'PATCH', {...patch, rules:{commented:[
    'componentLead','userField:' + userField.id,'groupField:' + groupField.id,
  ]}}), 200);
  const issue = await f.create(f.admin, {extensions:{components:[component.id], customFields:{
    [userField.id]:[f.member.id,f.viewer.id], [groupField.id]:group!.id,
  }}});
  await response(await f.request(f.admin, '/issues/' + issue.key + '/comments', 'POST', {body:'Ведомость подписана.'}), 201);
  await f.delivered();
  for (const person of [f.member,f.viewer,additional]) {
    assert.equal(await f.unread(person), 1);
    assert.deepEqual((await f.notices(person)).items[0]?.changes.map(change => change.kind), ['commented']);
  }
  assert.equal(await f.unread(f.outsider), 0);
});

test('only system administrators can copy and assign shared notification schemes', async (t) => {
  const f = await notificationsFixture(t);
  const sysadmin = await f.user('Марина Белова');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [sysadmin.id]);
  const directory = '/notifications/schemes';
  const project = '/projects/' + f.main.id + '/notification-scheme';
  const {items: [original]} = await response<Page<Scheme>>(await f.request(sysadmin, directory), 200);
  assert.ok(original);
  await rejected(await f.request(f.admin, directory, 'POST', {name: 'Ночная смена', sourceId: original.id}), 403, 'FORBIDDEN');
  const copy = await response<Scheme>(await f.request(sysadmin, directory, 'POST', {
    name: 'Ночная смена', sourceId: original.id,
  }), 201);
  assert.deepEqual(copy.rules, original.rules);
  const rules = {commented: ['role:viewer', 'user:' + f.viewer.id], mentioned: []};
  const edited = await response<Scheme>(await f.request(sysadmin, directory + '/' + copy.id, 'PATCH', {version: copy.version, rules}), 200);
  assert.deepEqual(edited.rules.commented, rules.commented);
  await rejected(await f.request(f.admin, project + '/assignment', 'PUT', {schemeId: copy.id}), 403, 'FORBIDDEN');
  await rejected(await f.request(sysadmin, project + '/assignment', 'PUT', {schemeId: randomUUID()}), 404, 'NOT_FOUND');
  const previous = await response<ProjectScheme>(await f.request(sysadmin, project), 200);
  await rejected(await f.request(sysadmin, project + '/assignment', 'PUT', {schemeId:copy.id, projectVersion:previous.projectVersion + 1}), 409, 'CONFLICT');
  const assigned = await response<ProjectScheme>(await f.request(sysadmin, project + '/assignment', 'PUT', {
    schemeId:copy.id, projectVersion:previous.projectVersion,
  }), 200);
  assert.deepEqual(assigned.scheme, edited);
  assert.equal(assigned.customized, false);
  assert.deepEqual(await response<ProjectScheme>(await f.request(f.admin, project), 200), assigned);
  const issue = await f.create(f.admin);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/comments', 'POST', {
    body: 'Ведомость у диспетчера @[' + f.member.id + ']',
  }), 201);
  await f.delivered();
  assert.equal(await f.unread(f.member), 0);
  assert.equal(await f.unread(f.viewer), 1);
  assert.equal((await f.notices(f.viewer)).items[0]?.changes.length, 1);
});

for (const missingTimestamp of [false, true]) {
  test(missingTimestamp ? 'a cleaned outbox timestamp skips dead letter delivery' : 'a late event before a closed group creates a separate notification', async (t) => {
    const f = await notificationsFixture(t);
    const issue = await f.create(f.admin, {assigneeId: f.member.id});
    // Stage a failed event and let the live lane advance past it before replay.
    await f.delivered();
    await f.readAll(f.member);
    await f.db.pool.query(
      "UPDATE notifications SET first_event_at=first_event_at-interval '15 minutes', last_event_at=last_event_at-interval '15 minutes'",
    );
    const [old] = (await f.notices(f.member)).items;
    assert.ok(old);
    const replayId = randomUUID();
    const {rows: [staged]} = await f.db.pool.query<{at: Date}>(
      `WITH receipt AS (INSERT INTO notification_events(id) VALUES($1))
       INSERT INTO outbox_events(id,type,payload,created_at)
       VALUES($1,'issue.updated',jsonb_build_object('projectId',$2::uuid,'issueId',$3::uuid,'actorId',$4::uuid,'fields',ARRAY['dueDate']),$5)
       RETURNING created_at AS at`,
      [replayId, f.main.id, issue.id, f.admin.id, new Date(Date.parse(old.createdAt) - 15000)],
    );
    assert.ok(staged);
    await f.delivered();
    await f.db.pool.query('DELETE FROM notification_events WHERE id=$1', [replayId]);
    if (missingTimestamp) await f.db.pool.query('DELETE FROM outbox_events WHERE id=$1', [replayId]);
    const {rows: [dead]} = await f.db.pool.query<{id: string}>(
      `INSERT INTO outbox_dead_letters(consumer,event_id,type,payload,attempts,error,retry_at)
       VALUES('notifications.deliver',$1,'issue.updated',
       jsonb_build_object('projectId',$2::uuid,'issueId',$3::uuid,'actorId',$4::uuid,'fields',ARRAY['dueDate']),8,'delivery failed',now())
       RETURNING id`, [replayId, f.main.id, issue.id, f.admin.id],
    );
    assert.ok(dead);
    for (let i = 0; i < 80; i++) {
      if (!(await f.db.pool.query('SELECT 1 FROM outbox_dead_letters WHERE id=$1', [dead.id])).rowCount) break;
      assert.ok(i < 79, 'dead letter was not replayed');
      await delay(25);
    }
    const {items} = await f.notices(f.member);
    if (missingTimestamp) {
      assert.deepEqual(items, [old]);
      assert.equal(await f.unread(f.member), 0);
    } else {
      assert.equal(items.length, 2);
      assert.deepEqual(items[0], old);
      assert.equal(items[1]?.createdAt, staged.at.toISOString());
      assert.deepEqual(items[1]?.changes, [{kind: 'updated', fields: ['dueDate']}]);
      assert.equal(await f.unread(f.member), 1);
    }
  });
}

test('restricted comment notices filter delivery and grouped unread state after audience revocation', async t => {
  const f = await notificationsFixture(t);
  const issue = await f.create(f.admin);
  const path = '/issues/' + issue.key;
  await f.delivered();
  await response(await f.request(f.viewer, path + '/watchers','PUT'),200);
  const {rows:[group]} = await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Расчёт тарифа перевозчиков') RETURNING id`);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.admin.id]);
  const add = (body: string, visibility?: unknown) => f.request(f.admin,path+'/comments','POST',{body,visibility})
    .then(res => response<IssueComment>(res,201));
  const visibility = {type:'group',id:group!.id};
  await add('Внутренние цены перевозчика @['+f.viewer.id+'].',visibility);
  await f.delivered();
  assert.deepEqual((await f.notices(f.viewer)).items,[]);
  assert.equal(await f.unread(f.viewer),0);

  const publicComment = await add('Общий график опубликован для склада.');
  await f.delivered();
  const original = (await f.notices(f.viewer)).items[0]!;
  assert.equal(original.changes[0]?.commentId,publicComment.id);
  await f.readAll(f.viewer);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.viewer.id]);
  const restricted = await add('Коммерческое предложение перевозчика от 18 ноября.',visibility);
  await f.delivered();
  const allowed = (await f.notices(f.viewer)).items[0]!;
  assert.equal(allowed.id,original.id);
  assert.equal(allowed.changes[0]?.count,2);
  assert.equal(await f.unread(f.viewer),1);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.viewer.id]);
  const reduced = (await f.notices(f.viewer)).items[0]!;
  assert.deepEqual(reduced,{...original,read:true});
  assert.equal(await f.unread(f.viewer),0);

  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.viewer.id]);
  await f.paused(async () => {
    await add('Детали ставки за дополнительную разгрузку.',visibility);
    await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.viewer.id]);
  });
  await f.delivered();
  assert.equal((await f.db.pool.query(`SELECT FROM notification_changes WHERE user_id=$1
    AND changes @> $2::jsonb`,[f.viewer.id,JSON.stringify([{commentId:restricted.id}])])).rowCount,1);
  assert.equal((await f.db.pool.query('SELECT FROM notification_changes WHERE user_id=$1',[f.viewer.id])).rowCount,2);
  assert.deepEqual((await f.notices(f.viewer,'?unread=true')).items,[]);

  const published = await f.paused(async () => {
    const first = await add('Закрытый черновик доплаты.',visibility);
    await response(await f.request(f.admin,path+'/comments/'+first.id,'PATCH',{
      body:'Условия опубликованы.',visibility:{type:'public'},version:1,
    }),200);
    return first.id;
  });
  await f.delivered();
  await response(await f.request(f.viewer,path+'/comments/'+published),200);
  assert.deepEqual((await f.notices(f.viewer)).items,[{...original,read:true}]);
});

test('only the comment author gets an in-app reaction notice, once for a live readable reaction', async t => {
  const f=await notificationsFixture(t);
  const issue=await f.create(f.admin);
  await f.delivered();
  const path='/issues/'+issue.key;
  await response(await f.request(f.viewer,path+'/watchers','PUT'),200);
  const {rows:[group]}=await f.db.pool.query<{id:string}>(`
    INSERT INTO permission_groups(name) VALUES('Ответственные за претензии') RETURNING id`);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2),($1,$3)',
    [group!.id,f.admin.id,f.member.id]);
  const comment=await response<IssueComment>(await f.request(f.member,path+'/comments','POST',{
    body:'Сумма акта от 17 ноября сверена с договором.',visibility:{type:'group',id:group!.id},
  }),201);
  await f.delivered();
  await f.readAll(f.admin);
  await f.readAll(f.member);
  const react=(user:IssueTestUser,reaction:string,method='PUT') =>
    f.request(user,path+'/comments/'+comment.id+'/reactions/'+reaction,method);
  await response(await react(f.member,'heart'),200);
  await f.delivered();
  assert.equal(await f.unread(f.member),0);
  await rejected(await react(f.viewer,'heart'),404,'NOT_FOUND');
  const results=await Promise.all([react(f.admin,'heart'),react(f.admin,'heart')]);
  for (const res of results) await response(res,200);
  await f.delivered();
  const [notice]= (await f.notices(f.member,'?unread=true')).items;
  assert.equal(notice?.actor?.id,f.admin.id);
  assert.deepEqual(notice?.changes,[{kind:'commentReacted',commentId:comment.id}]);
  assert.equal(await f.unread(f.member),1);
  assert.equal(await f.unread(f.admin),0);
  assert.equal(await f.unread(f.viewer),0);

  await f.readAll(f.member);
  await f.paused(async () => {
    await response(await react(f.admin,'eyes'),200);
    await response(await react(f.admin,'eyes','DELETE'),200);
    await response(await react(f.admin,'laugh'),200);
    await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2',[group!.id,f.member.id]);
  });
  await f.delivered();
  assert.equal(await f.unread(f.member),0);
  assert.deepEqual((await f.notices(f.member,'?unread=true')).items,[]);
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)',[group!.id,f.member.id]);
  await f.paused(async () => {
    await response(await react(f.admin,'eyes'),200);
    await response(await react(f.admin,'eyes','DELETE'),200);
    await response(await react(f.admin,'eyes'),200);
  });
  await f.delivered();
  assert.equal(await f.unread(f.member),1);
  assert.deepEqual((await f.notices(f.member,'?unread=true')).items[0]?.changes,
    [{kind:'commentReacted',commentId:comment.id,count:2}]);
  assert.equal((await f.db.pool.query(`SELECT FROM notification_changes h JOIN outbox_events e ON e.id=h.event_id
    WHERE h.user_id=$1 AND e.type='comment.reaction.changed'`,[f.member.id])).rowCount,2);
});
