import { z } from 'zod';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import { io, type Socket } from 'socket.io-client';
import type {
  Project,
  Member,
  Page,
  ApiErrorBody,
  DomainEvent,
} from '@taskcup/shared';
import {AccessService, registerProjectScope, Require, unprotectedRoutes} from '../src/core';
import { Controller, Get, Param, Module } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {ApplicationModule} from '../src/bootstrap';
import {setup, connected} from './project-api-fixture';

async function result<T>(res: Response, status: number): Promise<T> {
  const body: unknown = await res.json();
  assert.equal(res.status, status, JSON.stringify(body));
  return body as T;
}
function projectActions(project: Project) {
  return {...project, actions: project.actions.filter((action) => action.startsWith('project.'))};
}
async function denied(res: Response, status: number, code: string) {
  const { error } = await result<ApiErrorBody>(res, status);
  assert.equal(error.code, code);
  assert.ok(error.message);
}
test('projects hide nonmembers, allow full member reads and admin updates, reject viewer edits', async (t) => {
  const { admin, member, viewer, outsider, request, project } = await setup(t);
  const path = '/' + project.id;
  const view = await result<Project>(await request(member, path), 200);
  assert.deepEqual(projectActions(view), {
    ...project,
    role: 'member',
    actions: ['project.members.view', 'project.view', 'project.settings.view'],
  });
  assert.deepEqual(await result(await request(member, ''), 200), {
    items: [view],
    nextCursor: null,
  });
  await denied(await request(outsider, path), 404, 'NOT_FOUND');
  assert.deepEqual(await result(await request(outsider, ''), 200), {
    items: [],
    nextCursor: null,
  });
  await denied(
    await request(viewer, path, 'PATCH', { name: 'Новая версия' }),
    403,
    'FORBIDDEN',
  );
  const updated = await result<Project>(
    await request(admin, path, 'PATCH', {
      description: 'Подготовлен к выпуску',
      archived: true,
    }),
    200,
  );
  assert.deepEqual(projectActions(updated), {
    ...project,
    description: 'Подготовлен к выпуску',
    archived: true,
    role: 'admin',
    actions: [
      'project.members.view',
      'project.view',
      'project.settings.view',
      'project.restore',
    ],
    readActions: updated.readActions,
  });
  assert.ok(updated.readActions?.includes('project.members.manage'));
});
test('project creation is atomic, assigns the lead, detects duplicate keys and keyset pages', async (t) => {
  const { request, admin, member, project } = await setup(t);
  const input = { name: 'Наблюдаемость', key: 'OBS', leadId: member.id };
  await denied(
    await request(admin, '', 'POST', { ...input, leadId: randomUUID() }),
    404,
    'NOT_FOUND',
  );
  const created = await result<Project>(
    await request(admin, '', 'POST', input),
    201,
  );
  assert.deepEqual(projectActions(created), {
    ...input,
    leadName: member.name,
    id: created.id,
    description: '',
    archived: false,
    role: 'admin',
    actions: [
      'project.members.view',
      'project.members.manage',
      'project.view',
      'project.update',
      'project.settings.view',
    ],
  });
  assert.equal(
    (await result<Project>(await request(member, '/' + created.id), 200)).role,
    'admin',
  );
  await denied(await request(admin, '', 'POST', input), 409, 'CONFLICT');
  const first = await result<Page<Project>>(
    await request(admin, '?limit=1'),
    200,
  );
  const next = await result<Page<Project>>(
    await request(admin, '?limit=1&cursor=' + first.nextCursor),
    200,
  );
  assert.deepEqual(
    [...first.items, ...next.items].map((p) => p.id),
    [project.id, created.id],
  );
  assert.equal(next.nextCursor, null);
});
test('member management includes pending invitees and protects the project lead', async (t) => {
  const { request, admin, member, viewer, outsider, project } = await setup(t);
  const path = '/' + project.id;
  const candidates = await result<Page<{ id: string }>>(
    await request(admin, path + '/candidates'),
    200,
  );
  assert.ok(candidates.items.some((u) => u.id === outsider.id));
  await denied(await request(viewer, path + '/candidates'), 403, 'FORBIDDEN');
  await denied(
    await request(member, path + '/members', 'POST', {
      userId: outsider.id,
      role: 'admin',
    }),
    403,
    'FORBIDDEN',
  );
  for (const role of ['viewer', 'member']) {
    const item = await result<Member>(
      await request(admin, path + '/members', 'POST', {
        userId: outsider.id,
        role,
      }),
      201,
    );
    assert.deepEqual(item, {
      userId: outsider.id,
      email: outsider.email,
      name: outsider.name,
      role,
    });
  }
  const page = await result<Page<Member>>(
    await request(member, path + '/members'),
    200,
  );
  assert.equal(page.items.length, 4);
  assert.equal(page.nextCursor, null);
  assert.equal(
    (await request(admin, path + '/members/' + outsider.id, 'DELETE')).status,
    204,
  );
  await denied(await request(outsider, path), 404, 'NOT_FOUND');
  await denied(
    await request(admin, path + '/members/' + admin.id, 'DELETE'),
    409,
    'CONFLICT',
  );
  await denied(
    await request(admin, path + '/members', 'POST', {
      userId: admin.id,
      role: 'viewer',
    }),
    409,
    'CONFLICT',
  );
});
test('project endpoints reject malformed and missing resources with a client error', async (t) => {
  const { request, admin, project } = await setup(t);
  const path = '/' + project.id;
  for (const [route, method, body] of [
    ['?limit=0', 'GET', undefined],
    ['?cursor=???', 'GET', undefined],
    ['/invalid', 'GET', undefined],
    ['', 'POST', { key: 'КЛЮЧ', name: 'Проект' }],
    ['', 'POST', { key: 'A1', name: 'А'.repeat(121) }],
    [path, 'PATCH', {}],
    [path + '/members?limit=300', 'GET', undefined],
    [path + '/candidates?cursor=a', 'GET', undefined],
    [path + '/members', 'POST', { userId: admin.id, role: 'owner' }],
    [path + '/members/none', 'DELETE', undefined],
  ] as const)
    await denied(
      await request(admin, route, method, body),
      400,
      'INVALID_INPUT',
    );
  await denied(await request(admin, '/' + randomUUID()), 404, 'NOT_FOUND');
  await denied(
    await request(admin, path + '/members', 'POST', {
      userId: randomUUID(),
      role: 'member',
    }),
    404,
    'NOT_FOUND',
  );
  await denied(
    await request(admin, path + '/members/' + randomUUID(), 'DELETE'),
    404,
    'NOT_FOUND',
  );
});
test('project room refuses outsiders, delivers committed events and disconnects revoked sessions', async (t) => {
  const { base, member, outsider, project, request, admin } = await setup(t);
  const open = (cookie: string) =>
    io(new URL(base).origin, {
      transports: ['websocket'],
      extraHeaders: { cookie, origin: 'http://taskcup.test' },
      autoConnect: false,
      reconnection: false,
      timeout: 2000,
    });
  const outside = open(outsider.cookie),
    inside = open(member.cookie);
  try {
    await Promise.all([connected(outside), connected(inside)]);
    const join = (s: Socket, id: string) =>
      s
        .timeout(2000)
        .emitWithAck('project.subscribe', { projectId: id }) as Promise<{
        ok?: true;
        error?: { code: string };
      }>;
    assert.equal((await join(outside, project.id)).error?.code, 'NOT_FOUND');
    assert.equal((await join(inside, 'nope')).error?.code, 'INVALID_INPUT');
    assert.deepEqual(await join(inside, project.id), { ok: true });
    let leaked = false;
    outside.on('project.event', () => {
      leaked = true;
    });
    const delivery = new Promise<DomainEvent>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error('missing project event')),
        3000,
      );
      inside.once('project.event', (event: DomainEvent) => {
        clearTimeout(timer);
        resolve(event);
      });
    });
    await request(admin, '/' + project.id, 'PATCH', { name: 'Первый выпуск' });
    const event = (await delivery) as DomainEvent & { id: string };
    assert.match(event.id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(event, {
      id: event.id,
      type: 'project.updated',
      payload: { projectId: project.id, actorId: admin.id },
    });
    const disconnected = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error('revoked socket still active')),
        3000,
      );
      inside.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const logout = await fetch(base + '/auth/logout', {
      method: 'POST',
      headers: {
        cookie: member.cookie,
        origin: 'http://taskcup.test',
        'x-taskcup-request': '1',
      },
    });
    assert.equal(logout.status, 204);
    await disconnected;
    assert.equal(leaked, false);
  } finally {
    outside.disconnect();
    inside.disconnect();
  }
});

