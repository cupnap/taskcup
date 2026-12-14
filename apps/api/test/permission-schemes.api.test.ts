import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { allowViewerAssignment, issueFixture, rejected, response } from './issues-fixture';

test('scheme copy, assignment, concurrent edits, lockout rollback and explanations use live permissions', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  const path = '/projects/' + f.main.id + '/permissions';
  type Scheme = {
    id: string;
    name: string;
    version: number;
    rules: Record<string, string[]>;
  };
  const current = await response<{ scheme: Scheme }>(
    await f.request(f.admin, path),
    200,
  );
  const schemes = '/permissions/schemes';
  const clone = await response<Scheme>(
    await f.request(f.admin, schemes, 'POST', {
      sourceId: current.scheme.id,
      name: 'Регламент — Южный склад',
    }),
    201,
  );
  assert.deepEqual(clone.rules, current.scheme.rules);
  const assigned = await response<{ scheme: Scheme }>(
    await f.request(f.admin, path, 'PUT', { schemeId: clone.id }),
    200,
  );
  assert.equal(assigned.scheme.id, clone.id);
  const edit = (rules: Scheme['rules'], version = clone.version) =>
    f.request(f.admin, schemes + '/' + clone.id, 'PATCH', { version, rules });
  const edits = await Promise.all([
    edit({ 'issue.edit': ['user:' + f.viewer.id] }),
    edit({ 'issue.delete': ['role:viewer'] }),
  ]);
  assert.deepEqual(edits.map((r) => r.status).sort(), [200, 409]);
  const saved = (await edits.find((r) => r.status === 200)!.json()) as Scheme;
  const action = saved.rules['issue.edit']!.includes('user:' + f.viewer.id)
    ? 'issue.edit'
    : 'issue.delete';
  const explain = () =>
    f.request(
      f.admin,
      path + '/explain?userId=' + f.viewer.id + '&action=' + action,
    );
  assert.deepEqual(
    (await response<{ matched: string[] }>(await explain(), 200)).matched,
    saved.rules[action],
  );
  await rejected(
    await edit({ 'permissions.manage': [] }, saved.version),
    409,
    'CONFLICT',
  );
  assert.deepEqual(
    (await response<{ scheme: Scheme }>(await f.request(f.admin, path), 200))
      .scheme,
    saved,
  );
  const changed = await response<Scheme>(
    await edit({ [action]: [] }, saved.version),
    200,
  );
  assert.equal(changed.version, saved.version + 1);
  assert.equal(
    (await response<{ allowed: boolean }>(await explain(), 200)).allowed,
    false,
  );
  await rejected(await f.request(f.viewer, schemes), 403, 'FORBIDDEN');
  await rejected(await f.request(f.viewer, path), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  for (const [method, url, body, status] of [
    ['PUT', path, { schemeId: randomUUID() }, 404],
    ['PUT', path, { schemeId: '' }, 400],
    [
      'POST',
      schemes,
      { sourceId: randomUUID(), name: 'Неизвестная схема' },
      404,
    ],
    [
      'PATCH',
      schemes + '/' + randomUUID(),
      { rules: { 'issue.edit': [] }, version: 1 },
      404,
    ],
    [
      'PATCH',
      schemes + '/мусор',
      { rules: { 'issue.edit': [] }, version: 1 },
      400,
    ],
    [
      'PATCH',
      schemes + '/' + clone.id,
      {
        rules: { 'issue.edit': ['user:' + randomUUID()] },
        version: changed.version,
      },
      404,
    ],
    [
      'PATCH',
      schemes + '/' + clone.id,
      {
        rules: { 'account.self': ['authenticated'] },
        version: changed.version,
      },
      400,
    ],
    [
      'GET',
      path + '/explain?userId=' + randomUUID() + '&action=issue.view',
      undefined,
      404,
    ],
    ['GET', path + '/explain?userId=___&action=___', undefined, 400],
    ['GET', schemes + '?limit=0', undefined, 400],
  ] as const)
    await rejected(
      await f.request(f.admin, url, method, body),
      status,
      status === 404 ? 'NOT_FOUND' : 'INVALID_INPUT',
    );
});

