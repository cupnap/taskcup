import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  actions,
  actionRules,
  type Action,
  type Issue,
  type IssueOptions,
  type Member,
  type Page,
  type PermissionScheme,
  type Project,
} from '@taskcup/shared';
import { createApp } from '../src/bootstrap';
import { AccessService } from '../src/core';
import { migrate } from '../src/migrate';
import { issueFixture, rejected, response } from './issues-fixture';

const defaultId = '00000000-0000-4000-8000-000000000001';
type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function systemUser(f: Fixture) {
  const user = await f.user('Администратор системы');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [user.id]);
  return user;
}
async function restart() {
  const app = await createApp();
  try {
    await app.init();
  } finally {
    await app.close();
  }
}

test('H1 catalog defaults seed every scheme once, including copies of explicit empty grants', async (t) => {
  const f = await issueFixture(t);
  const sys = await systemUser(f);
  const copy = (sourceId: string, name: string) =>
    f
      .request(sys, '/permissions/schemes', 'POST', { sourceId, name })
      .then((r) => response<PermissionScheme>(r, 201));
  const copied = await copy(defaultId, 'Схема отдела логистики');
  const action = 'zz.check' as Action;
  Object.assign(actionRules, { [action]: { scope: 'project', roles: ['admin', 'member'] } });
  actions.push(action);
  t.after(() => {
    actions.splice(actions.indexOf(action), 1);
    Reflect.deleteProperty(actionRules, action);
  });
  await restart();
  const path = '/projects/' + f.main.id + '/permissions';
  const access = f.app.get(AccessService);
  async function expectGrants(schemeId: string, enabled: boolean) {
    await response(await f.request(f.admin, path, 'PUT', { schemeId }), 200);
    for (const [user, expected] of [
      [f.admin, enabled],
      [f.member, enabled],
      [f.viewer, false],
    ] as const)
      assert.equal(
        await access.can((await access.authenticate(user.cookie))!, action, { projectId: f.main.id }),
        expected,
      );
  }
  await expectGrants(defaultId, true);
  await expectGrants(copied.id, true);
  await response(
    await f.request(sys, '/permissions/schemes/' + copied.id, 'PATCH', {
      version: copied.version,
      rules: { [action]: [] },
    }),
    200,
  );
  const emptyCopy = await copy(copied.id, 'Без назначения');
  await restart();
  await expectGrants(emptyCopy.id, false);
  await expectGrants(copied.id, false);
  await expectGrants(defaultId, true);
});

test('M1 deactivation preserves managers and reports every affected project key', async (t) => {
  const f = await issueFixture(t);
  const sys = await systemUser(f);
  const second = await f.project('WARE');
  const change = () => f.request(sys, '/users/' + f.admin.id, 'PATCH', { active: false });
  const { error } = await response<{ error: { message: string } }>(await change(), 409);
  for (const key of [f.main.key, second.key]) assert.ok(error.message.includes(key), error.message);
  // A pre-existing unmanaged project must not prevent edits to other permissions.
  const legacy = await f.project('OLD');
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1', [legacy.id]);
  await response(
    await f.request(sys, '/permissions/schemes/' + defaultId, 'PATCH', {
      version: 1,
      rules: { 'issue.comment': ['role:admin'] },
    }),
    200,
  );
  for (const id of [f.main.id, second.id])
    await response(
      await f.request(f.admin, '/projects/' + id + '/members', 'POST', {
        userId: f.member.id,
        role: 'admin',
      }),
      201,
    );
  await response(await change(), 200);
  for (const id of [f.main.id, second.id])
    await response(await f.request(f.member, '/projects/' + id + '/permissions'), 200);
});

