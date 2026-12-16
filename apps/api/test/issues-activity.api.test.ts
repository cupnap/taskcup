import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { until } from './fixtures/webhooks';
import {
  documentLimits,
  type Issue,
  type IssueActivityItem,
  type IssueComment,
  type IssueHistory,
  type IssueOptions,
  type IssueWatchState,
  type Page,
} from '@taskcup/shared';
import { allowViewerAssignment, issueFixture, rejected, response } from './issues-fixture';

test('comments preserve markdown, mark edits and apply own and any permissions', async (t) => {
  const { request, admin, member, viewer, list, db } = await issueFixture(t);
  const issue = await response<Issue>(await request(admin, list, 'POST', {
    title: 'Проверить регламент приёмки курьеров',
  }), 201);
  const url = '/issues/' + issue.key + '/comments';
  const body = '### Итоги проверки\n\n    Сверить контрольный код\n\n' +
    'На складе осталось два места под новые отправления. '.repeat(200) +
    '\n\n<script>alert("уязвимость")</script>';
  const original = await response<IssueComment>(await request(admin, url, 'POST', { body }), 201);
  assert.equal(original.body, body);
  assert.equal(original.issueId, issue.id);
  assert.deepEqual(original.author, { id: admin.id, name: 'Архивариус Декораций' });
  assert.equal(original.authorId, admin.id);
  assert.equal(original.editedAt, null);

  const originalUrl = url + '/' + original.id;
  await rejected(await request(viewer, url, 'POST', { body: 'Я проверю регламент' }), 403, 'FORBIDDEN');
  await rejected(await request(member, originalUrl, 'PATCH', { body: 'Чужая правка', version: original.version }), 403, 'FORBIDDEN');
  await rejected(await request(member, originalUrl, 'DELETE'), 403, 'FORBIDDEN');
  const own = await response<IssueComment>(await request(member, url, 'POST', { body: 'Проверил накладные' }), 201);
  const ownUrl = url + '/' + own.id;
  const edited = await response<IssueComment>(await request(member, ownUrl, 'PATCH', {
    body: 'Проверил накладные и маршрутные листы', version: own.version,
  }), 200);
  assert.equal(edited.body, 'Проверил накладные и маршрутные листы');
  assert.equal(edited.createdAt, own.createdAt);
  assert.ok(edited.editedAt);
  const moderated = await response<IssueComment>(await request(admin, ownUrl, 'PATCH', {
    body: 'Сверено с журналом выдачи', version: edited.version,
  }), 200);
  assert.equal(moderated.body, 'Сверено с журналом выдачи');
  assert.equal(moderated.authorId, member.id);
  const visible = await response<Page<IssueComment>>(await request(viewer, url), 200);
  assert.deepEqual(visible, { items: [moderated, original], nextCursor: null });
  await response(await request(admin, ownUrl, 'DELETE'), 204);
  const removable = await response<IssueComment>(await request(member, url, 'POST', { body: 'Черновик' }), 201);
  await response(await request(member, url + '/' + removable.id, 'DELETE'), 204);
  assert.deepEqual((await response<Page<IssueComment>>(await request(viewer, url), 200)).items, [original]);
  const deletedHistory = await response<Page<IssueHistory>>(await request(viewer, '/issues/' + issue.key + '/history'), 200);
  assert.ok(deletedHistory.items.every(({field}) => field !== 'commentBody.' + own.id));
  const { rows } = await db.pool.query<{type: string; total: number}>(
    `SELECT type,count(*)::int AS total FROM outbox_events WHERE payload->>'issueId'=$1
      AND type IN ('issue.commented','issue.comment.edited','issue.comment.deleted')
      GROUP BY type ORDER BY type`,
    [issue.id],
  );
  assert.deepEqual(rows, [
    { type: 'issue.comment.deleted', total: 2 },
    { type: 'issue.comment.edited', total: 2 },
    { type: 'issue.commented', total: 3 },
  ]);
  const { rows: editedIds } = await db.pool.query<{comment_id: string}>(
    "SELECT payload->>'commentId' AS comment_id FROM outbox_events WHERE payload->>'issueId'=$1 AND type='issue.comment.edited'",
    [issue.id],
  );
  assert.deepEqual(editedIds.map(({comment_id}) => comment_id), [own.id, own.id]);
});

