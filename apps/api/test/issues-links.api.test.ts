import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Issue, IssueActivityItem, IssueHistory, IssueSearchResult, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

type Link = {id: string; type: string; issue: IssueSearchResult};
const path = (key: string) => '/issues/' + key + '/links';

test('links render both ways, enforce management permissions, and validate writes', async (t) => {
  const {request, admin, member, viewer, outsider, list} = await issueFixture(t);
  const source = await response<Issue>(await request(member, list, 'POST', {title: 'Пересчитать остатки склада'}), 201);
  const target = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить сменный отчёт'}), 201);
  const linkBody = {type: 'blocks', targetKey: target.key};
  await rejected(await request(viewer, path(source.key), 'POST', linkBody), 403, 'FORBIDDEN');
  const blocks = await response<Link>(await request(member, path(source.key), 'POST', linkBody), 201);
  assert.equal(blocks.type, 'blocks');
  assert.equal(blocks.issue.title, target.title);
  await rejected(await request(member, path(target.key), 'POST', {type: 'blockedBy', targetKey: source.key}), 409, 'CONFLICT');
  const relates = await response<Link>(
    await request(member, path(source.key), 'POST', {type: 'relates', targetKey: target.key}), 201,
  );
  await rejected(await request(member, path(target.key), 'POST', {type: 'relates', targetKey: source.key}), 409, 'CONFLICT');
  const duplicates = await response<Link>(
    await request(member, path(source.key), 'POST', {type: 'duplicates', targetKey: target.key}), 201,
  );
  const outgoing = await response<Page<Link>>(await request(viewer, path(source.key)), 200);
  assert.deepEqual(Object.fromEntries(outgoing.items.map((link) => [link.id, link.type])), {
    [blocks.id]: 'blocks', [relates.id]: 'relates', [duplicates.id]: 'duplicates',
  });
  const incoming = await response<Page<Link>>(await request(viewer, path(target.key)), 200);
  assert.deepEqual(Object.fromEntries(incoming.items.map((link) => [link.id, link.type])), {
    [blocks.id]: 'blockedBy', [relates.id]: 'relates', [duplicates.id]: 'duplicatedBy',
  });
  assert.ok(incoming.items.every((link) => link.issue.key === source.key && link.issue.title === source.title));

  await rejected(await request(outsider, path(source.key)), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path(source.key) + '/' + blocks.id, 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await request(member, path(source.key), 'POST', {type: 'blocks', targetKey: source.key}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path(source.key), 'POST', {type: 'supersedes', targetKey: target.key}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path(source.key), 'POST', {type: 'blocks', targetKey: '%!'}), 400, 'INVALID_INPUT');
  await rejected(await request(member, path(source.key), 'POST', {type: 'blocks', targetKey: 'SHIP-887'}), 404, 'NOT_FOUND');
  await rejected(await request(member, path(source.key) + '/dangling', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await request(member, path(source.key) + '/' + randomUUID(), 'DELETE'), 404, 'NOT_FOUND');
  await response(await request(admin, path(target.key) + '/' + blocks.id, 'DELETE'), 204);
  const remaining = await response<Page<Link>>(await request(viewer, path(source.key)), 200);
  assert.equal(remaining.items.length, 2);
  assert.ok(remaining.items.every((link) => link.id !== blocks.id));
});

test('filters cross-project links at both ends and removes links when a target is deleted', async (t) => {
  const {request, admin, member, viewer, outsider, main, list, project, db} = await issueFixture(t);
  const restricted = await project('VAULT', outsider);
  const source = await response<Issue>(await request(member, list, 'POST', {title: 'Сводка приёмки'}), 201);
  const target = await response<Issue>(await request(outsider, '/projects/' + restricted.id + '/issues', 'POST', {
    title: 'Маршрут инкассации: внутренние данные',
    description: 'Код и сведения о кассе',
  }), 201);
  const body = {type: 'blocks', targetKey: target.key};
  await rejected(await request(member, path(source.key), 'POST', body), 404, 'NOT_FOUND');
  await db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [restricted.id, admin.id]);
  const link = await response<Link>(await request(admin, path(source.key), 'POST', body), 201);
  assert.equal(link.issue.key, target.key);
  assert.deepEqual(await response<Page<Link>>(await request(viewer, path(source.key)), 200), {items: [], nextCursor: null});
  assert.deepEqual(await response<Page<Link>>(await request(outsider, path(target.key)), 200), {items: [], nextCursor: null});
  await rejected(await request(member, path(source.key) + '/' + link.id, 'DELETE'), 404, 'NOT_FOUND');

  const history = (key: string) => '/issues/' + key + '/history?limit=1';
  const forward = await response<Page<IssueHistory>>(await request(admin, history(source.key)), 200);
  const reverse = await response<Page<IssueHistory>>(await request(admin, history(target.key)), 200);
  assert.deepEqual(forward.items[0]?.after, {kind: 'blocks', key: target.key});
  assert.deepEqual(reverse.items[0]?.after, {kind: 'blockedBy', key: source.key});
  const empty = {items: [], nextCursor: null};
  assert.deepEqual(await response(await request(viewer, history(source.key)), 200), empty);
  assert.deepEqual(await response(await request(outsider, history(target.key)), 200), empty);
  const activity = '/issues/' + source.key + '/activity?limit=1';
  const comment = await response<{id: string}>(await request(member, '/issues/' + source.key + '/comments', 'POST', {
    body: 'Сверено с накладной поставщика',
  }), 201);
  const mixed = await response<Page<IssueActivityItem>>(await request(viewer, activity), 200);
  assert.equal(mixed.items[0]?.id, comment.id);
  assert.equal(mixed.nextCursor, null, 'hidden history does not count toward paging');

  const audit = await db.pool.query<{values: unknown}>(
    'SELECT new_value AS values FROM issue_history WHERE issue_id=$1', [source.id],
  );
  const serialized = JSON.stringify(audit.rows);
  for (const hidden of [target.key, target.title, target.description])
    assert.ok(!serialized.includes(hidden), 'link audit must not retain private issue content');
  assert.ok(serialized.includes(link.id));
  assert.ok(serialized.includes(target.id));
  await response(await request(admin, '/issues/' + target.key, 'DELETE'), 204);
  assert.deepEqual(await response<Page<Link>>(await request(admin, path(source.key)), 200), {items: [], nextCursor: null});
  const removed = await response<Page<IssueHistory>>(await request(admin, history(source.key)), 200);
  assert.deepEqual(removed.items[0]?.before, {kind: 'blocks', deleted: true});
  assert.deepEqual(await response(await request(viewer, history(source.key)), 200), empty);
  const event = await db.pool.query(
    "SELECT id FROM outbox_events WHERE type='issue.link.deleted' AND payload @> $1::jsonb",
    [JSON.stringify({projectId: main.id, issueId: source.id})],
  );
  assert.equal(event.rowCount, 1, 'surviving issue receives a link change event');
});

