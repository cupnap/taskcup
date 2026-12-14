import assert from 'node:assert/strict';
import { test } from 'node:test';
import { actionRules, actions, type Issue, type Page, type PermissionScheme } from '@taskcup/shared';
import { AccessService } from '../src/core';
import { allowViewerAssignment, issueFixture, response } from './issues-fixture';

test('a deactivated project administrator cannot exercise cached or global grants on a new request', async (t) => {
  const f = await issueFixture(t);
  const access = f.app.get(AccessService);
  const actor = (await access.authenticate(f.admin.cookie))!;
  assert.equal(
    await access.can(actor, 'issue.delete', { projectId: f.main.id }),
    true,
  );
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [
    actor.id,
  ]);
  assert.equal(await access.authenticate(f.admin.cookie), null);
  assert.equal(
    await access.can({ ...actor }, 'issue.delete', { projectId: f.main.id }),
    false,
  );
  assert.equal(await access.can({ ...actor }, 'account.self'), false);
});

test('the default scheme stores every configurable project action with the catalog defaults', async (t) => {
  const f = await issueFixture(t);
  const data = await response<{ scheme: { rules: Record<string, string[]> } }>(
    await f.request(f.admin, '/projects/' + f.main.id + '/permissions'),
    200,
  );
  const expected = Object.fromEntries(
    actions
      .filter((a) => actionRules[a].scope === 'project' && actionRules[a].configurable !== false)
      .map((a) => [
        a,
        [
          ...(actionRules[a].roles ?? []).map((role) => 'role:' + role),
          ...(actionRules[a].sysadmin ? ['sysadmin'] : []),
        ].sort(),
      ]),
  );
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(data.scheme.rules).map(([a, s]) => [a, s.sort()]),
    ),
    expected,
  );
});

test('form grants survive scheme edits and copies while the legacy issue action lookup sees only its own grants', async (t) => {
  const f = await issueFixture(t);
  const legacyFormRows = () => f.db.pool.query("SELECT action FROM permission_rules WHERE action LIKE 'forms.%'");
  assert.deepEqual((await legacyFormRows()).rows, [], 'old replicas cannot decode Forms actions');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const root = '/permissions/schemes';
  const projectPath = '/projects/' + f.main.id + '/permissions';
  const {scheme} = await response<{scheme: PermissionScheme}>(await f.request(f.admin, projectPath), 200);
  const clone = async (sourceId: string, name: string) => response<PermissionScheme>(
    await f.request(f.admin, root, 'POST', {sourceId, name}), 201,
  );
  const altered = await clone(scheme.id, 'Права ночной погрузки');
  const {rows:[group]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_groups(name) VALUES('Ночная бригада склада') RETURNING id",
  );
  const principals = ['author','sysadmin','group:' + group!.id];
  const changed = await response<PermissionScheme>(await f.request(f.admin, root + '/' + altered.id, 'PATCH', {
    version: altered.version, rules: {'forms.read': principals},
  }), 200);
  assert.deepEqual(changed.rules['forms.read'], principals);
  const copied = await clone(changed.id, 'Права дневной погрузки');
  assert.deepEqual(copied.rules['forms.read'], principals);
  await response(await f.request(f.admin, projectPath, 'PUT', {schemeId: copied.id}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Проверить накладную перед отгрузкой'}), 201);
  assert.ok(issue.actions.includes('forms.read'));
  const viewed = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.ok(!viewed.actions.includes('forms.read'));
  assert.deepEqual((await legacyFormRows()).rows, []);

  // An old replica inserts a scheme and only the rules it understands.
  const {rows:[legacyCopy]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_schemes(name) VALUES('Схема от прежней версии') RETURNING id",
  );
  await f.db.pool.query('INSERT INTO permission_rules SELECT $1,action,principals FROM permission_rules WHERE scheme_id=$2',
    [legacyCopy!.id, scheme.id]);
  // An old replica also deletes groups without knowing about Forms grants.
  await f.db.pool.query('DELETE FROM permission_groups WHERE id=$1', [group!.id]);
  const page = await response<Page<PermissionScheme>>(await f.request(f.admin, root), 200);
  assert.deepEqual(page.items.find(({id}) => id === legacyCopy!.id)?.rules['forms.read'], scheme.rules['forms.read']);
  const retained = page.items.find(({id}) => id === copied.id);
  assert.deepEqual(retained?.rules['forms.read'], ['author','sysadmin']);
  assert.equal(retained?.version, copied.version + 1);
});

test('project navigation includes the issue collection when the actor can read an assigned issue', async (t) => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const issue = await response<{ id: string }>(
    await f.request(f.admin, f.list, 'POST', {
      title: 'Сверить график передачи смен',
      assigneeId: f.viewer.id,
    }),
    201,
  );
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['assignee'] WHERE action='issue.view'",
  );
  const path = '/projects/' + f.main.id;
  assert.ok(
    (
      await response<{ actions: string[] }>(
        await f.request(f.viewer, path),
        200,
      )
    ).actions.includes('issue.view'),
  );
  const page = await response<{ items: { id: string }[] }>(
    await f.request(f.viewer, f.list),
    200,
  );
  assert.deepEqual(
    page.items.map((i) => i.id),
    [issue.id],
  );
  assert.ok(
    !(
      await response<{ actions: string[] }>(
        await f.request(f.member, path),
        200,
      )
    ).actions.includes('issue.view'),
  );
  assert.equal((await f.request(f.member, f.list)).status, 403);
});