test('history records every edited field and activity filters comments and changes', async (t) => {
  const { request, admin, member, viewer, list, options, db } = await issueFixture(t);
  const config = await response<IssueOptions>(await request(admin, options), 200);
  const parent = await response<Issue>(await request(admin, list, 'POST', {
    title: 'Запуск вечерней доставки',
    typeId: config.types.find((type) => type.epic)!.id,
  }), 201);
  const original = await response<Issue>(await request(member, list, 'POST', {
    title: 'Перевезти посылки на резервный склад',
  }), 201);
  const url = '/issues/' + original.key;
  const patch = {
    title: 'Уточнить адрес резервного склада',
    description: '### Контакты\n\nСогласовать с дежурным диспетчером.',
    descriptionVersion: original.descriptionVersion,
    typeId: config.types.find((type) => type.name === 'Баг')!.id,
    statusId: config.statuses.find((status) => status.category === 'done')!.id,
    priorityId: config.priorities[0]!.id,
    assigneeId: admin.id,
    parentId: parent.id,
    labels: ['диспетчерская', 'резерв'],
    dueDate: '2028-11-28',
  };
  const changed = await response<Issue>(await request(member, url, 'PATCH', patch), 200);
  await response<Issue>(await request(member, url, 'PATCH', { title: patch.title }), 200);
  const fields = [
    'title', 'description', 'typeId', 'statusId', 'priorityId', 'assigneeId',
    'parentId', 'labels', 'dueDate', 'resolvedAt',
  ] as const;
  await db.pool.query("UPDATE users SET name='Автор Изменений' WHERE id=$1", [admin.id]);
  await db.pool.query("DELETE FROM project_members WHERE user_id=$1 AND project_id=$2", [admin.id, original.projectId]);
  const { items: changes } = await response<Page<IssueHistory>>(await request(viewer, url + '/history'), 200);
  assert.deepEqual(changes.map(({field}) => field).sort(), [...fields].sort());
  for (const field of fields) {
    const change = changes.find((item) => item.field === field)!;
    assert.equal(change.issueId, original.id);
    assert.deepEqual(change.actor, { id: member.id, name: 'Ведущий Карандашей' });
    assert.equal(change.actorId, member.id);
    assert.ok(Date.parse(change.createdAt));
    const display = {
      typeId: [original.type.name, changed.type.name],
      statusId: [original.status.name, changed.status.name],
      priorityId: [original.priority.name, changed.priority.name],
      assigneeId: [null, 'Автор Изменений'],
      parentId: [null, parent.key],
      description: [original.descriptionDocument, changed.descriptionDocument],
    } as const;
    const [before, after] = field in display
      ? display[field as keyof typeof display] : [original[field], changed[field]];
    assert.deepEqual(change.before, before, field + ' before');
    assert.deepEqual(change.after, after, field + ' after');
  }
  const comment = await response<IssueComment>(await request(member, url + '/comments', 'POST', {
    body: 'Подтверждаю адрес и время.',
  }), 201);
  const all = await response<Page<IssueActivityItem>>(await request(viewer, url + '/activity'), 200);
  assert.equal(all.items.length, fields.length + 1);
  assert.deepEqual(all.items[0], { id: comment.id, createdAt: comment.createdAt, kind: 'comment', comment });
  const commentsOnly = await response<Page<IssueActivityItem>>(await request(viewer, url + '/activity?kind=comments'), 200);
  assert.deepEqual(commentsOnly.items, [all.items[0]]);
  const historyOnly = await response<Page<IssueActivityItem>>(await request(viewer, url + '/activity?kind=history'), 200);
  assert.deepEqual(historyOnly.items, changes.map((history) => ({
    id: history.id, createdAt: history.createdAt, kind: 'history', history,
  })));
  await db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [original.projectId, admin.id]);
  await response(await request(admin, '/issues/' + parent.key, 'DELETE'), 204);
  assert.equal((await response<Issue>(await request(viewer, url), 200)).parentId, null);
  // Children are detached by the parent removal transfer, which records their history after the deletion commits.
  const historicalParent = await until(async () => {
    const afterRemoval = await response<Page<IssueHistory>>(await request(viewer, url + '/history'), 200);
    const parentChanges = afterRemoval.items.filter((item) => item.field === 'parentId');
    return parentChanges.length > 1 ? parentChanges : undefined;
  }, 'the parent removal transfer should record the detached parent');
  assert.ok(historicalParent.some(({ before }) => JSON.stringify(before) === '{"deleted":true}'));
  assert.ok(historicalParent.some(({ after }) => JSON.stringify(after) === '{"deleted":true}'));
});

