import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {AccessService, tokenHash} from '../src/core';
import {until} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

const path = '/permissions/directory';
type Entry = {id: string; name: string};
type Group = Entry & {defaultAccess: boolean; productAccess: boolean};

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  async function group(name: string) {
    return response<Entry>(await f.request(f.admin, path + '/groups', 'POST', {name}), 201);
  }
  async function role(name: string) {
    return response<Entry>(await f.request(f.admin, path + '/roles', 'POST', {name}), 201);
  }
  return {...f, group, role};
}

test('custom role and group edits retain stable IDs and deletion cleans project grants', async t => {
  const f = await fixture(t);
  const role = await f.role('Рецензент');
  const group = await f.group('Отдел внедрения');
  const groups = path + '/groups/' + group.id;
  const roles = path + '/roles/' + role.id;
  const project = '/projects/' + f.main.id;
  const assignment = await response<{id: string}>(await f.request(f.admin, project + '/permissions/assignments', 'POST', {
    roleId: role.id, kind: 'group', subjectId: group.id,
  }), 201);
  await rejected(await f.request(f.member, groups, 'PATCH', {name: 'Попытка'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, roles, 'PATCH', {name: '\0'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path + '/groups/' + randomUUID(), 'DELETE'), 404, 'NOT_FOUND');
  const renamed = await response<Entry>(await f.request(f.admin, roles, 'PATCH', {name: 'Контролёр выпуска'}), 200);
  assert.deepEqual(renamed, {id: role.id, name: 'Контролёр выпуска'});
  const edited = await response<Group>(await f.request(f.admin, groups, 'PATCH', {name: 'Инженеры продукта'}), 200);
  assert.equal(edited.id, group.id);
  assert.equal(edited.name, 'Инженеры продукта');
  const {items} = await response<{items: {id: string; roleName: string; name: string}[]}>(await f.request(f.admin, project + '/permissions/assignments'), 200);
  assert.deepEqual(items.map(({id, roleName, name}) => [id, roleName, name]), [[assignment.id, renamed.name, edited.name]]);
  await f.db.pool.query(`UPDATE permission_rules SET principals=array_append(principals,$1) WHERE action='project.view'`, ['role:' + role.id]);
  await f.db.pool.query(
    "UPDATE projects SET notification_rules=jsonb_build_object('created',jsonb_build_array($1::text,'reporter')) WHERE id=$2",
    ['role:' + role.id, f.main.id],
  );
  await response(await f.request(f.admin, roles, 'DELETE'), 204);
  assert.equal((await response<{items: unknown[]}>(await f.request(f.admin, project + '/permissions/assignments'), 200)).items.length, 0);
  assert.equal((await f.db.pool.query('SELECT FROM permission_rules WHERE $1=ANY(principals)', ['role:' + role.id])).rowCount, 0);
  assert.deepEqual((await f.db.pool.query('SELECT notification_rules FROM projects WHERE id=$1', [f.main.id])).rows,
    [{notification_rules: {created: ['reporter']}}]);
  await rejected(await f.request(f.admin, path + '/roles/admin', 'DELETE'), 409, 'CONFLICT');
  await response(await f.request(f.admin, groups + '/members/' + f.admin.id, 'PUT'), 204);
  const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Дежурный отчёт', share: {kind: 'group', id: group.id},
  }), 201);
  await response(await f.request(f.admin, path + '/groups/' + group.id.toUpperCase(), 'DELETE'), 204);
  const kept = await response<{share: {kind: string}}>(await f.request(f.admin, '/dashboards/' + dashboard.id), 200);
  assert.deepEqual(kept.share, {kind: 'private'});
});