test('explanations hide a filtered issue and identify the grant behind collection access', async (t) => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const issue = await response<{ id: string }>(
    await f.request(f.admin, f.list, 'POST', {
      title: 'План отгрузки завода',
      assigneeId: f.viewer.id,
    }),
    201,
  );
  const path =
    '/projects/' +
    f.main.id +
    '/permissions/explain?userId=' +
    f.viewer.id +
    '&action=issue.view';
  const { registerIssueVisibility, defaultIssueVisibility } = await import(
    '../src/modules/issues'
  );
  t.after(
    registerIssueVisibility((access, actor, deleted) => {
      const source = defaultIssueVisibility(access, actor, deleted);
      return actor.id === f.admin.id
        ? {
            sql: 'SELECT i.* FROM (' + source.sql + ') i WHERE false',
            values: source.values,
          }
        : source;
    }),
  );
  await rejected(
    await f.request(f.admin, path + '&issueId=' + issue.id),
    404,
    'NOT_FOUND',
  );
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['author','assignee'] WHERE action='issue.view'",
  );
  const explanation = await response<{ allowed: boolean; matched: string[] }>(
    await f.request(f.admin, path),
    200,
  );
  assert.equal(explanation.allowed, true);
  assert.deepEqual(explanation.matched, ['assignee']);
});

test('sysadmin can edit the initial scheme in place while each project retains a manager', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  const path = '/projects/' + f.main.id + '/permissions';
  const { scheme } = await response<{
    scheme: { id: string; version: number };
  }>(await f.request(f.admin, path), 200);
  const edit = (rules: Record<string, string[]>, version: number) =>
    f.request(f.admin, '/permissions/schemes/' + scheme.id, 'PATCH', {
      rules,
      version,
    });
  await rejected(
    await edit({ 'permissions.manage': [] }, scheme.version),
    409,
    'CONFLICT',
  );
  const changed = await response<{ version: number }>(
    await edit({ 'issue.comment': ['user:' + f.viewer.id] }, scheme.version),
    200,
  );
  assert.equal(changed.version, scheme.version + 1);
  const item = await response<{ key: string }>(
    await f.request(f.admin, f.list, 'POST', {
      title: 'Проверить протокол согласования',
    }),
    201,
  );
  const comments = '/issues/' + item.key + '/comments';
  assert.equal(
    (await f.request(f.viewer, comments, 'POST', { body: 'Протокол проверен' }))
      .status,
    201,
  );
  await rejected(
    await f.request(f.member, comments, 'POST', { body: 'Проверка доступа' }),
    403,
    'FORBIDDEN',
  );
});

test('creating a project cannot introduce a project without a permissions administrator', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:viewer'] WHERE action='permissions.manage'",
  );
  await rejected(
    await f.request(f.admin, '/projects', 'POST', {
      key: 'NEW',
      name: 'Новая мастерская',
    }),
    409,
    'CONFLICT',
  );
  assert.equal(
    (await f.db.pool.query("SELECT 1 FROM projects WHERE key='NEW'")).rowCount,
    0,
  );
});

test('UUID grant recipients resolve identically in a scheme and a security level regardless of case', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  const path = '/projects/' + f.main.id + '/permissions';
  const { scheme } = await response<{
    scheme: { id: string; version: number };
  }>(await f.request(f.admin, path), 200);
  const userToken = 'user:' + f.viewer.id.toUpperCase();
  await response(
    await f.request(f.admin, '/permissions/schemes/' + scheme.id, 'PATCH', {
      version: scheme.version,
      rules: { 'issue.edit': [userToken] },
    }),
    200,
  );
  const item = await response<{ key: string }>(
    await f.request(f.admin, f.list, 'POST', { title: 'Проверить пропуск' }),
    201,
  );
  const issue = '/issues/' + item.key;
  const level = await response<{ id: string }>(
    await f.request(
      f.admin,
      '/projects/' + f.main.id + '/permission-levels',
      'POST',
      { name: 'Согласование пропуска', principals: [userToken, 'role:admin'] },
    ),
    201,
  );
  await response(
    await f.request(f.admin, issue + '/security', 'PUT', { levelId: level.id }),
    204,
  );
  const updated = await response<{ title: string }>(
    await f.request(f.viewer, issue, 'PATCH', { title: 'Пропуск подтверждён' }),
    200,
  );
  assert.equal(updated.title, 'Пропуск подтверждён');
});
