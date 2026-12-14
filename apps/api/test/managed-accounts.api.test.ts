import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {issueFixture, rejected, response} from './issues-fixture';
import {until} from './fixtures/webhooks';

test('managed profile editing validates input and revokes credentials when the email changes', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/users/' + f.member.id + '/profile';
  const input = {name: 'Менеджер Перевозок', email: 'maria.vorontsova@example.test'};
  await rejected(await f.request(f.viewer, path, 'PATCH', input), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, path, 'PATCH', {email: 'ввод без адреса'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, '/users/' + randomUUID() + '/profile', 'PATCH', input), 404, 'NOT_FOUND');
  const item = await response<{id: string; email: string; name: string}>(await f.request(f.admin, path, 'PATCH', input), 200);
  assert.equal(item.id, f.member.id);
  assert.equal(item.name, input.name);
  assert.equal(item.email, input.email);
  await rejected(await f.request(f.member, '/profile'), 401, 'UNAUTHENTICATED');
});

test('scheduled deletion revokes access, can be cancelled once, and eventually anonymizes history', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET sysadmin=true,password_hash='test-account' WHERE id=$1", [f.admin.id]);
  const accountPath = '/users/' + f.member.id;
  const path = accountPath + '/deletion';
  await rejected(await f.request(f.viewer, path, 'POST'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/users/bad/deletion', 'POST'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, '/users/' + randomUUID() + '/deletion', 'POST'), 404, 'NOT_FOUND');
  const [scheduled, repeated] = await Promise.all([0, 1].map(async () =>
    response<{deletionAt: string}>(await f.request(f.admin, path, 'POST'), 201)));
  assert.ok(scheduled && repeated);
  const deadline = Date.parse(scheduled.deletionAt);
  assert.ok(deadline >= Date.now() + 13 * 86_400_000);
  assert.deepEqual(repeated, scheduled);
  await rejected(await f.request(f.member, '/profile'), 401, 'UNAUTHENTICATED');
  await rejected(await f.request(f.admin, accountPath, 'PATCH', {active: true}), 409, 'CONFLICT');
  await response(await f.request(f.admin, path, 'DELETE'), 204);
  await rejected(await f.request(f.admin, path, 'DELETE'), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, path, 'POST'), 201);
  await f.db.pool.query("UPDATE users SET deletion_at=now()-interval '1 second' WHERE id=$1", [f.member.id]);
  await rejected(await f.request(f.admin, path, 'DELETE'), 409, 'CONFLICT');
  const {ManagedAccountRetention} = await import('../src/modules/users/retention.js');
  await f.app.get(ManagedAccountRetention).purge();
  const {rows: [row]} = await f.db.pool.query(
    'SELECT id,name,email,active,deleted_at FROM users WHERE id=$1', [f.member.id],
  );
  assert.equal(row.id, f.member.id);
  assert.equal(row.name, 'Former user');
  assert.match(row.email, /@deleted\.invalid$/);
  assert.equal(row.active, false);
  assert.ok(row.deleted_at);
  await rejected(await f.request(f.admin, path, 'POST'), 404, 'NOT_FOUND');
});

test('managed account REST permits system-scoped tokens and preserves session-only role escalation', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const token = async (scope: string) => (await response<{secret: string}>(
    await f.request(f.admin, '/profile/tokens', 'POST', {name: 'Управление дежурными', scopes: [scope]}), 201,
  )).secret;
  const scope = await token('system:admin');
  const read = await token('read');
  const request = (secret: string, path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const path = '/users/' + f.member.id;
  await rejected(await request(read, path), 403, 'FORBIDDEN');
  const row = await response<{id: string; active: boolean}>(await request(scope, path), 200);
  assert.equal(row.id, f.member.id);
  assert.equal(row.active, true);
  await rejected(await request(scope, path, 'PATCH', {sysadmin: true}), 403, 'FORBIDDEN');
  const disabled = await response<{active: boolean}>(await request(scope, path, 'PATCH', {active: false}), 200);
  assert.equal(disabled.active, false);
  await rejected(await f.request(f.member, '/profile'), 401, 'UNAUTHENTICATED');
  const enabled = await response<{active: boolean}>(await request(scope, path, 'PATCH', {active: true}), 200);
  assert.equal(enabled.active, true);
});

test('revoking an administration token stops an authenticated account change waiting for the account lock', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const token = await response<{id: string; secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
    name: 'Управление учётными записями', scopes: ['system:admin'],
  }), 201);
  const blocker = await f.db.pool.connect();
  try {
    await blocker.query('BEGIN');
    await blocker.query('SELECT pg_advisory_xact_lock(85101121)');
    const waiting = fetch(f.base + '/users/' + f.member.id, {
      method: 'PATCH',
      headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
      body: JSON.stringify({active: false}),
    });
    await until(async () => (await f.db.pool.query(`SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
      AND wait_event_type='Lock' AND query LIKE 'SELECT pg_advisory_xact_lock%'`)).rowCount || undefined,
    'account change waits for its transaction lock', 2500);
    await response(await f.request(f.admin, '/profile/tokens/' + token.id, 'DELETE'), 204);
    await blocker.query('COMMIT');
    await rejected(await waiting, 401, 'UNAUTHENTICATED');
    await response(await f.request(f.member, '/profile'), 200);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
  }
});

test('user access administrators manage basic admission without seeing or changing privileged users', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const base = '/permissions/directory';
  const group = await response<{id: string}>(await f.request(f.admin, base + '/groups', 'POST', {name: 'Администраторы доступа'}), 201);
  await response(await f.request(f.admin, base + '/groups/' + group.id + '/members/' + f.viewer.id, 'PUT'), 204);
  await response(await f.request(f.admin, base + '/global-grants/permission-directory.users.admin', 'PUT', {
    allUsers: false, groupIds: [group.id],
  }), 200);
  const users = await response<{items: {id: string}[]}>(await f.request(f.viewer, '/users'), 200);
  assert.ok(users.items.some(user => user.id === f.outsider.id));
  assert.ok(!users.items.some(user => user.id === f.admin.id));
  await rejected(await f.request(f.viewer, '/users/' + f.admin.id, 'PATCH', {active: false}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/users/' + f.outsider.id, 'PATCH', {sysadmin: true}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.viewer, '/users/' + f.outsider.id + '/deletion', 'POST'), 403, 'FORBIDDEN');
  await response(await f.request(f.viewer, '/users/' + f.outsider.id, 'PATCH', {active: false}), 200);
  await rejected(await f.request(f.outsider, '/profile'), 401, 'UNAUTHENTICATED');
  await response(await f.request(f.admin, base + '/groups/' + group.id + '/members/' + f.viewer.id, 'DELETE'), 204);
  await rejected(await f.request(f.viewer, '/users'), 403, 'FORBIDDEN');
});

test('profile privacy hides email from project rosters while personal attributes remain editable', async t => {
  const f = await issueFixture(t);
  const profile = {name: 'Ведущий Карандашей', language: 'ru', theme: 'dark', jobTitle: 'Руководитель смены', emailVisibility: 'hidden'};
  const saved = await response<typeof profile>(await f.request(f.member, '/profile', 'PATCH', profile), 200);
  assert.equal(saved.jobTitle, profile.jobTitle);
  assert.equal(saved.emailVisibility, 'hidden');
  const roster = await response<{items: {userId: string; email?: string}[]}>(
    await f.request(f.viewer, '/projects/' + f.main.id + '/members'), 200,
  );
  assert.ok(roster.items.some(row => row.userId === f.member.id));
  assert.equal(roster.items.find(row => row.userId === f.member.id)?.email, undefined);
});
