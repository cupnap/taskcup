import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { io } from 'socket.io-client';
import type {
  DeliveredEvent,
  Page,
  Project,
  SubscriptionReply,
} from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

type Entry = { id: string; name: string };
type Grant = Entry & {
  roleId: string;
  roleName: string;
  kind: 'user' | 'group';
  subjectId: string;
};
const directory = '/permissions/directory';

async function setup(t: TestContext) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.admin.id,
  ]);
  const base = '/projects/' + f.main.id;
  return {
    ...f,
    baseProject: base,
    grants: base + '/permissions/assignments',
    options: base + '/permissions/directory',
  };
}

test('directory creation, project pickers and group membership require the intended administrator', async (t) => {
  const f = await setup(t);
  for (const [kind, name] of [
    ['roles', 'Ответственный за приёмку'],
    ['groups', 'Дежурные инженеры'],
  ]) {
    const path = directory + '/' + kind;
    await rejected(
      await f.request(f.member, path, 'POST', { name }),
      403,
      'FORBIDDEN',
    );
    const item = await response<Entry>(
      await f.request(f.admin, path, 'POST', { name }),
      201,
    );
    assert.equal(item.name, name);
    assert.ok(item.id);
    for (const picker of [path, f.options + '/' + kind]) {
      const page = await response<Page<Entry>>(
        await f.request(f.admin, picker + '?q=' + encodeURIComponent(name!)),
        200,
      );
      assert.deepEqual(page, { items: [item], nextCursor: null });
    }
    await rejected(
      await f.request(f.admin, path, 'POST', { name }),
      409,
      'CONFLICT',
    );
    for (const value of ['', 'я'.repeat(121), 'раздел\0итель'])
      await rejected(
        await f.request(f.admin, path, 'POST', { name: value }),
        400,
        'INVALID_INPUT',
      );
    await rejected(
      await f.request(f.admin, path + '?limit=нечисло'),
      400,
      'INVALID_INPUT',
    );
    await rejected(
      await f.request(f.member, f.options + '/' + kind),
      403,
      'FORBIDDEN',
    );
  }
  const roles = await response<Page<Entry>>(
    await f.request(f.admin, directory + '/roles'),
    200,
  );
  assert.ok(
    ['admin', 'member', 'viewer'].every((role) =>
      roles.items.some((r) => r.id === role),
    ),
  );
  const group = (
    await response<Page<Entry>>(
      await f.request(f.admin, directory + '/groups'),
      200,
    )
  ).items[0]!;
  const members = directory + '/groups/' + group.id + '/members';
  await rejected(
    await f.request(f.viewer, members + '/' + f.member.id, 'PUT'),
    403,
    'FORBIDDEN',
  );
  await response(
    await f.request(f.admin, members + '/' + f.member.id, 'PUT'),
    204,
  );
  await response(
    await f.request(f.admin, members + '/' + f.member.id, 'PUT'),
    204,
  );
  const found = await response<Page<Entry>>(
    await f.request(f.admin, members + '?q=' + encodeURIComponent('карандашей')),
    200,
  );
  assert.deepEqual(found.items, [{ id: f.member.id, name: 'Ведущий Карандашей' }]);
  for (const path of [
    directory + '/groups/' + randomUUID() + '/members',
    members + '/' + randomUUID(),
  ]) {
    const method = path.endsWith('members') ? 'GET' : 'PUT';
    await rejected(await f.request(f.admin, path, method), 404, 'NOT_FOUND');
  }
  await rejected(
    await f.request(f.admin, members + '/мусор', 'PUT'),
    400,
    'INVALID_INPUT',
  );
  await response(
    await f.request(f.admin, members + '/' + f.member.id, 'DELETE'),
    204,
  );
  await rejected(
    await f.request(f.admin, members + '/' + f.member.id, 'DELETE'),
    404,
    'NOT_FOUND',
  );
});

