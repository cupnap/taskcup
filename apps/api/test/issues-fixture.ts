import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { Pool, PoolClient } from 'pg';
import { tokenHash } from '../src/core';
import { createTestServer, type TestDataset, type TestServerOptions } from './harness';

export type IssueTestUser = {id: string; cookie: string};
export async function issueFixture(t: TestContext, makeApp?: Parameters<typeof createTestServer>[0], dataset?: TestDataset,
  options?: TestServerOptions) {
  const server = await createTestServer(makeApp, dataset, undefined, undefined, undefined, options);
  t.after(() => server.close());
  async function user(name: string): Promise<IssueTestUser> {
    const token = randomBytes(32).toString('hex');
    const {rows: [person]} = await server.db.pool.query<{id: string}>(
      'INSERT INTO users(name,email) VALUES($1,$2) RETURNING id',
      [name, randomUUID() + '@example.test'],
    );
    await server.db.pool.query(
      "INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 day')",
      [person!.id, tokenHash(token)],
    );
    return {id: person!.id, cookie: 'taskcup_session=' + token};
  }
  const [admin, member, viewer, outsider] = await Promise.all([
    user('Архивариус Декораций'), user('Ведущий Карандашей'), user('Единый Переплётчик'), user('Оператор Гобеленов'),
  ]) as [IssueTestUser, IssueTestUser, IssueTestUser, IssueTestUser];
  async function project(key: string, lead = admin) {
    const {rows: [row]} = await server.db.pool.query<{id: string; key: string}>(
      'INSERT INTO projects (key,name,lead_id) VALUES ($1,$2,$3) RETURNING id,key',
      [key, 'Платформа доставки ' + key, lead.id],
    );
    await server.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [row!.id, lead.id]);
    return row!;
  }
  const main = await project('SHIP');
  await server.db.pool.query(
    "INSERT INTO project_members VALUES ($1,$2,'member'),($1,$3,'viewer')",
    [main.id, member.id, viewer.id],
  );
  function request(person: IssueTestUser, path: string, method = 'GET', body?: unknown) {
    return fetch(server.base + path, {
      method,
      headers: {cookie: person.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  return {...server, user, admin, member, viewer, outsider, project, main, request,
    list: '/projects/' + main.id + '/issues', options: '/projects/' + main.id + '/issue-options'};
}

export async function waitForIssueCounterLock(pool: Pool, holder: PoolClient) {
  const {rows: [backend]} = await holder.query<{pid: number}>('SELECT pg_backend_pid() AS pid');
  const deadline = performance.now() + 5000;
  for (;;) {
    const {rowCount} = await pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND $1=ANY(pg_blocking_pids(pid))`, [backend!.pid]);
    if (rowCount) return;
    assert.ok(performance.now() < deadline, 'creation must be waiting on the project counter');
    await delay(10);
  }
}

// Some scenarios need a read-only recipient independently of the default assignee policy.
export async function allowViewerAssignment(db: Awaited<ReturnType<typeof createTestServer>>['db']) {
  await db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:viewer') WHERE action='issue.assignable'");
}
export async function response<T>(res: Response, status: number): Promise<T> {
  const body = res.status === 204 ? undefined : await res.json();
  assert.equal(res.status, status, JSON.stringify(body));
  return body as T;
}
export async function rejected(res: Response, status: number, code: string) {
  const {error} = await response<{error: {code:string; message:string}}>(res, status);
  assert.equal(error.code, code);
  assert.ok(error.message);
}