test('browser polling opens a room using same-origin fetch metadata; other origins cannot handshake', async (t) => {
  const { base, member, project } = await setup(t);
  const sockets: Socket[] = [];
  function open(headers: Record<string, string>) {
    const socket = io(new URL(base).origin, {
      transports: ['polling'],
      extraHeaders: { cookie: member.cookie, ...headers },
      autoConnect: false,
      reconnection: false,
      timeout: 2000,
    });
    sockets.push(socket);
    return connected(socket).then(() => socket);
  }
  try {
    const browser = await open({ 'sec-fetch-site': 'same-origin' });
    assert.deepEqual(
      await browser
        .timeout(2000)
        .emitWithAck('project.subscribe', { projectId: project.id }),
      { ok: true },
    );
    const insecureDevBrowser = await open({
      referer: 'http://taskcup.test/projects',
    });
    assert.ok(insecureDevBrowser.connected);
    await assert.rejects(
      open({
        origin: 'https://external.example',
        'sec-fetch-site': 'same-origin',
      }),
    );
    await assert.rejects(
      open({ referer: 'http://taskcup.test.external.example/' }),
    );
  } finally {
    sockets.forEach((socket) => socket.disconnect());
  }
});

test('deactivating an account closes its live socket', async (t) => {
  const { base, viewer, outsider } = await setup(t);
  const socket = io(new URL(base).origin, {
    transports: ['websocket'],
    extraHeaders: { cookie: viewer.cookie, origin: 'http://taskcup.test' },
    autoConnect: false,
    reconnection: false,
    timeout: 2000,
  });
  try {
    await connected(socket);
    const disconnect = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error('inactive account still connected')),
        3000,
      );
      socket.once('disconnect', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    const update = await fetch(base + '/users/' + viewer.id, {
      method: 'PATCH',
      headers: {
        cookie: outsider.cookie,
        origin: 'http://taskcup.test',
        'x-taskcup-request': '1',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ active: false }),
    });
    assert.equal(update.status, 200);
    await disconnect;
  } finally {
    socket.disconnect();
  }
});