test('upgrading active link history preserves both directions after a link is removed', async (t) => {
  const {request, member, viewer, list, db} = await issueFixture(t);
  const source = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить опись поставки'}), 201);
  const target = await response<Issue>(await request(member, list, 'POST', {title: 'Закрыть рейс на южный склад'}), 201);
  const link = await response<Link>(await request(member, path(source.key), 'POST', {type: 'blockedBy', targetKey: target.key}), 201);
  await db.pool.query(
    `UPDATE issue_history SET new_value=jsonb_build_object('id',$1::text,'kind','blocks')
     WHERE field='link' AND new_value->>'id'=$1`, [link.id],
  );
  const migration = join(__dirname, '../migrations/issues/0140_issues_link_history.sql');
  await db.pool.query(readFileSync(migration, 'utf8'));
  await response(await request(member, path(source.key) + '/' + link.id, 'DELETE'), 204);
  for (const [issue, other, kind] of [[source, target, 'blockedBy'], [target, source, 'blocks']] as const) {
    const {items} = await response<Page<IssueHistory>>(await request(viewer, '/issues/' + issue.key + '/history'), 200);
    assert.deepEqual(items.map(({before, after}) => [before, after]), [
      [{kind, key: other.key}, null], [null, {kind, key: other.key}],
    ]);
  }
});