test('custom roles for a group or user take effect on the next request, including removal from a group', async (t) => {
  const f = await setup(t);
  const group = await response<Entry>(
    await f.request(f.admin, directory + '/groups', 'POST', {
      name: 'Отдел контроля',
    }),
    201,
  );
  const role = await response<Entry>(
    await f.request(f.admin, directory + '/roles', 'POST', { name: 'Ревизор' }),
    201,
  );
  await f.db.pool.query(
    `UPDATE permission_rules SET principals=array_append(principals,$1)
    WHERE action IN ('project.view','issue.view')`,
    ['role:' + role.id],
  );
  const groupMember =
    directory + '/groups/' + group.id + '/members/' + f.outsider.id;
  await response(await f.request(f.admin, groupMember, 'PUT'), 204);
  await rejected(await f.request(f.outsider, f.baseProject), 404, 'NOT_FOUND');
  for (const [kind, subjectId] of [
    ['group', group.id],
    ['user', f.outsider.id],
  ]) {
    const body = { roleId: role.id, kind, subjectId };
    await rejected(
      await f.request(f.viewer, f.grants, 'POST', body),
      403,
      'FORBIDDEN',
    );
    const assignment = await response<Grant>(
      await f.request(f.admin, f.grants, 'POST', body),
      201,
    );
    assert.deepEqual(assignment, {
      ...body,
      id: assignment.id,
      roleName: role.name,
      name: kind === 'group' ? group.name : 'Оператор Гобеленов',
    });
    assert.deepEqual(
      (await response<Page<Grant>>(await f.request(f.admin, f.grants), 200))
        .items,
      [assignment],
    );
    const project = await response<Project>(
      await f.request(f.outsider, f.baseProject),
      200,
    );
    assert.equal(project.key, 'SHIP');
    assert.ok(project.actions.includes('issue.view'));
    assert.ok(
      !(
        await response<Project>(await f.request(f.outsider, f.baseProject), 200)
      ).actions.includes('issue.delete'),
    );
    if (kind === 'group') {
      await response(await f.request(f.admin, groupMember, 'DELETE'), 204);
      await rejected(
        await f.request(f.outsider, f.baseProject),
        404,
        'NOT_FOUND',
      );
    }
    await response(
      await f.request(f.admin, f.grants + '/' + assignment.id, 'DELETE'),
      204,
    );
    await rejected(
      await f.request(f.outsider, f.baseProject),
      404,
      'NOT_FOUND',
    );
  }
  for (const body of [
    { roleId: randomUUID(), kind: 'user', subjectId: f.admin.id },
    { roleId: 'admin', kind: 'group', subjectId: randomUUID() },
  ])
    await rejected(
      await f.request(f.admin, f.grants, 'POST', body),
      404,
      'NOT_FOUND',
    );
  await rejected(
    await f.request(f.admin, f.grants, 'POST', {
      roleId: '',
      kind: 'person',
      subjectId: 42,
    }),
    400,
    'INVALID_INPUT',
  );
  await rejected(
    await f.request(f.admin, f.grants + '/' + randomUUID(), 'DELETE'),
    404,
    'NOT_FOUND',
  );
});

test('legacy roster, custom role and group removals protect the last permissions administrator', async (t) => {
  const f = await setup(t);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:member'] WHERE action='permissions.manage'",
  );
  await rejected(
    await f.request(
      f.admin,
      f.baseProject + '/members/' + f.member.id,
      'DELETE',
    ),
    409,
    'CONFLICT',
  );
  await rejected(
    await f.request(f.admin, f.baseProject + '/members', 'POST', {
      userId: f.member.id,
      role: 'viewer',
    }),
    409,
    'CONFLICT',
  );
  const group = await response<Entry>(
    await f.request(f.admin, directory + '/groups', 'POST', {
      name: 'Хранители прав',
    }),
    201,
  );
  const link = directory + '/groups/' + group.id + '/members/' + f.member.id;
  await response(await f.request(f.admin, link, 'PUT'), 204);
  const grant = await response<Grant>(
    await f.request(f.member, f.grants, 'POST', {
      roleId: 'viewer',
      kind: 'group',
      subjectId: group.id,
    }),
    201,
  );
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY[$1] WHERE action='permissions.manage'",
    ['group:' + group.id],
  );
  await rejected(await f.request(f.admin, link, 'DELETE'), 409, 'CONFLICT');
  await f.db.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND role='viewer'",
    [f.main.id],
  );
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:viewer'] WHERE action='permissions.manage'",
  );
  await rejected(
    await f.request(f.member, f.grants + '/' + grant.id, 'DELETE'),
    409,
    'CONFLICT',
  );
  await response(await f.request(f.member, f.grants), 200);
});