test('M2 subtasks inherit on creation, parent level change and reparenting, with per-issue history', async (t) => {
  const f = await issueFixture(t);
  const create = (title: string, extra: object = {}) =>
    f.request(f.admin, f.list, 'POST', { title, ...extra }).then((r) => response<Issue>(r, 201));
  const types = (await response<IssueOptions>(await f.request(f.admin, f.options), 200)).types;
  const typeId = types.find((type) => type.subtask)!.id;
  const parent = await create('Согласование цены');
  const child = await create('Проверить скидку', { typeId, parentId: parent.id });
  const { id: levelId } = await response<{ id: string }>(
    await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
      name: 'Закупки',
      principals: ['role:admin'],
    }),
    201,
  );
  const path = (item: Issue) => '/issues/' + item.key;
  const set = (item: Issue, value: string | null) =>
    f.request(f.admin, path(item) + '/security', 'PUT', { levelId: value });
  await rejected(await set(child, levelId), 409, 'SUBTASK_INHERITS_SECURITY');
  await response(await set(parent, levelId), 204);
  const later = await create('Проверить условия оплаты', { typeId, parentId: parent.id });
  for (const item of [parent, child, later]) {
    assert.equal(
      (await response<{ levelId: string }>(await f.request(f.admin, path(item) + '/security'), 200)).levelId,
      levelId,
    );
    await rejected(await f.request(f.member, path(item)), 404, 'NOT_FOUND');
  }
  await rejected(
    await f.request(f.member, path(parent), 'PATCH', { typeId: types.find((type) => type.epic)!.id }),
    404,
    'NOT_FOUND',
  );
  await rejected(await f.request(f.member, path(parent), 'DELETE'), 404, 'NOT_FOUND');
  await response(await set(parent, null), 204);
  for (const item of [parent, child, later]) {
    const history = await response<{ items: { field: string; before: unknown; after: unknown }[] }>(
      await f.request(f.admin, path(item) + '/history'),
      200,
    );
    const levelChanges = history.items
      .filter((h) => h.field === 'securityLevelId')
      .map((h) => [h.before, h.after]);
    // A subtask created under a restricted parent records its inherited level on creation.
    assert.deepEqual(levelChanges, [
      ['Закупки', null],
      [null, 'Закупки'],
    ]);
    assert.equal((await response<Issue>(await f.request(f.member, path(item)), 200)).id, item.id);
  }
  const other = await create('Подготовка договора');
  await response(await set(other, levelId), 204);
  await response(await f.request(f.admin, path(child), 'PATCH', { parentId: other.id }), 200);
  await rejected(await f.request(f.member, path(child)), 404, 'NOT_FOUND');

  // An installed database may still have a subtask with its former independent level.
  await f.db.pool.query('UPDATE issues SET security_level_id=NULL WHERE id=$1', [child.id]);
  await f.db.pool.query("DELETE FROM taskcup_migrations WHERE name='0310_permissions_subtask_levels.sql'");
  await migrate(f.db.pool, undefined, {maintenance: true});
  await rejected(await f.request(f.member, path(child)), 404, 'NOT_FOUND');
  assert.equal(
    (await response<{ levelId: string }>(await f.request(f.admin, path(child) + '/security'), 200)).levelId,
    levelId,
  );
});

test('M3 assignment requires the recipient project grant on create and edit', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=array_append(principals,'assignee') WHERE action='issue.view'",
  );
  const item = await response<Issue>(
    await f.request(f.member, f.list, 'POST', { title: 'Проверка комплектации' }),
    201,
  );
  const path = '/issues/' + item.key;
  for (const user of [f.outsider, f.viewer]) {
    await rejected(await f.request(f.member, path, 'PATCH', { assigneeId: user.id }), 404, 'NOT_FOUND');
    await rejected(
      await f.request(f.member, f.list, 'POST', { title: 'Сверка накладной', assigneeId: user.id }),
      404,
      'NOT_FOUND',
    );
  }
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  assert.equal((await response<Issue>(await f.request(f.member, path), 200)).assigneeId, null);
  assert.equal(
    (await response<Issue>(await f.request(f.member, path, 'PATCH', { assigneeId: f.admin.id }), 200))
      .assigneeId,
    f.admin.id,
  );
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:viewer'] WHERE action='issue.assignable'",
  );
  assert.equal(
    (
      await response<Issue>(
        await f.request(f.member, f.list, 'POST', { title: 'Разбор возврата', assigneeId: f.viewer.id }),
        201,
      )
    ).assigneeId,
    f.viewer.id,
  );
});