test('all project read paths agree for each actor, including projects without memberships', async (t) => {
  const {
    app,
    db,
    request,
    project,
    admin,
    viewer,
    member,
    outsider,
    stranger,
  } = await setup(t);
  const hiddenId = randomUUID();
  await db.pool.query(
    'INSERT INTO projects(id,key,name,lead_id) VALUES ($1,$2,$3,$4)',
    [hiddenId, 'HZ', 'Закрытая группа', outsider.id],
  );
  await db.pool.query(
    "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'admin')",
    [hiddenId, outsider.id],
  );
  const unassignedId = randomUUID();
  await db.pool.query(
    'INSERT INTO projects(id,key,name,lead_id) VALUES ($1,$2,$3,$4)',
    [unassignedId, 'UN', 'На восстановлении', outsider.id],
  );
  const access = app.get(AccessService);
  for (const person of [admin, viewer, member, outsider, stranger]) {
    const actor = (await access.authenticate(person.cookie))!;
    const { items } = await result<Page<Project>>(
      await request(person, ''),
      200,
    );
    for (const projectId of [hiddenId, project.id, unassignedId]) {
      assert.equal(
        await access.can(actor, 'project.view', { projectId }),
        items.some((row) => row.id === projectId),
      );
    }
  }

  const group = randomUUID();
  const subgroup = randomUUID();
  await db.pool.query('INSERT INTO permission_groups(id,name) VALUES($1,$2),($3,$4)',
    [group,'Контроль доступа',subgroup,'Внешние наблюдатели']);
  await db.pool.query('INSERT INTO directory_sync_group_edges(parent_id,child_id) VALUES($1,$2)', [group,subgroup]);
  await db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [subgroup,stranger.id]);
  await db.pool.query(`INSERT INTO permission_assignments(project_id,role_id,group_id,user_id)
    VALUES($1,'viewer',$2,NULL),($3,'viewer',NULL,$4)`, [hiddenId,group,unassignedId,stranger.id]);
  await db.pool.query('UPDATE projects SET archived=true WHERE id=$1', [unassignedId]);
  const direct = await result<Project>(await request(stranger, '/' + unassignedId), 200);
  const inherited = await result<Project>(await request(stranger, '/' + hiddenId), 200);
  assert.equal(inherited.role, null);
  assert.equal(direct.archived, true);
  assert.ok(direct.readActions?.includes('project.view'));
  const visible = await result<Page<Project>>(await request(stranger, ''), 200);
  assert.deepEqual(visible.items, [inherited, direct]);

  await db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2)', [stranger.id,unassignedId]);
  assert.deepEqual(await result<Page<Project>>(await request(stranger, ''), 200), {items:[direct],nextCursor:null});
  assert.deepEqual(await result(await request(stranger, '/' + hiddenId), 404),
    await result(await request(stranger, '/' + randomUUID()), 404));
});
test('sysadmin recovers settings and members without access to project content', async (t) => {
  const { request, admin, member, outsider, stranger, project } =
    await setup(t);
  const path = '/' + project.id;
  const recovered = await result<Project>(
    await request(outsider, path + '/settings'),
    200,
  );
  assert.equal(recovered.role, null);
  assert.ok(!recovered.actions.includes('project.view'));
  assert.ok(recovered.actions.includes('project.members.manage'));
  assert.deepEqual(await result(await request(outsider, '/settings'), 200), {
    items: [recovered],
    nextCursor: null,
  });
  await denied(await request(member, '/settings'), 403, 'FORBIDDEN');
  await denied(await request(stranger, path + '/settings'), 404, 'NOT_FOUND');
  await denied(await request(outsider, path), 404, 'NOT_FOUND');
  await denied(
    await request(outsider, '/' + randomUUID() + '/settings'),
    404,
    'NOT_FOUND',
  );
  const updated = await result<Project>(
    await request(outsider, path, 'PATCH', {
      description: 'Руководитель в отпуске',
    }),
    200,
  );
  assert.equal(updated.description, 'Руководитель в отпуске');
  const promoted = await result<Member>(
    await request(outsider, path + '/members', 'POST', {
      userId: member.id,
      role: 'admin',
    }),
    201,
  );
  assert.equal(promoted.role, 'admin');
  const person = await result<Member>(
    await request(outsider, path + '/members', 'POST', {
      userId: member.id,
      role: 'viewer',
    }),
    201,
  );
  assert.deepEqual(person, {
    userId: member.id,
    email: member.email,
    name: member.name,
    role: 'viewer',
  });
  const roster = await result<Page<Member>>(
    await request(outsider, path + '/members'),
    200,
  );
  assert.ok(roster.items.some((row) => row.userId === admin.id));
});
test('project creation requires a global grant and candidates require member management', async (t) => {
  const { db, request, admin, member, viewer, stranger, project } =
    await setup(t);
  await denied(
    await request(member, '', 'POST', { key: 'QA', name: 'Проверка' }),
    403,
    'FORBIDDEN',
  );
  await result<Project>(
    await request(admin, '', 'POST', { key: 'QA', name: 'Проверка' }),
    201,
  );
  await db.pool.query('UPDATE users SET sysadmin=false WHERE id=$1', [
    admin.id,
  ]);
  for (const person of [member, viewer, stranger])
    await denied(await request(person, '/candidates'), 403, 'FORBIDDEN');
  const expected = {
    items: [{ id: member.id, name: member.name }],
    nextCursor: null,
  };
  for (const route of ['/candidates', '/' + project.id + '/candidates']) {
    assert.deepEqual(
      await result(
        await request(admin, route + '?q=' + encodeURIComponent('ряб')),
        200,
      ),
      expected,
    );
    await denied(
      await request(admin, route + '?q=' + 'x'.repeat(300)),
      400,
      'INVALID_INPUT',
    );
  }
});
test('keyset pages sort by name and id and hide the tie-breaker in the cursor', async (t) => {
  const { db, request, admin, project } = await setup(t);
  const ids = [
    'fffffff0-0000-4000-8000-000000000003',
    '10000000-0000-4000-8000-000000000001',
    '10000000-0000-4000-8000-000000000002',
  ];
  for (const [i, id] of ids.entries()) {
    await db.pool.query(
      'INSERT INTO projects(id,key,name,lead_id) VALUES ($1,$2,$3,$4)',
      [id, 'P' + i, i === 0 ? 'Авангард' : 'Библиотека', admin.id],
    );
    await db.pool.query(
      "INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,'admin')",
      [id, admin.id],
    );
  }
  async function pages<T>(path: string, key: (item: T) => string) {
    let cursor: string | null = null;
    const values: string[] = [];
    do {
      const page: Page<T> = await result(
        await request(
          admin,
          path +
            '?limit=1' +
            (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        ),
        200,
      );
      values.push(...page.items.map(key));
      cursor = page.nextCursor;
      assert.notEqual(cursor, values.at(-1));
      assert.ok(values.length <= 4);
    } while (cursor);
    return values;
  }
  assert.deepEqual(await pages<Project>('', (p) => p.id), [...ids, project.id]);
  assert.deepEqual(
    await pages<Member>('/' + project.id + '/members', (m) => m.name),
    ['Глеб Рощин', 'Марк Рябов', 'Нина Волкова'],
  );
});

test('a feature resolves resource IDs to project scope for admission, denial and missing resources', async (t) => {
  const { db, member, stranger, project } = await setup(t);
  const resourceId = randomUUID();
  await db.pool.query(
    'CREATE TABLE reports(id uuid PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id))',
  );
  await db.pool.query('INSERT INTO reports VALUES ($1,$2)', [
    resourceId,
    project.id,
  ]);
  const unregister = registerProjectScope('reportId', async (id, database) => {
    const result = await database.pool.query<{ project_id: string }>(
      'SELECT project_id FROM reports WHERE id=$1',
      [id],
    );
    return result.rows[0]?.project_id ?? null;
  });
  @Controller('reports')
  class Reports {
    @Get(':reportId')
    @Require('project.view', 'reportId')
    detail(@Param('reportId') id: string) {
      return { id, title: 'Сводка спринта' };
    }
  }
  @Module({ imports: [ApplicationModule], controllers: [Reports] })
  class ReportsFixture {}
  const app = await NestFactory.create(ReportsFixture, { logger: false });
  try {
    assert.deepEqual(unprotectedRoutes(app), []);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const get = (cookie: string, id: string) =>
      fetch(base + '/reports/' + id, { headers: { cookie } });
    assert.deepEqual(await result(await get(member.cookie, resourceId), 200), {
      id: resourceId,
      title: 'Сводка спринта',
    });
    await denied(await get(stranger.cookie, resourceId), 404, 'NOT_FOUND');
    await denied(await get(member.cookie, randomUUID()), 404, 'NOT_FOUND');
    await denied(await get(member.cookie, 'не-uuid'), 400, 'INVALID_INPUT');
  } finally {
    await app.close();
    unregister();
  }
});

test('a feature resolves issue keys to project scope for admission, denial and missing resources', async (t) => {
  const { db, member, stranger, project } = await setup(t);
  const resourceId = 'MR42-12';
  await db.pool.query(
    'CREATE TABLE reports(id text PRIMARY KEY, project_id uuid NOT NULL REFERENCES projects(id))',
  );
  await db.pool.query('INSERT INTO reports VALUES ($1,$2)', [
    resourceId,
    project.id,
  ]);
  const unregister = registerProjectScope(
    'reportIssueKey',
    async (id, database) => {
      const result = await database.pool.query<{ project_id: string }>(
        'SELECT project_id FROM reports WHERE id=$1',
        [id],
      );
      return result.rows[0]?.project_id ?? null;
    },
    z.string().regex(/^[A-Z][A-Z0-9]+-[1-9][0-9]*$/),
  );
  @Controller('reports')
  class Reports {
    @Get(':reportIssueKey')
    @Require('project.view', 'reportIssueKey')
    detail(@Param('reportIssueKey') id: string) {
      return { id, title: 'Сводка спринта' };
    }
  }
  @Module({ imports: [ApplicationModule], controllers: [Reports] })
  class ReportsFixture {}
  const app = await NestFactory.create(ReportsFixture, { logger: false });
  try {
    assert.deepEqual(unprotectedRoutes(app), []);
    await app.listen(0, '127.0.0.1');
    const base = await app.getUrl();
    const get = (cookie: string, id: string) =>
      fetch(base + '/reports/' + id, { headers: { cookie } });
    assert.deepEqual(await result(await get(member.cookie, resourceId), 200), {
      id: resourceId,
      title: 'Сводка спринта',
    });
    await denied(await get(stranger.cookie, resourceId), 404, 'NOT_FOUND');
    await denied(await get(member.cookie, 'MR42-99'), 404, 'NOT_FOUND');
    await denied(await get(member.cookie, 'не-uuid'), 400, 'INVALID_INPUT');
  } finally {
    await app.close();
    unregister();
  }
});

test('configured project creation grants a regular user creation without granting the candidate directory', async (t) => {
  const { request, stranger, base } = await setup(t);
  const previous = process.env.PROJECT_CREATE_FOR_ALL_USERS;
  process.env.PROJECT_CREATE_FOR_ALL_USERS = 'true';
  t.after(() => {
    if (previous === undefined) delete process.env.PROJECT_CREATE_FOR_ALL_USERS;
    else process.env.PROJECT_CREATE_FOR_ALL_USERS = previous;
  });
  await denied(await request(stranger, '/candidates'), 403, 'FORBIDDEN');
  const profile = await result<{ actions: string[] }>(
    await fetch(base + '/profile', { headers: { cookie: stranger.cookie } }),
    200,
  );
  assert.ok(profile.actions.includes('project.create'));
  const project = await result<Project>(
    await request(stranger, '', 'POST', { key: 'OPS', name: 'Дежурная смена' }),
    201,
  );
  assert.equal(project.leadId, stranger.id);
  assert.deepEqual(
    await result(await request(stranger, '/' + project.id), 200),
    project,
  );
});

test('changing the view grant updates can, list and detail for an actor without membership', async (t) => {
  const { app, db, request, outsider, project } = await setup(t);
  const access = app.get(AccessService);
  const actor = (await access.authenticate(outsider.cookie))!;
  await db.pool.query(
    "UPDATE permission_rules SET principals=array_append(principals,'sysadmin') WHERE action='project.view'",
  );
  assert.equal(
    await access.can(actor, 'project.view', { projectId: project.id }),
    true,
  );
  const page = await result<Page<Project>>(await request(outsider, ''), 200);
  assert.deepEqual(
    page.items.map((row) => row.id),
    [project.id],
  );
  const detail = await result<Project>(
    await request(outsider, '/' + project.id),
    200,
  );
  assert.deepEqual(detail, page.items[0]);
  assert.equal(detail.role, null);
});

test('a forged but well-formed name and UUID cursor returns 400', async (t) => {
  const { request, admin, project } = await setup(t);
  const cursor = Buffer.from(
    JSON.stringify([project.name, project.id]),
  ).toString('base64url');
  await denied(await request(admin, '?cursor=' + cursor), 400, 'INVALID_INPUT');
  await result(
    await request(admin, '', 'POST', { key: 'DEV', name: 'Разработка' }),
    201,
  );
  const first = await result<Page<Project>>(
    await request(admin, '?limit=1'),
    200,
  );
  const [data, signature] = first.nextCursor!.split('.');
  assert.ok(signature);
  const changed = (signature[0] === 'a' ? 'b' : 'a') + signature.slice(1);
  await denied(
    await request(admin, '?cursor=' + data + '.' + changed),
    400,
    'INVALID_INPUT',
  );
});