test('watching automatically includes author, assignee and commenters and allows idempotent self service', async (t) => {
  const { request, admin, member, viewer, outsider, list, db } = await issueFixture(t);
  await allowViewerAssignment(db);
  const issue = await response<Issue>(await request(admin, list, 'POST', {
    title: 'Разобрать очередь ночных отправлений', assigneeId: viewer.id,
  }), 201);
  const url = '/issues/' + issue.key;
  const watchers = url + '/watchers';
  assert.deepEqual(await response<IssueWatchState>(await request(admin, watchers), 200), { watching: true, count: 2 });
  assert.deepEqual(await response<IssueWatchState>(await request(viewer, watchers), 200), { watching: true, count: 2 });
  assert.deepEqual(await response<IssueWatchState>(await request(member, watchers), 200), { watching: false, count: 2 });
  await rejected(await request(outsider, watchers, 'PUT'), 404, 'NOT_FOUND');
  assert.deepEqual(await response(await request(viewer, watchers, 'DELETE'), 200), {watching: false, count: 1});
  assert.deepEqual(await response(await request(viewer, watchers, 'PUT'), 200), {watching: true, count: 2});
  const commentUrl = url + '/comments';
  await response(await request(member, commentUrl, 'POST', { body: 'Начинаю сверку' }), 201);
  assert.deepEqual(await response<IssueWatchState>(await request(member, watchers), 200), { watching: true, count: 3 });
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await response<IssueWatchState>(await request(member, watchers, 'DELETE'), 200), { watching: false, count: 2 });
  }
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await response<IssueWatchState>(await request(member, watchers, 'PUT'), 200), { watching: true, count: 3 });
  }
  const { rows } = await db.pool.query<{type: string; total: number}>(
    `SELECT type,count(*)::int AS total FROM outbox_events WHERE payload->>'issueId'=$1
      AND type IN ('issue.commented','issue.watch.changed') GROUP BY type ORDER BY type`, [issue.id],
  );
  assert.deepEqual(rows, [{type: 'issue.commented', total: 1}, {type: 'issue.watch.changed', total: 4}]);
});