for (const route of ['members', 'lead', 'group'] as const)
  test('L1 sysadmin can delegate protected access through ' + route, async (t) => {
    const f = await issueFixture(t);
    const sys = await systemUser(f);
    const project = '/projects/' + f.main.id;
    await rejected(await f.request(sys, project + '/permissions'), 404, 'NOT_FOUND');
    if (route === 'group') {
      const { id } = await response<{ id: string }>(
        await f.request(sys, '/permissions/directory/groups', 'POST', { name: 'Старшие смены' }),
        201,
      );
      await response(
        await f.request(f.admin, project + '/permissions/assignments', 'POST', {
          kind: 'group',
          roleId: 'admin',
          subjectId: id,
        }),
        201,
      );
      const members = '/permissions/directory/groups/' + id + '/members';
      const add = (actor: typeof sys, userId: string) => f.request(actor, members + '/' + userId, 'PUT');
      await rejected(await add(f.member, f.viewer.id), 403, 'FORBIDDEN');
      await rejected(await add(sys, 'мусор'), 400, 'INVALID_INPUT');
      await rejected(await add(sys, randomUUID()), 404, 'NOT_FOUND');
      await response(await add(sys, f.viewer.id), 204);
      const page = await response<Page<{ id: string; name: string }>>(await f.request(sys, members), 200);
      assert.deepEqual(page.items, [{ id: f.viewer.id, name: 'Единый Переплётчик' }]);
    } else {
      await f.db.pool.query(
        "UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action IN ('project.members.manage','project.update')",
      );
      const path = route === 'members' ? project + '/members' : project;
      const method = route === 'members' ? 'POST' : 'PATCH';
      const grant = (actor: typeof sys, userId: string) => f.request(actor, path, method,
        route === 'members' ? { userId, role: 'admin' } : { leadId: userId });
      await rejected(await grant(f.member, f.viewer.id), 403, 'FORBIDDEN');
      await rejected(await grant(sys, 'мусор'), 400, 'INVALID_INPUT');
      if (route === 'members') {
        const member = await response<Member>(await grant(sys, f.viewer.id), 201);
        assert.equal(member.userId, f.viewer.id);
        assert.equal(member.role, 'admin');
      } else {
        const updated = await response<Project>(await grant(sys, f.viewer.id), 200);
        assert.equal(updated.id, f.main.id);
        assert.equal(updated.leadId, f.viewer.id);
      }
      await rejected(await grant(sys, randomUUID()), 404, 'NOT_FOUND');
    }
    await response(await f.request(f.viewer, project + '/permissions'), 200);
  });

test('L2 a security editor can select only a level they belong to', async (t) => {
  const f = await issueFixture(t);
  const item = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', { title: 'Сверить стоимость сырья' }),
    201,
  );
  const path = '/issues/' + item.key + '/security';
  const level = await response<{ id: string }>(
    await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
      name: 'Архивариус',
      principals: ['user:' + f.viewer.id],
    }),
    201,
  );
  await rejected(
    await f.request(f.admin, path, 'PUT', { levelId: level.id }),
    409,
    'SECURITY_LEVEL_EXCLUDES_ACTOR',
  );
  assert.deepEqual(await response(await f.request(f.admin, path), 200), {
    levelId: null,
    level: null,
    levels: [],
  });
});

test('L4 explanations disclose system grants only to a system administrator', async (t) => {
  const f = await issueFixture(t);
  const sys = await systemUser(f);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [f.main.id, sys.id]);
  for (const action of ['admin.users.manage', 'project.update']) {
    const explain = (caller: typeof f.admin, target: typeof f.admin) =>
      f
        .request(
          caller,
          '/projects/' + f.main.id + '/permissions/explain?userId=' + target.id + '&action=' + action,
        )
        .then((r) => response<{ allowed: boolean | null; reason: string }>(r, 200));
    const answer = await explain(f.admin, f.outsider);
    assert.deepEqual(answer, await explain(f.admin, f.viewer));
    assert.equal(answer.reason, 'sysadmin');
    assert.equal(answer.allowed, null);
    assert.equal((await explain(sys, f.outsider)).allowed, true);
    assert.equal((await explain(sys, f.viewer)).allowed, false);
  }
});
