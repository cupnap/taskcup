import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { Issue, Page, VersionTransfer } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';
import {waitForVersionTransfer} from './fixtures/version-transfer';

type Version = {
  id: string; name: string; position: number; status: string; archived: boolean;
  progress: {todo: number; inProgress: number; done: number};
};

async function fixture(t: TestContext) {
  const ctx = await issueFixture(t);
  const path = '/projects/' + ctx.main.id + '/versions';
  const version = async (name: string) => response<Version>(
    await ctx.request(ctx.admin, path, 'POST', {name, startDate: '2026-11-20', releaseDate: '2026-12-06'}), 201,
  );
  const issue = async (title: string, extensions: Record<string, unknown>) => response<Issue>(
    await ctx.request(ctx.member, ctx.list, 'POST', {title, extensions}), 201,
  );
  return {...ctx, path, version, issue};
}

test('versions preserve dates and scope, enforce management permission, and paginate in manual order', async (t) => {
  const {request, path, admin, viewer, outsider, version} = await fixture(t);
  const older = await version('Маршрутизация 24.10');
  const newer = await version('Аварийное обновление шлюза');
  assert.equal(older.status, 'unreleased');
  assert.equal(older.archived, false);
  await rejected(await request(viewer, path, 'POST', {name: 'Недоступная правка'}), 403, 'FORBIDDEN');
  await rejected(await request(outsider, path + '/' + older.id), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path + '/' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await request(viewer, path + '/мусор'), 400, 'INVALID_INPUT');
  await rejected(await request(admin, path, 'POST', {name: 'Некорректная дата', releaseDate: '0000-02-01'}), 400, 'INVALID_INPUT');
  await rejected(await request(admin, path, 'POST', {name: older.name.toUpperCase()}), 409, 'VERSION_NAME_EXISTS');
  const first = await response<Page<Version>>(await request(viewer, path + '?limit=1'), 200);
  assert.equal(first.items[0]?.id, newer.id);
  assert.ok(first.nextCursor);
  const second = await response<Page<Version>>(await request(viewer, path + '?limit=1&cursor=' + first.nextCursor), 200);
  assert.equal(second.items[0]?.id, older.id);
  await response(await request(admin, path + '/' + older.id + '/position', 'PUT', {beforeId: newer.id}), 200);
  const all = await response<Page<Version>>(await request(viewer, path), 200);
  assert.deepEqual(all.items.map(({id}) => id), [older.id, newer.id]);
});

test('fix and affected versions round trip independently and release relocates unfinished fixes once', async (t) => {
  const f = await fixture(t);
  const {request, admin, member, viewer, path, version, issue, db, main, list} = f;
  const first = await version('Интеграция с терминалами');
  const next = await version('Исправления приёмки');
  const missing = randomUUID();
  const task = await issue('Ошибка сверки накладной', {fixVersions: [first.id, next.id], affectedVersions: [first.id]});
  assert.deepEqual(new Set(task.extensions?.fixVersions as string[]), new Set([first.id, next.id]));
  assert.deepEqual(task.extensions?.affectedVersions, [first.id]);
  const {rows: [done]} = await db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done' ORDER BY position LIMIT 1", [main.id],
  );
  const finished = await response<Issue>(
    await request(member, list, 'POST', {title: 'Обновить паспорт оборудования', statusId: done!.id, extensions: {fixVersions: [first.id]}}), 201,
  );
  await rejected(await request(member, '/issues/' + task.key, 'PATCH', {extensions: {fixVersions: [missing]}}), 404, 'NOT_FOUND');
  await rejected(await request(viewer, '/issues/' + task.key, 'PATCH', {extensions: {fixVersions: []}}), 403, 'FORBIDDEN');
  const release = () => request(admin, path + '/' + first.id + '/release', 'POST', {moveToId: next.id});
  const attempts = await Promise.all([release(), release()]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [202, 409]);
  const job = await response<VersionTransfer>(attempts.find(result => result.status === 202)!, 202);
  await waitForVersionTransfer(f, path, job.transferId);
  const current = await response<Issue>(await request(member, '/issues/' + task.key), 200);
  assert.deepEqual(current.extensions?.fixVersions, [next.id]);
  assert.deepEqual(current.extensions?.affectedVersions, [first.id]);
  assert.deepEqual((await response<Issue>(await request(member, '/issues/' + finished.key), 200)).extensions?.fixVersions, [first.id]);
  const events = await db.pool.query("SELECT 1 FROM outbox_events WHERE type='releases.changed' AND payload->>'operation'='release'");
  assert.equal(events.rowCount, 1);
});