test('activity endpoints hide private issues and reject invalid and unrelated input', async (t) => {
  const { request, admin, member, outsider, list } = await issueFixture(t);
  const issue = await response<Issue>(await request(admin, list, 'POST', { title: 'Закрытый аудит склада' }), 201);
  const other = await response<Issue>(await request(member, list, 'POST', { title: 'Обновить реестр накладных' }), 201);
  const root = '/issues/' + issue.key;
  const url = root + '/comments';
  for (const segment of ['comments', 'history', 'activity', 'watchers']) {
    await rejected(await request(outsider, root + '/' + segment), 404, 'NOT_FOUND');
    await rejected(await request(member, '/issues/SHIP-950/' + segment), 404, 'NOT_FOUND');
    await rejected(await request(member, '/issues/invalid/' + segment), 400, 'INVALID_INPUT');
  }
  for (const body of [{ body: '' }, { body: ' \n\t' }, { body: 'Неверный\0текст' }, { body: 'ж'.repeat(documentLimits.maxText + 1) }]) {
    await rejected(await request(member, url, 'POST', body), 400, 'INVALID_INPUT');
  }
  await rejected(await request(member, url + '?limit=-3'), 400, 'INVALID_INPUT');
  await rejected(await request(member, root + '/activity?kind=bogus'), 400, 'INVALID_INPUT');
  await rejected(await request(member, root + '/history?cursor=broken'), 400, 'INVALID_INPUT');
  await rejected(await request(member, root + '/watchers', 'PUT', { userId: admin.id }), 400, 'INVALID_INPUT');
  await rejected(await request(member, url + '/not-a-uuid', 'PATCH', { body: 'Уточнение адреса', version: 1 }), 400, 'INVALID_INPUT');
  await rejected(await request(member, url + '/' + randomUUID(), 'DELETE'), 404, 'NOT_FOUND');
  const comment = await response<IssueComment>(await request(admin, url, 'POST', { body: 'Внутреннее обсуждение' }), 201);
  await rejected(await request(admin, '/issues/' + other.key + '/comments/' + comment.id, 'DELETE'), 404, 'NOT_FOUND');
});

test('activity keyset pages keep every row when over a thousand changes share a timestamp', async (t) => {
  const { request, admin, viewer, list, db } = await issueFixture(t);
  const issue = await response<Issue>(await request(admin, list, 'POST', { title: 'График развоза по районам' }), 201);
  await db.pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
      SELECT $1,$2,'title',to_jsonb('График ' || i),to_jsonb('График ' || (i+1)),
        statement_timestamp() FROM generate_series(1,1101) AS i`,
    [issue.id, admin.id],
  );
  const ids = new Set<string>();
  let cursor: string | null = null;
  for (let index = 0; index < 12; index++) {
    const page: Page<IssueActivityItem> = await response(await request(
      viewer, '/issues/' + issue.key + '/activity?limit=100' + (cursor ? '&cursor=' + cursor : ''),
    ), 200);
    assert.equal(page.items.length, index === 11 ? 1 : 100);
    for (const item of page.items) {
      assert.equal(item.kind, 'history');
      assert.equal(ids.has(item.id), false);
      ids.add(item.id);
    }
    cursor = page.nextCursor;
    assert.equal(cursor === null, index === 11);
  }
  assert.equal(ids.size, 1101);
});

test('description history retains both documents and gives the activity a bounded excerpt around the change', async (t) => {
  const {request, member, list} = await issueFixture(t);
  const common = 'Маршруты по городу и контрольные точки. '.repeat(300);
  const tail = 'Подписи и контакты ответственных. '.repeat(180);
  const before = common + 'Терминал А' + tail;
  const after = common + 'Терминал Б' + tail;
  const issue = await response<Issue>(await request(member, list, 'POST', {
    title: 'Поменять терминал выдачи', description: before,
  }), 201);
  const url = '/issues/' + issue.key;
  await response(await request(member, url, 'PATCH', {description: after, descriptionVersion: 1}), 200);
  const {items: [entry]} = await response<Page<IssueHistory>>(await request(member, url + '/history'), 200);
  assert.equal(entry?.field, 'description');
  assert.deepEqual(entry.before, issue.descriptionDocument);
  assert.equal((entry.after as typeof issue.descriptionDocument).content[0]?.type, 'paragraph');
  assert.ok(entry.display?.beforeText && entry.display.beforeText.length <= 240 && entry.display.beforeText.includes('Терминал А'));
  assert.ok(entry.display?.afterText && entry.display.afterText.length <= 240 && entry.display.afterText.includes('Терминал Б'));
});
