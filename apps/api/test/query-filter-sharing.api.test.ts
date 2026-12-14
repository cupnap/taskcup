import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Board, Issue, Page} from '@taskcup/shared';
import {WebhookProjection} from '../src/modules/webhooks/payload';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Filter = {
  id: string; name: string; ownerId: string; q: string; canEdit: boolean;
  canManageSharing: boolean; canTransfer: boolean; permissions?: unknown[];
};
const input = {name: 'Накладные перед ночной сменой', q: 'project = SHIP'};
const filters = '/query/filters';
const access = '?access=true';

test('filter sharing combines individual, project-role and public grants with revocable edit access', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'anyone') WHERE action IN ('project.view','issue.view')");
  const userGrant = {kind: 'user', id: f.member.id, access: 'edit'};
  const roleGrant = {kind: 'role', projectId: f.main.id, roleId: 'viewer', access: 'view'};
  const publicGrant = {kind: 'public', access: 'view'};
  const permissions = [userGrant, roleGrant, publicGrant];
  const created = await response<Filter>(await f.request(f.admin, filters + access, 'POST', {...input, permissions}), 201);
  assert.deepEqual(created.permissions, [publicGrant, roleGrant, userGrant]);
  assert.equal(created.canEdit, true);
  assert.equal(created.canManageSharing, true);
  const route = filters + '/' + created.id;
  const detail = (actor: IssueTestUser) => f.request(actor, route + access);
  const patch = (actor: IssueTestUser, body: object) => f.request(actor, route + access, 'PATCH', body);
  const viewer = await response<Filter>(await detail(f.viewer), 200);
  assert.equal(viewer.canEdit, false);
  assert.equal(viewer.permissions, undefined);
  const editor = await response<Filter>(await detail(f.member), 200);
  assert.equal(editor.canEdit, true);
  assert.equal(editor.canManageSharing, false);
  const recent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Открытая сверка накладной'}), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Приёмка перед ночной сменой', kind: 'kanban', filterId: created.id,
  }), 201);
  const discovered = async (actor: IssueTestUser) =>
    (await response<Page<Board>>(await f.request(actor, '/boards'), 200)).items.some(item => item.id === board.id);
  assert.equal(await discovered(f.viewer), true);
  const visitor = () => fetch(f.base + route);
  await response(await visitor(), 200);
  const publicResults = await response<Page<Issue>>(await fetch(f.base + '/query/search?' + new URLSearchParams({
    q: input.q, filterId: created.id,
  })), 200);
  assert.deepEqual(publicResults.items.map(({id}) => id), [recent.id]);
  await rejected(await patch(f.viewer, {q: 'ORDER BY rank'}), 403, 'FORBIDDEN');
  assert.equal((await response<Filter>(await patch(f.member, {q: 'project = SHIP ORDER BY rank DESC'}), 200)).canEdit, true);
  await rejected(await patch(f.member, {permissions: [{kind: 'all', access: 'edit'}]}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, route, 'DELETE'), 403, 'FORBIDDEN');

  await response(await patch(f.admin, {permissions: [roleGrant]}), 200);
  const hidden = await response(await detail(f.member), 404);
  const absent = await response(await f.request(f.member, filters + '/' + randomUUID() + access), 404);
  assert.deepEqual(hidden, absent);
  await response(await visitor(), 404);
  await response(await detail(f.viewer), 200);
  await f.db.pool.query("DELETE FROM project_members WHERE project_id=$1 AND user_id=$2", [f.main.id, f.viewer.id]);
  await response(await detail(f.viewer), 404);
  assert.equal(await discovered(f.viewer), false);
  for (const bad of [[{kind: 'public', access: 'edit'}], [roleGrant, {...roleGrant, access: 'edit'}], [{kind: 'user', id: 'мусор', access: 'view'}]]) {
    await rejected(await patch(f.admin, {permissions: bad}), 400, 'INVALID_INPUT');
  }
  await rejected(await patch(f.admin, {permissions: [{kind: 'role', projectId: f.main.id, roleId: randomUUID(), access: 'view'}]}), 404, 'NOT_FOUND');
});