test('revoking a role evicts its open project subscription until an explicit resubscribe', async (t) => {
  const f = await setup(t);
  const body = { roleId: 'viewer', kind: 'user', subjectId: f.outsider.id };
  async function connect(cookie: string) {
    const socket = io(new URL(f.base).origin, {
      transports: ['websocket'],
      autoConnect: false,
      reconnection: false,
      extraHeaders: { cookie, origin: 'http://taskcup.test' },
    });
    t.after(() => {
      socket.disconnect();
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('connect_error', reject);
      socket.connect();
    });
    return socket;
  }
  const admin = await connect(f.admin.cookie);
  const subscribe = (s: typeof admin): Promise<SubscriptionReply> =>
    s.timeout(3000).emitWithAck('project.subscribe', { projectId: f.main.id });
  assert.deepEqual(await subscribe(admin), { ok: true });
  function witness(type: DeliveredEvent['type']) {
    return new Promise<DeliveredEvent>((resolve, reject) => {
      const timer = setTimeout(() => {
        admin.off('project.event', receive);
        reject(Error('Timed out waiting for ' + type));
      }, 4000);
      function receive(event: DeliveredEvent) {
        if (event.type !== type) return;
        clearTimeout(timer);
        admin.off('project.event', receive);
        resolve(event);
      }
      admin.on('project.event', receive);
    });
  }
  const initialGrant = witness('permissions.changed');
  const assignment = await response<Grant>(
    await f.request(f.admin, f.grants, 'POST', body),
    201,
  );
  await initialGrant;
  const subject = await connect(f.outsider.cookie);
  assert.deepEqual(await subscribe(subject), { ok: true });
  const seen: string[] = [];
  subject.on('project.event', (event: DeliveredEvent) => seen.push(event.id));
  const invalidated = new Promise<DeliveredEvent>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('Revoked project must invalidate its open views')),
      1800,
    );
    subject.once('project.event', (event: DeliveredEvent) => {
      clearTimeout(timer);
      resolve(event);
    });
  });
  const removed = witness('permissions.changed');
  await response(
    await f.request(f.admin, f.grants + '/' + assignment.id, 'DELETE'),
    204,
  );
  const revokeEvent = await removed;
  const signal = await invalidated;
  assert.equal(signal.id, revokeEvent.id);
  assert.equal(signal.type, 'permissions.changed');
  assert.deepEqual(signal.payload, { projectId: f.main.id });
  assert.ok('error' in (await subscribe(subject)));
  const added = witness('permissions.changed');
  await response(await f.request(f.admin, f.grants, 'POST', body), 201);
  await added;
  const published = witness('issue.created');
  await response(
    await f.request(f.admin, f.list, 'POST', {
      title: 'Сверить складской журнал',
    }),
    201,
  );
  const event = await published;
  assert.deepEqual(await subscribe(subject), { ok: true });
  assert.ok(
    !seen.includes(event.id),
    'regrant must not resurrect an evicted room subscription',
  );
});

test('changing the project lead cannot replace the only role with a management grant', async (t) => {
  const f = await setup(t);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['role:member'] WHERE action='permissions.manage'",
  );
  await rejected(
    await f.request(f.admin, f.baseProject, 'PATCH', { leadId: f.member.id }),
    409,
    'CONFLICT',
  );
  const project = await response<Project>(
    await f.request(f.member, f.baseProject),
    200,
  );
  assert.equal(project.role, 'member');
  assert.equal(project.leadId, f.admin.id);
  await response(await f.request(f.member, f.grants), 200);
});

test('the explanation picker includes inactive accounts without offering them for new assignments', async (t) => {
  const f = await setup(t);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [
    f.outsider.id,
  ]);
  const picker = f.baseProject + '/permissions/directory/';
  const query = '?q=' + encodeURIComponent('Гобеленов');
  assert.deepEqual(
    (
      await response<Page<Entry>>(
        await f.request(f.admin, picker + 'accounts' + query),
        200,
      )
    ).items,
    [{ id: f.outsider.id, name: 'Оператор Гобеленов' }],
  );
  assert.deepEqual(
    (
      await response<Page<Entry>>(
        await f.request(f.admin, picker + 'users' + query),
        200,
      )
    ).items,
    [],
  );
  const path =
    f.baseProject +
    '/permissions/explain?userId=' +
    f.outsider.id +
    '&action=issue.view';
  assert.deepEqual(await response(await f.request(f.admin, path), 200), {
    allowed: false,
    matched: [],
    principals: [],
    reason: 'inactive',
  });
});

test('demoting a system administrator invalidates open projects that grant rights to that role', async (t) => {
  const f = await setup(t);
  await f.db.pool.query(
    "UPDATE users SET password_hash='test-fixture' WHERE id=$1",
    [f.admin.id],
  );
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [
    f.viewer.id,
  ]);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['sysadmin'] WHERE action='project.view'",
  );
  const socket = io(new URL(f.base).origin, {
    autoConnect: false,
    transports: ['websocket'],
    reconnection: false,
    extraHeaders: { cookie: f.viewer.cookie, origin: 'http://taskcup.test' },
  });
  t.after(() => {
    socket.disconnect();
  });
  await new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
  assert.deepEqual(
    await socket
      .timeout(3000)
      .emitWithAck('project.subscribe', { projectId: f.main.id }),
    { ok: true },
  );
  const invalidated = new Promise<DeliveredEvent>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(Error('Missing invalidation for changed system role')),
      2000,
    );
    socket.once('project.event', (event: DeliveredEvent) => {
      clearTimeout(timer);
      resolve(event);
    });
  });
  await response(
    await f.request(f.admin, '/users/' + f.viewer.id, 'PATCH', {
      sysadmin: false,
    }),
    200,
  );
  assert.deepEqual((await invalidated).payload, { projectId: f.main.id });
  await rejected(await f.request(f.viewer, f.baseProject), 404, 'NOT_FOUND');
});