test('archive restores release status, merge deduplicates both fields, and deletion clears references', async (t) => {
  const f = await fixture(t);
  const {request, admin, member, path, version, issue} = f;
  const source = await version('Выгрузка на старый терминал');
  const target = await version('Выгрузка на новый терминал');
  const task = await issue('Поддержать старые накладные', {fixVersions: [source.id, target.id], affectedVersions: [source.id]});
  const action = (name: string, body: object = {}) => request(admin, path + '/' + source.id + '/' + name, 'POST', body);
  await response(await action('release'), 200);
  assert.equal((await response<Version>(await action('archive'), 200)).status, 'archived');
  assert.equal((await response<Version>(await action('unarchive'), 200)).status, 'released');
  assert.equal((await response<Version>(await action('unrelease'), 200)).status, 'unreleased');
  const merged = await response<VersionTransfer>(await action('merge', {targetId: target.id}), 202);
  await waitForVersionTransfer(f, path, merged.transferId);
  await rejected(await request(member, path + '/' + source.id), 404, 'NOT_FOUND');
  const load = async () => response<Issue>(await request(member, '/issues/' + task.key), 200);
  assert.deepEqual((await load()).extensions?.fixVersions, [target.id]);
  assert.deepEqual((await load()).extensions?.affectedVersions, [target.id]);
  const removed = await response<VersionTransfer>(await request(admin, path + '/' + target.id, 'DELETE'), 202);
  await waitForVersionTransfer(f, path, removed.transferId);
  assert.deepEqual((await load()).extensions?.fixVersions ?? [], []);
  assert.deepEqual((await load()).extensions?.affectedVersions ?? [], []);
});

test('archiving races with issue edits without admitting new archived references or dropping existing ones', async t => {
  const {request, admin, member, outsider, path, version, issue, project} = await fixture(t);
  const live = await version('Рабочая сборка терминала');
  const old = await version('Предыдущая партия сканеров');
  const retained = await issue('Историческая ошибка декодирования', {affectedVersions: [old.id]});
  const pending = await issue('Уточнить серийные номера', {});
  const patch = (key: string, extensions: object) => request(member, '/issues/' + key, 'PATCH', {extensions});
  const [archive, assignment] = await Promise.all([
    request(admin, path + '/' + old.id + '/archive', 'POST', {}),
    patch(pending.key, {affectedVersions: [old.id]}),
  ]);
  await response(archive, 200);
  assert.ok([200, 404].includes(assignment.status), await assignment.text());
  await rejected(await patch(pending.key, {fixVersions: [old.id]}), 404, 'NOT_FOUND');
  const kept = await response<Issue>(await patch(retained.key, {affectedVersions: [old.id, live.id]}), 200);
  assert.deepEqual(new Set(kept.extensions?.affectedVersions as string[]), new Set([live.id, old.id]));
  const other = await project('WARE', outsider);
  const foreign = await response<Version>(await request(outsider, '/projects/' + other.id + '/versions', 'POST', {
    name: 'Отдельный проект',
  }), 201);
  const unknown = await response(await request(admin, path + '/' + randomUUID() + '/merge', 'POST', {targetId: live.id}), 404);
  const hidden = await response(await request(admin, path + '/' + foreign.id + '/merge', 'POST', {targetId: live.id}), 404);
  assert.deepEqual(hidden, unknown);
  const invisible = await response(await request(outsider, path + '/' + old.id), 404);
  const nonexistent = await response(await request(outsider, path + '/' + randomUUID()), 404);
  assert.deepEqual(invisible, nonexistent);
});