test('filter write scopes and a concurrent revocation reject stale edit access', async t => {
  const f = await issueFixture(t);
  const filter = await response<Filter>(await f.request(f.admin, filters, 'POST', {
    ...input, permissions: [{kind: 'user', id: f.member.id, access: 'edit'}],
  }), 201);
  const route = filters + '/' + filter.id;
  const issueToken = async (scope: string) => response<{id: string; secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Настройки отбора', scopes: [scope],
  }), 201);
  const read = await issueToken('read');
  const write = await issueToken('write');
  const bearer = (secret: string, method = 'GET', name?: string) => fetch(f.base + route, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: name && JSON.stringify({name}),
  });
  await response(await bearer(read.secret), 200);
  await rejected(await bearer(read.secret, 'PATCH', 'Чтение не даёт правку'), 403, 'FORBIDDEN');
  const renamed = await response<Filter>(await bearer(write.secret, 'PATCH', 'Проверка перед сверкой'), 200);
  assert.equal(renamed.name, 'Проверка перед сверкой');

  const lock = await f.db.pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    const {rows: [holder]} = await lock.query<{pid: number}>(
      'SELECT pg_backend_pid() AS pid FROM query_saved_filters WHERE id=$1 FOR UPDATE', [filter.id],
    );
    await lock.query('DELETE FROM query_filter_grants WHERE filter_id=$1', [filter.id]);
    pending = bearer(write.secret, 'PATCH', 'Опоздавшее редактирование');
    const deadline = Date.now() + 3000;
    while (!(await f.db.pool.query(`SELECT FROM pg_stat_activity
      WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [holder!.pid])).rowCount) {
      assert.ok(Date.now() < deadline, 'editor must be waiting for the filter row lock');
      await delay(10);
    }
    await lock.query('COMMIT');
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await rejected(await pending!, 404, 'NOT_FOUND');
  assert.equal((await response<Filter>(await f.request(f.admin, route), 200)).name, renamed.name);
  await response(await f.request(f.member, '/profile/tokens/' + write.id, 'DELETE'), 204);
  await rejected(await bearer(write.secret, 'PATCH', 'Отозванный токен'), 401, 'UNAUTHENTICATED');
});

test('filter ownership transfer is authorized, audited and invalidates the former owner', async t => {
  const f = await issueFixture(t);
  const filter = await response<Filter>(await f.request(f.member, filters, 'POST', input), 201);
  const route = filters + '/' + filter.id;
  const move = (actor: IssueTestUser, ownerId: string) => f.request(actor, route + '/owner', 'PUT', {ownerId});
  const missing = await response(await move(f.viewer, f.viewer.id), 403);
  const absent = await response(await f.request(f.viewer, filters + '/' + randomUUID() + '/owner', 'PUT', {ownerId: f.viewer.id}), 403);
  assert.deepEqual(missing, absent);
  await rejected(await move(f.member, f.viewer.id), 403, 'FORBIDDEN');
  await rejected(await f.request(f.viewer, '/query/admin-filters'), 403, 'FORBIDDEN');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await rejected(await move(f.admin, 'не-идентификатор'), 400, 'INVALID_INPUT');
  await rejected(await move(f.admin, randomUUID()), 404, 'NOT_FOUND');
  const listed = await response<Page<Filter>>(await f.request(f.admin, '/query/admin-filters'), 200);
  assert.deepEqual(listed.items, [{id: filter.id, name: input.name, ownerId: f.member.id, ownerName: 'Ведущий Карандашей'}]);
  await response(await move(f.admin, f.viewer.id), 204);
  const transferred = await response<Filter>(await f.request(f.viewer, route + access), 200);
  assert.equal(transferred.ownerId, f.viewer.id);
  assert.equal(transferred.canTransfer, false);
  await response(await f.request(f.member, route, 'PATCH', {name: 'Прежний владелец'}), 404);
  await response(await f.request(f.viewer, route, 'PATCH', {name: 'Новый владелец'}), 200);
  const audit = await f.db.pool.query(
    'SELECT actor_id,object_id FROM audit_entries WHERE object_id=$1 AND action=$2',
    [filter.id, 'query.filters.transfer'],
  );
  assert.deepEqual(audit.rows, [{actor_id: f.admin.id, object_id: filter.id}]);
  const event = await f.db.pool.query<{id: string; payload: object}>(
    "SELECT id,payload FROM outbox_events WHERE type='query.filters.changed' AND payload->>'operation'='owner-transferred'",
  );
  assert.deepEqual(event.rows.map(row => row.payload), [{filterId: filter.id, operation: 'owner-transferred'}]);
  const client = await f.db.pool.connect();
  try {
    const projection = f.app.get(WebhookProjection);
    const job = await projection.reference(client, event.rows[0]!.id, null);
    assert.deepEqual(await projection.visibleObjects(client, {id: f.viewer.id, sessionId: '', sysadmin: false}, job), []);
    assert.deepEqual(await projection.visibleObjects(client, {id: f.admin.id, sessionId: '', sysadmin: true}, job),
      [{kind: 'saved-filter', id: filter.id, operation: 'owner-transferred'}]);
  } finally {
    client.release();
  }
});

test('system filters run through TQL and recently viewed is actor-private and visibility-aware', async t => {
  const f = await issueFixture(t);
  const first = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Пломбы из первой смены', assigneeId: f.member.id}), 201);
  const second = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Пломбы из второй смены'}), 201);
  const {items} = await response<{items: {id: string; q: string}[]}>(await f.request(f.member, '/query/system-filters'), 200);
  assert.deepEqual(items.map(({id}) => id), [
    'my-open', 'reported-by-me', 'all', 'open', 'done', 'viewed-recently', 'created-recently', 'resolved-recently', 'updated-recently',
  ]);
  const run = async (who: IssueTestUser, id: string) =>
    (await response<Page<Issue>>(await f.request(who, '/query/search?' + new URLSearchParams({
      q: items.find(item => item.id === id)!.q,
    })), 200)).items.map(({key}) => key);
  assert.deepEqual(await run(f.member, 'my-open'), [first.key]);
  assert.deepEqual(await run(f.member, 'reported-by-me'), [first.key]);
  await f.db.pool.query(`UPDATE issues i SET status_id=s.id FROM issue_statuses s
    WHERE i.id=$1 AND s.project_id=i.project_id AND s.category='done'`, [first.id]);
  assert.deepEqual(await run(f.member, 'my-open'), [first.key]);
  await f.db.pool.query(`UPDATE issues SET resolution_id=(SELECT id FROM issue_resolutions WHERE legacy_key='done')
    WHERE id=$1`, [first.id]);
  assert.deepEqual(await run(f.member, 'my-open'), []);
  assert.deepEqual(await run(f.member, 'open'), [second.key]);
  assert.deepEqual(await run(f.member, 'done'), [first.key]);
  assert.deepEqual(await run(f.member, 'viewed-recently'), []);
  await response(await f.request(f.member, '/issues/' + first.key), 200);
  await response(await f.request(f.member, '/issues/' + second.key), 200);
  // Issue views are buffered and written shortly after the card is read.
  let viewed: string[] = [];
  for (let attempt = 0; attempt < 40 && viewed.length < 2; attempt++) {
    viewed = await run(f.member, 'viewed-recently');
    if (viewed.length < 2) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.deepEqual(viewed, [second.key, first.key]);
  assert.deepEqual(await run(f.viewer, 'viewed-recently'), []);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Служебная переписка', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + second.key + '/security', 'PUT', {levelId: level.id}), 204);
  await response(await f.request(f.member, '/issues/' + second.key), 404);
  assert.deepEqual(await run(f.member, 'viewed-recently'), [first.key]);
  await rejected(await f.request(f.member, '/query/system-filters?bad=1'), 400, 'INVALID_INPUT');
});
