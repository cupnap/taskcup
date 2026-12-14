import type {TestContext} from 'node:test';
import { randomBytes, randomUUID } from 'node:crypto';
import {type Socket} from 'socket.io-client';
import { createTestServer } from './harness';
import {tokenHash} from '../src/core';

async function setup(t: TestContext) {
  const server = await createTestServer();
  t.after(() => server.close());
  async function user(name: string, sysadmin = false) {
    const id = randomUUID(),
      token = randomBytes(32).toString('hex'),
      email = id + '@example.test';
    await server.db.pool.query(
      'INSERT INTO users(id,name,email,sysadmin) VALUES ($1,$2,$3,$4)',
      [id, name, email, sysadmin],
    );
    await server.db.pool.query(
      "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
      [id, tokenHash(token)],
    );
    return { id, name, email, cookie: 'taskcup_session=' + token };
  }
  const admin = await user('Нина Волкова', true),
    member = await user('Марк Рябов'),
    viewer = await user('Глеб Рощин'),
    outsider = await user('Мария Внешняя', true),
    stranger = await user('Юлия Внешняя');
  const project = {
    id: randomUUID(),
    key: 'MR42',
    name: 'Мобильная разработка',
    description: 'Детали запуска',
    leadId: admin.id,
    leadName: admin.name,
    archived: false,
  };
  await server.db.pool.query(
    'INSERT INTO projects(id,key,name,description,lead_id) VALUES ($1,$2,$3,$4,$5)',
    [
      project.id,
      project.key,
      project.name,
      project.description,
      project.leadId,
    ],
  );
  for (const [person, role] of [
    [admin, 'admin'],
    [member, 'member'],
    [viewer, 'viewer'],
  ] as const) {
    await server.db.pool.query(
      'INSERT INTO project_members(project_id,user_id,role) VALUES ($1,$2,$3)',
      [project.id, person.id, role],
    );
  }
  function request(
    person: typeof admin,
    path: string,
    method = 'GET',
    data?: unknown,
  ) {
    return fetch(server.base + '/projects' + path, {
      method,
      headers: {
        cookie: person.cookie,
        origin: 'http://taskcup.test',
        'x-taskcup-request': '1',
        'content-type': 'application/json',
      },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  return {
    ...server,
    admin,
    member,
    viewer,
    outsider,
    stranger,
    project,
    request,
  };
}

function connected(socket: Socket) {
  return new Promise<void>((resolve, reject) => {
    socket.once('connect', resolve);
    socket.once('connect_error', reject);
    socket.connect();
  });
}

export {setup, connected};
