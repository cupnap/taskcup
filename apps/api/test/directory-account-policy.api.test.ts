import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {ManagedAccountRetention} from '../src/modules/users/retention';
import {issueFixture, rejected, response} from './issues-fixture';

test('inactivity preserves activity of replaced sessions and never removes the sole project manager', async t => {
  const f = await issueFixture(t);
  const admin = f.admin;
  await f.project('SOLO', f.viewer);
  await f.db.pool.query("UPDATE users SET sysadmin=true WHERE id=$1", [admin.id]);
  await f.db.pool.query(`UPDATE users SET password_hash='fixture',activity_started_at=now()-interval '100 days',
    last_login_at=now()-interval '90 days' WHERE id=ANY($1::uuid[])`, [[f.viewer.id, f.member.id, f.outsider.id]]);
  await f.db.pool.query(`UPDATE sessions SET last_seen_at=now()-interval '90 days'
    WHERE user_id=ANY($1::uuid[])`, [[f.viewer.id, f.member.id]]);
  await rejected(await f.request(f.outsider, '/users/policy', 'PATCH', {inactiveDays: 45}), 403, 'FORBIDDEN');
  await rejected(await f.request(admin, '/users/policy', 'PATCH', {inactiveDays: -1}), 400, 'INVALID_INPUT');
  const settings = await response<{inactiveDays: number}>(
    await f.request(admin, '/users/policy', 'PATCH', {inactiveDays: 45}), 200,
  );
  assert.equal(settings.inactiveDays, 45);
  await f.db.pool.query('DELETE FROM sessions WHERE user_id=$1', [f.outsider.id]);
  const worker = f.app.get(ManagedAccountRetention);
  await Promise.all([worker.purge(), worker.purge()]);
  const {rows} = await f.db.pool.query('SELECT id,active FROM users WHERE id=ANY($1::uuid[])', [[f.viewer.id, f.member.id, f.outsider.id]]);
  assert.deepEqual(new Map(rows.map(row => [row.id, row.active])), new Map([
    [f.viewer.id, true], [f.outsider.id, true], [f.member.id, false],
  ]));
  const former = await response<{lastLoginAt: string; lastActiveAt: string}>(await f.request(admin, '/users/' + f.outsider.id), 200);
  assert.ok(Date.parse(former.lastActiveAt) > Date.parse(former.lastLoginAt));
  await rejected(await f.request(f.member, '/profile'), 401, 'UNAUTHENTICATED');
});

test('organization visibility overrides user preferences and hides profiles outside the project', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const avatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aCX8AAAAASUVORK5CYII=';
  await response(await f.request(f.member, '/profile', 'PATCH', {
    name: 'Ведущий Карандашей', language: 'ru', theme: 'dark', jobTitle: 'Инженер', avatar, emailVisibility: 'visible',
  }), 200);
  const path = '/projects/' + f.main.id + '/people/';
  const before = await response<{avatar: string; jobTitle: string}>(await f.request(f.viewer, path + f.member.id), 200);
  assert.equal(before.avatar, avatar);
  assert.equal(before.jobTitle, 'Инженер');
  await rejected(await f.request(f.outsider, path + f.member.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path + f.outsider.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, path + 'не uuid'), 400, 'INVALID_INPUT');
  const rule = {emailVisibility: 'hidden', profileVisibility: 'private'};
  const result = await response<typeof rule>(await f.request(f.admin, '/users/policy', 'PATCH', rule), 200);
  for (const [key, value] of Object.entries(rule)) assert.equal(result[key as keyof typeof rule], value);
  const limited = await response<Record<string, unknown>>(await f.request(f.viewer, path + f.member.id), 200);
  assert.deepEqual(limited, {id: f.member.id, name: 'Ведущий Карандашей'});
  const admin = await response<{email: string}>(await f.request(f.admin, '/users/' + f.member.id), 200);
  assert.ok(admin.email.endsWith('@example.test'));
});

test('user CSV export quotes spreadsheet formulas and includes access groups with no credentials', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await f.db.pool.query("UPDATE users SET name='=HYPERLINK(1,2)' WHERE id=$1", [f.member.id]);
  const {rows:[group]} = await f.db.pool.query("INSERT INTO permission_groups(name) VALUES('Команда, восток') RETURNING id");
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [group.id, f.member.id]);
  await rejected(await f.request(f.viewer, '/users/export'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/users/export?limit=100000'), 400, 'INVALID_INPUT');
  const exported = await f.request(f.admin, '/users/export');
  assert.equal(exported.status, 200, await exported.clone().text());
  assert.equal(exported.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.match(exported.headers.get('content-disposition')!, /users\.csv/);
  const csv = await exported.text();
  assert.match(csv, /^ID,Имя,Электронная почта,Статус/);
  assert.match(csv, /"'=HYPERLINK\(1,2\)"/);
  assert.match(csv, /"Команда, восток"/);
  assert.doesNotMatch(csv, /password|token_hash|session_generation|avatar/);
});

test('personal data reporting requires an installation token and returns only refresh or erasure decisions', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/users/personal-data/report';
  const account = await response<{id: string}>(await f.request(f.admin, '/service-accounts', 'POST', {name: 'Модуль отчёта'}), 201);
  const token = await response<{id: string; secret: string}>(await f.request(f.admin, '/service-accounts/' + account.id + '/tokens', 'POST', {
    name: 'Отчёты о данных', scopes: ['read'],
  }), 201);
  const manifest = {
    schemaVersion: 1, key: 'personal-data-fixture', version: '1.0.0', kind: 'remote', baseUrl: 'https://example.test',
    scopes: ['read'], events: [], modules: [], name: 'Personal data fixture', author: 'Taskcup', description: '',
  };
  await f.db.pool.query('INSERT INTO plugin_installations(id,key,manifest,enabled,account_id,token_id) VALUES($1,$2,$3,true,$4,$5)',
    [randomUUID(), manifest.key, manifest, account.id, token.id],
  );
  const report = (body: unknown) => fetch(f.base + path, {
    method: 'POST', headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
    body: JSON.stringify(body),
  });
  const missing = randomUUID();
  const old = '2021-01-01T10:00:00.123Z';
  const accounts = [
    {accountId: f.member.id, retrievedAt: old},
    {accountId: missing, retrievedAt: old},
  ];
  await rejected(await f.request(f.viewer, path, 'POST', {accounts}), 403, 'FORBIDDEN');
  await rejected(await report({accounts: [{accountId: f.member.id, retrievedAt: 'yesterday'}]}), 400, 'INVALID_INPUT');
  const result = await response<{accounts: unknown[]}>(await report({accounts}), 200);
  assert.deepEqual(result.accounts, [{accountId: f.member.id, status: 'updated'}, {accountId: missing, status: 'closed'}]);
  await response(await report({accounts: [{accountId: f.member.id, retrievedAt: new Date(Date.now() + 1000).toISOString()}]}), 204);
});