test('group access is reversible on existing sessions and protects default groups', async t => {
  const f = await fixture(t);
  const group = await f.group('Пользователи трекера');
  const groupPath = path + '/groups/' + group.id;
  await response<Group>(await f.request(f.admin, groupPath, 'PATCH', {defaultAccess: true, productAccess: true}), 200);
  await response(await f.request(f.admin, groupPath + '/members/' + f.member.id, 'PUT'), 204);
  const token = 'trk_' + randomBytes(32).toString('base64url');
  await f.db.pool.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
    VALUES($1,$2,'Контроль доступа',ARRAY['read'],now()+interval '1 hour')`, [f.member.id, tokenHash(token)]);
  const tokenProfile = () => fetch(f.base + '/profile', {headers: {authorization: 'Bearer ' + token}});
  await response(await f.request(f.admin, path + '/product-access', 'PATCH', {required: true}), 200);
  await response(await f.request(f.member, '/profile'), 200);
  await response(await tokenProfile(), 200);
  await rejected(await f.request(f.viewer, '/profile'), 401, 'UNAUTHENTICATED');
  await response(await f.request(f.admin, '/profile'), 200);
  await rejected(await f.request(f.admin, groupPath, 'DELETE'), 409, 'CONFLICT');
  await response(await f.request(f.admin, groupPath + '/members/' + f.member.id, 'DELETE'), 204);
  await rejected(await f.request(f.member, '/profile'), 401, 'UNAUTHENTICATED');
  await rejected(await tokenProfile(), 401, 'UNAUTHENTICATED');
  await response(await f.request(f.admin, path + '/product-access', 'PATCH', {required: false}), 200);
  await response(await f.request(f.viewer, '/profile'), 200);
});

test('global sharing rights and delegated group membership apply only to allowed groups', async t => {
  const f = await fixture(t);
  const allowed = await f.group('Ответственные за выпуск');
  const elsewhere = await f.group('Администрирование платформы');
  const allowedMembers = path + '/groups/' + allowed.id + '/members/' + f.viewer.id;
  const others = path + '/groups/' + elsewhere.id + '/members/' + f.viewer.id;
  const admins = path + '/groups/' + allowed.id + '/administrators';
  const grants = path + '/global-grants/permission-directory.shared.create';
  await rejected(await f.request(f.member, grants, 'PUT', {allUsers: false, groupIds: [allowed.id]}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, grants, 'PUT', {allUsers: false, groupIds: [randomUUID()]}), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, grants, 'PUT', {allUsers: false, groupIds: [allowed.id]}), 200);
  const dashboard = {name: 'Отчёт о релизе', share: {kind: 'all'}};
  await rejected(await f.request(f.viewer, '/dashboards', 'POST', dashboard), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, admins, 'PUT', {userIds: [f.member.id]}), 200);
  await rejected(await f.request(f.member, others, 'PUT'), 404, 'NOT_FOUND');
  await response(await f.request(f.member, allowedMembers, 'PUT'), 204);
  await response(await f.request(f.viewer, '/dashboards', 'POST', dashboard), 201);
  await response(await f.request(f.member, allowedMembers, 'DELETE'), 204);
  await rejected(await f.request(f.viewer, '/dashboards', 'POST', {...dashboard, name: 'Второй отчёт'}), 403, 'FORBIDDEN');
});

test('application administrators manage an otherwise hidden project without access to its issues or system settings', async t => {
  const f = await fixture(t);
  const group = await f.group('Администраторы продукта');
  const grant = path + '/global-grants/permission-directory.product.admin';
  const issue = await response<{key: string}>(await f.request(f.admin, f.list, 'POST', {title: 'Критичный сценарий выпуска'}), 201);
  await rejected(await f.request(f.outsider, '/projects/' + f.main.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, grant, 'PUT', {allUsers: true, groupIds: []}), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, grant, 'PUT', {allUsers: false, groupIds: [group.id]}), 200);
  const members = path + '/groups/' + group.id + '/members/' + f.outsider.id;
  await response(await f.request(f.admin, members, 'PUT'), 204);
  await response(await f.request(f.outsider, '/projects/' + f.main.id + '/permissions/context'), 200);
  const profile = await response<{actions: string[]}>(await f.request(f.outsider, '/profile'), 200);
  assert.ok(profile.actions.includes('permissions.admin'));
  assert.ok(!profile.actions.includes('permission-directory.admin'));
  await response(await f.request(f.outsider, path + '/roles', 'POST', {name: 'Администратор эксплуатации'}), 201);
  await rejected(await f.request(f.outsider, '/issues/' + issue.key), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, '/admin/mail/smtp'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path + '/groups', 'POST', {name: 'Попытка'}), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, members, 'DELETE'), 204);
  await rejected(await f.request(f.outsider, '/projects/' + f.main.id + '/permissions/context'), 404, 'NOT_FOUND');
});

test('turning off site-wide browsing limits project candidates and resolves existing filter aliases', async t => {
  const f = await fixture(t);
  const group = await f.group('Северная смена');
  const grant = path + '/global-grants/permission-directory.people.browse';
  const groupPath = path + '/groups/' + group.id;
  const other = await f.project('STOCK', f.member);
  await response(await f.request(f.admin, groupPath + '/members/' + f.member.id, 'PUT'), 204);
  await response(await f.request(f.admin, groupPath + '/members/' + f.viewer.id, 'PUT'), 204);
  const candidates = '/projects/' + other.id + '/candidates';
  const list = (url: string) => f.request(f.member, url).then(res => response<{items: Entry[]}>(res, 200));
  assert.ok((await list(candidates)).items.some(person => person.id === f.outsider.id));
  await response(await f.request(f.admin, grant, 'PUT', {allUsers: false, groupIds: []}), 200);
  assert.deepEqual((await list(candidates)).items.map(person => person.id), [f.member.id]);
  await rejected(await f.request(f.member, '/projects/' + other.id + '/permissions/assignments', 'POST', {
    roleId: 'viewer', kind: 'user', subjectId: f.outsider.id,
  }), 404, 'NOT_FOUND');
  const {key} = await response<{key: string}>(await f.request(f.admin, f.list, 'POST', {title: 'Принять паллеты', assigneeId: f.member.id}), 201);
  const q = '/query/search?' + new URLSearchParams({q: 'assignee IN membersOf("Северная смена")'});
  await response(await f.request(f.admin, groupPath, 'PATCH', {name: 'Новая смена'}), 200);
  const query = await response<{items: {key: string}[]}>(await f.request(f.viewer, q), 200);
  assert.deepEqual(query.items.map(item=>item.key), [key]);
  await rejected(await f.request(f.admin, path + '/groups', 'POST', {name: 'Северная смена'}), 409, 'CONFLICT');
});

test('removing a role while it grants the last manager rolls back its rules and assignments', async t => {
  const f = await fixture(t);
  const role = await f.role('Единственный менеджер');
  const assignments = '/projects/' + f.main.id + '/permissions/assignments';
  await response(await f.request(f.admin, assignments, 'POST', {roleId: role.id, kind: 'user', subjectId: f.admin.id}), 201);
  await f.db.pool.query("UPDATE permission_rules SET principals=ARRAY[$1::text] WHERE action='permissions.manage'", ['role:' + role.id]);
  await rejected(await f.request(f.admin, path + '/roles/' + role.id, 'DELETE'), 409, 'CONFLICT');
  assert.deepEqual((await response<{items: {roleId: string}[]}>(await f.request(f.admin, assignments), 200)).items.map(a=>a.roleId), [role.id]);
});

test('a queued membership change rechecks delegation after the group administration grant is removed', async t => {
  const f = await fixture(t);
  const [target, retained] = [await f.group('Склад запчастей'), await f.group('Приёмка')];
  for (const group of [target, retained])
    await response(await f.request(f.admin, path + '/groups/' + group.id + '/administrators', 'PUT', {
      userIds: [f.member.id],
    }), 200);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await f.app.get(AccessService).lockPermissionChanges(blocker);
    const memberPath = path + '/groups/' + target.id + '/members/' + f.viewer.id;
    const waiting = f.request(f.member, memberPath, 'PUT');
    // The try-lock path remains queued in the app between attempts.
    await until(async () => (await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND xact_start IS NOT NULL AND (
        query='SELECT pg_try_advisory_xact_lock(740301) AS locked'
        OR (wait_event_type='Lock' AND query='SELECT pg_advisory_xact_lock(740301)')
      )`)).rowCount || undefined,
    'membership update waits for permission changes', 2500);
    await blocker.query('DELETE FROM directory_group_administrators WHERE group_id=$1 AND user_id=$2', [target.id, f.member.id]);
    await blocker.query('COMMIT');
    await rejected(await waiting, 404, 'NOT_FOUND');
    await response(await f.request(f.member, path + '/groups/' + retained.id + '/members/' + f.viewer.id, 'PUT'), 204);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('revoking a directory administrator token prevents a queued product policy update', async t => {
  const f = await fixture(t);
  const group = await f.group('Сотрудники Taskcup');
  await response(await f.request(f.admin, path + '/groups/' + group.id, 'PATCH', {productAccess: true}), 200);
  const token = await response<{id: string; secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Настройка доступа к Taskcup', scopes: ['system:admin'],
  }), 201);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await f.app.get(AccessService).lockPermissionChanges(blocker);
    const waiting = fetch(f.base + path + '/product-access', {
      method: 'PATCH',
      headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
      body: JSON.stringify({required: true}),
    });
    await until(async () => (await f.db.pool.query(`SELECT FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query='SELECT pg_advisory_xact_lock(740301)'`)).rowCount || undefined,
    'product policy update waits for permission changes', 2500);
    await response(await f.request(f.admin, '/profile/tokens/' + token.id, 'DELETE'), 204);
    await blocker.query('COMMIT');
    await rejected(await waiting, 401, 'UNAUTHENTICATED');
    assert.deepEqual(await response(await f.request(f.admin, path + '/product-access'), 200), {required: false});
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});
