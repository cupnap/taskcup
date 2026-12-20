import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { hash, argon2id, verify } from 'argon2';
import {
  type ApiErrorBody,
  type CaptchaChallenge,
  type LinkResult,
  type Page,
  type User,
} from '@taskcup/shared';
import { createTestServer, testSetupCode, webSetupPayload } from './harness';
import { solveChallenge } from './fixtures/login-proof';
import { tokenHash } from '../src/core';

const origin = 'http://taskcup.test';
const admin = {
  email: 'irina@example.test',
  name: 'Инспектор Отправки',
  password: 'Сложный стартовый пароль!',
};
const invite = { email: 'sergey@example.test', name: 'Сергей Волков' };
const password = 'Мой рабочий пароль 42';
const credentials = { email: admin.email, password: admin.password };
const expectedUser = (id: string): User => ({
  id,
  email: admin.email,
  name: admin.name,
  active: true,
  status: 'active',
  serviceAccount: false,
  sysadmin: true,
  theme: 'system',
  language: 'ru',
  languageInherited: true,
  timeZone: 'UTC',
  timeZoneInherited: true,
  regionalFormats: null,
  regionalFormatsVersion: 1,
  jobTitle: '',
  emailVisibility: 'visible',
  profileVisibility: 'public',
  keyboardShortcuts: true,
  increasedContrast: false,
  actions: [
    'access-requests.submit',
    'account.self',
    'admin-settings.inspect',
    'admin-settings.manage',
    'admin.users.manage',
    'ai-agents.sessions',
    'ai-chat.review',
    'ai.manage',
    'ai.use',
    'api-graph.read',
    'api-limits.inspect',
    'api-limits.manage',
    'audit.manage',
    'audit.view',
    'automation.admin',
    'board.configure',
    'board.configureSystem',
    'board.order',
    'board.read',
    'bulk.change',
    'bulk.view',
    'chat.admin',
    'chat.link',
    'cluster.manage',
    'cluster.view',
    'customfields.global',
    'dashboard.manage',
    'dashboard.system.manage',
    'dashboard.view',
    'devops.retention.manage',
    'directory-sync.manage',
    'export.jobs',
    'export.manage',
    'goals.home',
    'goals.home.follow',
    'goals.home.write',
    'goals.schedule.manage',
    'import.system',
    'integrations.overview',
    'issue-config.manage',
    'issue-config.project.assign',
    'issue-extras.user-properties.edit',
    'issue-extras.user-properties.manage',
    'issue.attachments.manage',
    'links.feeds.manage',
    'links.previews.manage',
    'mail.admin',
    'mail.use',
    'mcp.connect',
    'mcp.manage',
    'mfa.admin.verify',
    'mfa.factors.manage',
    'mfa.policy.manage',
    'notification.admin',
    'notification.use',
    'oauth.manage',
    'oauth.self',
    'observability.export',
    'observability.manage',
    'observability.support',
    'observability.view',
    'permission-directory.admin',
    'permission-directory.bulk.change',
    'permission-directory.groups.delegate',
    'permission-directory.people.browse',
    'permission-directory.product.admin',
    'permission-directory.shared.create',
    'permission-directory.subscriptions.manage',
    'permission-directory.users.admin',
    'permission-levels.admin',
    'permissions.admin',
    'plans.change',
    'plans.view',
    'plugins.configure',
    'plugins.manage',
    'plugins.request.create',
    'plugins.request.read',
    'plugins.request.review',
    'plugins.view',
    'plugins.workflow.skip',
    'policies.manage',
    'project.create',
    'project.list',
    'project.settings.list',
    'projects.categories.manage',
    'projects.identity.manage',
    'projects.star',
    'projects.templates.manage',
    'projects.trash',
    'projects.trash.view',
    'push.admin',
    'push.manage',
    'push.view',
    'query.filters.admin',
    'query.filters.transfer',
    'query.filters.write',
    'query.jql.sanitize',
    'query.search',
    'query.subscriptions.admin',
    'query.subscriptions.read',
    'query.subscriptions.write',
    'screens.manage',
    'security-detect.manage',
    'security-detect.view',
    'site-export.download',
    'site-export.manage',
    'site-export.view',
    'sprint.configure',
    'sso.manage',
    'teams.admin',
    'teams.change',
    'teams.hierarchy.manage',
    'teams.view',
    'tokens.accounts',
    'tokens.admin',
    'tokens.self',
    'vcs.manage',
    'views.personal.read',
    'views.personal.write',
    'webhook.manage',
    'workflow.admin',
    'workflow.rule.skip',
    'worklog.settings.manage',
    'worklog.settings.read',
    'worklog.timesheet.read',
  ],
});
async function fixture(t: TestContext, seeded = true) {
  const server = await createTestServer();
  t.after(() => server.close());
  let id = '';
  let cookie = '';
  if (seeded) {
    const result = await server.db.pool.query<{ id: string }>(
      'INSERT INTO users (email,name,password_hash,sysadmin) VALUES ($1,$2,$3,true) RETURNING id',
      [admin.email, admin.name, await hash(admin.password, { type: argon2id })],
    );
    id = result.rows[0]!.id;
    const token = (randomUUID() + randomUUID()).replaceAll('-', '');
    await server.db.pool.query(
      "INSERT INTO sessions (user_id,token_hash,expires_at) VALUES ($1,$2,now()+interval '1 day')",
      [id, tokenHash(token)],
    );
    cookie = 'taskcup_session=' + token;
  }
  const request = (
    path: string,
    method = 'GET',
    body?: unknown,
    session = cookie,
    headers: Record<string, string> = {},
  ) =>
    fetch(server.base + path, {
      method,
      headers: {
        origin,
        'x-taskcup-request': '1',
        cookie: session,
        'content-type': 'application/json',
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  return { ...server, request, id, cookie };
}

function verifiedLogin({request}: Awaited<ReturnType<typeof fixture>>) {
  return async (input: typeof credentials, headers: Record<string,string> = {}) => {
    const res = await request('/auth/login','POST',input,'',headers);
    if (res.status !== 400 || (await res.clone().json() as ApiErrorBody).error.code !== 'CAPTCHA_REQUIRED') return res;
    const captcha = await solveChallenge(await value<CaptchaChallenge>(await request('/auth/captcha','POST',{email:input.email},'',headers),201));
    return request('/auth/login','POST',{...input,captcha},'',headers);
  };
}
async function value<T>(res: Response, status: number): Promise<T> {
  const text = await res.text();
  assert.equal(res.status, status, text);
  return JSON.parse(text) as T;
}
async function error(res: Response, status: number, code: string) {
  const data = await value<ApiErrorBody>(res, status);
  assert.equal(data.error.code, code);
  assert.ok(data.error.message);
}
function cookieFrom(res: Response) {
  const raw = res.headers.get('set-cookie') ?? '';
  assert.match(raw, /HttpOnly/i);
  assert.match(raw, /SameSite=Lax/i);
  if (process.env.COOKIE_SECURE !== 'false') assert.match(raw, /Secure/i);
  return raw.split(';')[0]!;
}

test('web setup rejects a missing setup code before creating any account', async (t) => {
  const {db, request} = await fixture(t, false);
  const proposed = {email: 'admin@example.test', name: 'Site Administrator', password: 'a long first password 42'};
  const setup = (body: object, headers?: Record<string, string>) => request('/auth/setup', 'POST', body, '', headers);
  await error(await setup(proposed), 403, 'SETUP_CODE_INVALID');
  const invalid = await setup({...proposed, setupCode: 'not-the-setup-code'}, {'accept-language': 'de'});
  assert.equal(invalid.headers.get('content-language'), 'de');
  assert.deepEqual(await value(invalid, 403), {
    error: {code: 'SETUP_CODE_INVALID', message: 'Geben Sie einen gültigen Einrichtungscode ein.'},
  });
  await Promise.all(Array.from({length: 8}, async () => error(await setup(proposed), 403, 'SETUP_CODE_INVALID')));
  const limited = await setup(webSetupPayload(proposed));
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  await error(limited, 429, 'RATE_LIMITED');
  assert.equal((await db.pool.query('SELECT id FROM users')).rowCount, 0);
  await db.pool.query("UPDATE login_limits SET expires_at=now()-interval '1 second' WHERE starts_with(bucket,'setup:')");
  const created = await setup(webSetupPayload(proposed));
  assert.equal(created.status, 201);
  assert.ok(!(await created.text()).includes(testSetupCode), 'the setup code is absent from the response');
  const audit = await db.pool.query('SELECT * FROM audit_entries');
  assert.ok(!JSON.stringify(audit.rows).includes(testSetupCode), 'the setup code is absent from audit entries');
});

test('web setup is unavailable without an operator code while the command line can create the administrator', async (t) => {
  const {db, request} = await fixture(t, false);
  delete process.env.TASKCUP_SETUP_CODE;
  assert.deepEqual(await value(await request('/auth/setup'), 200), {required: true, webSetupEnabled: false});
  await error(await request('/auth/setup', 'POST', webSetupPayload(admin)), 403, 'SETUP_DISABLED');
  const {createFirstAdmin} = await import('../src/modules/auth');
  assert.equal((await createFirstAdmin(db, {email: 'admin@example.test', name: 'Site Administrator',
    password: 'a long first password 42'})).sysadmin, true);
});

test('first setup serializes simultaneous admins and stores only an Argon2id hash', async (t) => {
  const { db, request } = await fixture(t, false);
  assert.deepEqual(await value(await request('/auth/setup'), 200), {
    required: true, webSetupEnabled: true,
  });
  const competing = { ...admin, email: 'second@example.test' };
  const results = await Promise.all(
    [admin, competing].map((person) => request('/auth/setup', 'POST', webSetupPayload(person))),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
  const rows = await db.pool.query<{
    password_hash: string;
    sysadmin: boolean;
  }>('SELECT password_hash, sysadmin FROM users');
  assert.equal(rows.rowCount, 1);
  assert.match(rows.rows[0]!.password_hash, /^\$argon2id\$/);
  assert.equal(await verify(rows.rows[0]!.password_hash, admin.password), true);
  assert.equal(rows.rows[0]!.sysadmin, true);
  assert.deepEqual(await value(await request('/auth/setup'), 200), {
    required: false, webSetupEnabled: false,
  });
  await error(await request('/auth/setup', 'POST', webSetupPayload(competing)), 409, 'SETUP_COMPLETE');
});

test('sign in returns complete profile and session; incorrect password, anonymous and logged-out sessions fail', async (t) => {
  const { request, id } = await fixture(t);
  await error(
    await request('/auth/login', 'POST', {
      ...credentials,
      password: 'ошибка',
    }),
    401,
    'INVALID_CREDENTIALS',
  );
  const login = await request('/auth/login', 'POST', credentials);
  const cookie = cookieFrom(login);
  assert.deepEqual(await value(login, 200), expectedUser(id));
  assert.deepEqual(
    await value(await request('/profile', 'GET', undefined, cookie), 200),
    expectedUser(id),
  );
  const prefs = { name: 'Ирина Антоновна', theme: 'dark', language: 'en' };
  assert.deepEqual(
    await value(await request('/profile', 'PATCH', prefs, cookie), 200),
    { ...expectedUser(id), ...prefs, languageInherited: false },
  );
  assert.equal(
    (await request('/auth/logout', 'POST', undefined, cookie)).status,
    204,
  );
  await error(
    await request('/profile', 'GET', undefined, cookie),
    401,
    'UNAUTHENTICATED',
  );
  await error(
    await request('/profile', 'GET', undefined, ''),
    401,
    'UNAUTHENTICATED',
  );
});

test('failed sign-ins have separate account and client address limits', async (t) => {
  const f = await fixture(t);
  const { request, db } = f;
  const login = verifiedLogin(f);
  const attempt = (email: string) =>
    login({ email, password: 'wrong password' });
  for (let n = 0; n < 5; n++)
    await error(await attempt(admin.email), 401, 'INVALID_CREDENTIALS');
  await error(await attempt(admin.email.toUpperCase()), 429, 'RATE_LIMITED');
  await error(
    await attempt('different@example.test'),
    401,
    'INVALID_CREDENTIALS',
  );
  let ipLimited = false;
  for (let n = 0; n < 40; n++) {
    const response = await attempt('tester' + n + '@example.test');
    if (response.status === 429) {
      ipLimited = true;
      break;
    }
    assert.equal(response.status, 401);
  }
  assert.ok(ipLimited);
  await db.pool.query(
    "UPDATE login_limits SET expires_at=now()-interval '1 second'",
  );
  assert.equal((await request('/auth/login', 'POST', credentials)).status, 200);
});

test('CSRF requires both matching origin and the application header on public and private writes', async (t) => {
  const { request, cookie } = await fixture(t);
  await error(
    await request('/auth/login', 'POST', credentials, '', {
      origin: 'https://outside.example',
    }),
    403,
    'CSRF_REJECTED',
  );
  await error(
    await request(
      '/profile',
      'PATCH',
      { name: admin.name, language: 'en', theme: 'dark' },
      cookie,
      { 'x-taskcup-request': '' },
    ),
    403,
    'CSRF_REJECTED',
  );
});

test('one-time invitations are hashed, expire, and give only the invited user a working account', async (t) => {
  const { request, db } = await fixture(t);
  const first = await value<LinkResult>(
    await request('/invites', 'POST', invite),
    201,
  );
  const token = new URL(first.url).searchParams.get('token')!;
  const stored = await db.pool.query<{ token_hash: string }>(
    'SELECT token_hash FROM account_links WHERE user_id=$1',
    [first.userId],
  );
  assert.notEqual(stored.rows[0]!.token_hash, token);
  await error(await request('/invites', 'POST', invite), 409, 'EMAIL_IN_USE');
  await error(
    await request('/auth/reset', 'POST', { token, password }),
    404,
    'LINK_INVALID',
  );
  const accepted = await request('/invites/accept', 'POST', {
    token,
    password,
  });
  assert.equal(accepted.status, 204);
  await error(
    await request('/invites/accept', 'POST', { token, password }),
    404,
    'LINK_INVALID',
  );
  const userLogin = await request('/auth/login', 'POST', {
    email: invite.email,
    password,
  });
  const cookie = cookieFrom(userLogin);
  const user = await value<User>(userLogin, 200);
  assert.deepEqual(user, {
    ...invite,
    id: first.userId,
    active: true,
    status: 'active',
    serviceAccount: false,
    sysadmin: false,
    language: 'ru',
    languageInherited: true,
    theme: 'system',
    timeZone: 'UTC',
    timeZoneInherited: true,
    regionalFormats: null,
    regionalFormatsVersion: 1,
    jobTitle: '',
    emailVisibility: 'visible',
    profileVisibility: 'public',
    keyboardShortcuts: true,
    increasedContrast: false,
    actions: [
      'access-requests.submit', 'account.self', 'ai-agents.sessions', 'ai-chat.review', 'ai.use', 'api-graph.read',
      'board.configure', 'board.order', 'board.read', 'bulk.change', 'bulk.view',
      'chat.link', 'dashboard.manage', 'dashboard.view', 'export.jobs', 'goals.home', 'goals.home.follow', 'goals.home.write',
      'integrations.overview', 'issue-extras.user-properties.edit',
      'links.feeds.manage', 'mail.use', 'mcp.connect', 'mfa.factors.manage', 'notification.use', 'oauth.self', 'permission-directory.bulk.change',
      'permission-directory.people.browse', 'permission-directory.shared.create', 'permission-directory.subscriptions.manage',
      'plans.change', 'plans.view', 'plugins.request.create', 'plugins.request.read', 'plugins.view', 'project.list', 'projects.star',
      'push.manage', 'push.view', 'query.filters.write', 'query.search', 'query.subscriptions.read',
      'query.subscriptions.write', 'sprint.configure', 'teams.change',
      'teams.view', 'tokens.self', 'views.personal.read', 'views.personal.write', 'worklog.settings.read', 'worklog.timesheet.read',
    ],
  });
  await error(
    await request('/users', 'GET', undefined, cookie),
    403,
    'FORBIDDEN',
  );
  await error(
    await request('/invites', 'POST', invite, cookie),
    403,
    'FORBIDDEN',
  );
  const expired = await value<LinkResult>(
    await request('/invites', 'POST', {
      ...invite,
      email: 'past@example.test',
    }),
    201,
  );
  await db.pool.query(
    "UPDATE account_links SET expires_at=now()-interval '1 minute' WHERE user_id=$1",
    [expired.userId],
  );
  await error(
    await request('/invites/accept', 'POST', {
      token: new URL(expired.url).searchParams.get('token'),
      password,
    }),
    404,
    'LINK_INVALID',
  );
});

test('password changes revoke other sessions; reset links are single-use and revoke all sessions', async (t) => {
  const { request, id, cookie } = await fixture(t);
  const other = cookieFrom(await request('/auth/login', 'POST', credentials));
  assert.equal(
    (
      await request(
        '/profile/password',
        'POST',
        { currentPassword: admin.password, password },
        cookie,
      )
    ).status,
    204,
  );
  await error(
    await request('/profile', 'GET', undefined, other),
    401,
    'UNAUTHENTICATED',
  );
  assert.deepEqual(
    await value(await request('/profile'), 200),
    expectedUser(id),
  );
  const reset = await value<LinkResult>(
    await request('/users/' + id + '/reset', 'POST'),
    201,
  );
  const token = new URL(reset.url).searchParams.get('token');
  assert.equal(
    (await request('/auth/reset', 'POST', { token, password: admin.password }))
      .status,
    204,
  );
  await error(
    await request('/auth/reset', 'POST', { token, password }),
    404,
    'LINK_INVALID',
  );
  await error(await request('/profile'), 401, 'UNAUTHENTICATED');
  assert.equal((await request('/auth/login', 'POST', credentials)).status, 200);
});

test('administrators list and change users, deactivation invalidates every session and reactivation needs a new login', async (t) => {
  const { request, id } = await fixture(t);
  const created = await value<LinkResult>(
    await request('/invites', 'POST', invite),
    201,
  );
  const token = new URL(created.url).searchParams.get('token');
  assert.equal(
    (await request('/invites/accept', 'POST', { token, password })).status,
    204,
  );
  const login = () =>
    request('/auth/login', 'POST', { email: invite.email, password });
  const [one, two] = await Promise.all([
    login().then(cookieFrom),
    login().then(cookieFrom),
  ]);
  const page = await value<Page<User>>(await request('/users?limit=1'), 200);
  assert.equal(page.items.length, 1);
  assert.ok(page.nextCursor);
  const next = await value<Page<User>>(
    await request('/users?limit=1&cursor=' + page.nextCursor),
    200,
  );
  assert.equal(next.nextCursor, null);
  assert.deepEqual(
    [page.items[0]!.id, next.items[0]!.id].sort(),
    [id, created.userId].sort(),
  );
  const change = (body: unknown) =>
    request('/users/' + created.userId, 'PATCH', body);
  const disabled = await value<User>(await change({ active: false }), 200);
  assert.equal(disabled.active, false);
  for (const session of [one, two])
    await error(
      await request('/profile', 'GET', undefined, session),
      401,
      'UNAUTHENTICATED',
    );
  await error(await login(), 401, 'INVALID_CREDENTIALS');
  const enabled = await value<User>(
    await change({ active: true, sysadmin: true }),
    200,
  );
  assert.equal(enabled.sysadmin, true);
  await error(
    await request('/profile', 'GET', undefined, one),
    401,
    'UNAUTHENTICATED',
  );
  const adminCookie = cookieFrom(await login());
  assert.equal(
    (
      await value<Page<User>>(
        await request('/users', 'GET', undefined, adminCookie),
        200,
      )
    ).items.length,
    2,
  );
});
test('identity endpoints reject junk input and return an envelope for missing users', async (t) => {
  const { request } = await fixture(t);
  const cases: [string, string, unknown][] = [
    ['/auth/setup', 'POST', webSetupPayload({ email: '?', name: '', password: '' })],
    ['/auth/login', 'POST', { email: '', password: {} }],
    ['/users?limit=-3', 'GET', undefined],
    ['/invites', 'POST', { ...invite, name: 'Я'.repeat(121) }],
    ['/invites/accept', 'POST', { token: '?', password }],
    ['/auth/reset', 'POST', { token: {}, password }],
    ['/profile/password', 'POST', { currentPassword: '', password }],
    ['/profile', 'PATCH', { name: '   ', theme: 'light', language: 'fr' }],
    ['/users/invalid', 'PATCH', { sysadmin: true }],
    ['/users/invalid/reset', 'POST', undefined],
  ];
  for (const [path, method, body] of cases)
    await error(await request(path, method, body), 400, 'INVALID_INPUT');
  for (const [path, method, body] of [
    ['/users/' + randomUUID(), 'PATCH', { active: false }],
    ['/users/' + randomUUID() + '/reset', 'POST', undefined],
  ] as const)
    await error(await request(path, method, body), 404, 'NOT_FOUND');
});

test('trusted web proxy preserves separate limits for browser client addresses', async (t) => {
  const previous = process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = previous;
  });
  const { request } = await fixture(t);
  // Validating the same remote address through the normal reverse-proxy path.
  for (let n = 0; n < 30; n++) {
    const res = await request(
      '/auth/login',
      'POST',
      { email: 'person' + n + '@example.test', password: 'incorrect' },
      '',
      { 'x-forwarded-for': '192.0.2.5' },
    );
    assert.equal(res.status, 401);
  }
  await error(
    await request('/auth/login', 'POST', credentials, '', {
      'x-forwarded-for': '192.0.2.5',
    }),
    429,
    'RATE_LIMITED',
  );
  assert.equal(
    (
      await request('/auth/login', 'POST', credentials, '', {
        'x-forwarded-for': '192.0.2.6',
      })
    ).status,
    200,
  );
});

test('command line and HTTP share the first-admin transaction', async (t) => {
  const { db, request } = await fixture(t, false);
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { join } = await import('node:path');
  const cli = promisify(execFile)(
    process.execPath,
    ['--import', 'tsx', join(__dirname, '../src/create-admin.ts')],
    {
      env: {
        ...process.env,
        EMAIL: 'cli@example.test',
        NAME: 'Оператор',
        PASSWORD: admin.password,
      },
    },
  ).then(
    () => true,
    (err: unknown) => {
      assert.match(
        String((err as { stderr: string }).stderr),
        /Initial setup is complete/,
      );
      return false;
    },
  );
  const setup = request('/auth/setup', 'POST', webSetupPayload(admin));
  const [created, web] = await Promise.all([cli, setup]);
  assert.deepEqual([created, web.status === 201].sort(), [false, true]);
  assert.equal(web.status, created ? 409 : 201);
  assert.equal(
    (await db.pool.query('SELECT id FROM users WHERE sysadmin')).rowCount,
    1,
  );
});

test('invited status survives expiry and revocation; replacement activates the same account', async (t) => {
  const { request, db } = await fixture(t);
  const send = () => request('/invites', 'POST', invite);
  const first = await value<LinkResult>(await send(), 201);
  const listStatus = async () => {
    const users = await value<Page<User>>(await request('/users'), 200);
    return users.items.find((user) => user.id === first.userId)?.status;
  };
  assert.equal(await listStatus(), 'invited');
  const consume = (link: LinkResult) =>
    request('/invites/accept', 'POST', {
      token: new URL(link.url).searchParams.get('token'),
      password,
    });
  await db.pool.query(
    "UPDATE account_links SET expires_at=now()-interval '1 minute' WHERE user_id=$1",
    [first.userId],
  );
  const renewed = await value<LinkResult>(await send(), 201);
  assert.equal(renewed.userId, first.userId);
  await error(await consume(first), 404, 'LINK_INVALID');
  const path = '/invites/' + first.userId;
  const replaced = await value<LinkResult>(
    await request(path + '/reissue', 'POST'),
    201,
  );
  await error(await consume(renewed), 404, 'LINK_INVALID');
  assert.equal((await request(path, 'DELETE')).status, 204);
  await error(await consume(replaced), 404, 'LINK_INVALID');
  await error(
    await request('/users/' + first.userId + '/reset', 'POST'),
    404,
    'NOT_FOUND',
  );
  const restored = await value<LinkResult>(await send(), 201);
  assert.equal(restored.userId, first.userId);
  assert.equal((await consume(restored)).status, 204);
  assert.equal(await listStatus(), 'active');
  await error(await send(), 409, 'EMAIL_IN_USE');
  await error(await request(path + '/reissue', 'POST'), 404, 'NOT_FOUND');
  const cookie = cookieFrom(
    await request('/auth/login', 'POST', { email: invite.email, password }),
  );
  await error(
    await request(path, 'DELETE', undefined, cookie),
    403,
    'FORBIDDEN',
  );
  await error(
    await request(path + '/reissue', 'POST', undefined, cookie),
    403,
    'FORBIDDEN',
  );
  for (const [method, suffix] of [
    ['POST', '/reissue'],
    ['DELETE', ''],
  ] as const) {
    await error(
      await request('/invites/junk' + suffix, method),
      400,
      'INVALID_INPUT',
    );
    await error(
      await request('/invites/' + randomUUID() + suffix, method),
      404,
      'NOT_FOUND',
    );
  }
});

test('login limits an address and email pair, sends retry time and delays other addresses softly', async (t) => {
  const previous = process.env.TRUSTED_PROXY_HOST;
  process.env.TRUSTED_PROXY_HOST = '127.0.0.1';
  t.after(() => {
    if (previous === undefined) delete process.env.TRUSTED_PROXY_HOST;
    else process.env.TRUSTED_PROXY_HOST = previous;
  });
  const login = verifiedLogin(await fixture(t));
  const attempt = (ip: string, input: typeof credentials) =>
    login(input, { 'x-forwarded-for': ip });
  for (let n = 0; n < 5; n++)
    await error(
      await attempt('192.0.2.1', { ...credentials, password: 'mistyped' }),
      401,
      'INVALID_CREDENTIALS',
    );
  const limited = await attempt('192.0.2.1', credentials);
  await error(limited, 429, 'RATE_LIMITED');
  const retry = Number(limited.headers.get('retry-after'));
  assert.ok(
    retry >= 1 && retry <= 900,
    'Retry-After must give the remaining seconds',
  );
  const start = performance.now();
  assert.equal((await attempt('192.0.2.2', credentials)).status, 200);
  assert.ok(
    performance.now() - start >= 350,
    'accumulated failures must introduce a bounded email delay',
  );
});

test('console reset-password restores administrator login and revokes old sessions', async (t) => {
  const f = await fixture(t);
  const { request } = f;
  const login = verifiedLogin(f);
  for (let n = 0; n < 5; n++)
    await error(
      await login({
        ...credentials,
        password: 'mistyped',
      }),
      401,
      'INVALID_CREDENTIALS',
    );
  await error(
    await request('/auth/login', 'POST', credentials),
    429,
    'RATE_LIMITED',
  );
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const { join } = await import('node:path');
  await promisify(execFile)(
    process.execPath,
    [
      '--import',
      'tsx',
      join(__dirname, '../src/create-admin.ts'),
      'reset-password',
    ],
    {
      env: {
        ...process.env,
        EMAIL: admin.email,
        NAME: admin.name,
        PASSWORD: password,
      },
    },
  );
  await error(await request('/profile'), 401, 'UNAUTHENTICATED');
  await error(
    await request('/auth/login', 'POST', credentials),
    401,
    'INVALID_CREDENTIALS',
  );
  const user = await value<User>(
    await request('/auth/login', 'POST', { ...credentials, password }),
    200,
  );
  assert.equal(user.sysadmin, true);
});

test('console reset-password can explicitly clear MFA for the sole administrator', async t => {
  const {request,db,id} = await fixture(t);
  await db.pool.query('INSERT INTO mfa_totp(user_id,last_step) VALUES($1,0)',[id]);
  const {execFile} = await import('node:child_process');
  const {promisify} = await import('node:util');
  const {join} = await import('node:path');
  const reset = (replacement:string, ...args:string[]) => promisify(execFile)(process.execPath,[
    '--import','tsx',join(__dirname,'../src/create-admin.ts'),'reset-password',...args,
  ],{env:{...process.env,EMAIL:admin.email,PASSWORD:replacement}});
  const next = 'Следующий пароль администратора';
  await reset(password);
  const totp = await value<{step:string}>(await request('/auth/login','POST',{...credentials,password}),200);
  assert.equal(totp.step,'totp');
  await reset(next,'--reset-mfa');
  await error(await request('/profile'),401,'UNAUTHENTICATED');
  const loggedIn = await request('/auth/login','POST',{...credentials,password:next});
  assert.ok(cookieFrom(loggedIn));
  assert.equal((await value<User>(loggedIn,200)).sysadmin,true);
});

test('users keyset pages retain ties in name order and search the server by name or email', async (t) => {
  const { db, request } = await fixture(t);
  const names = ['Яков', 'Анна', 'Анна'];
  const ids = names.map(
    (_, index) => '00000000-0000-4000-8000-00000000000' + String(index),
  );
  for (const [index, name] of names.entries())
    await db.pool.query('INSERT INTO users (id,email,name) VALUES ($1,$2,$3)', [
      ids[index],
      'migration' + index + '@example.test',
      name,
    ]);
  const query = '/users?q=migration&limit=1';
  const result: string[] = [];
  let next: string | null = null;
  do {
    const page: Page<User> = await value(
      await request(
        query + (next ? '&cursor=' + encodeURIComponent(next) : ''),
      ),
      200,
    );
    result.push(...page.items.map((row) => row.id));
    next = page.nextCursor;
    if (next) assert.ok(!ids.includes(next), 'cursor is opaque');
    assert.ok(result.length <= names.length);
  } while (next);
  assert.deepEqual(result, [ids[1], ids[2], ids[0]]);
  const byName = await value<Page<User>>(
    await request('/users?q=' + encodeURIComponent('нна')),
    200,
  );
  assert.deepEqual(
    byName.items.map((row) => row.id),
    [ids[1], ids[2]],
  );
});

test('first browser login initializes the profile time zone and later logins preserve user edits', async (t) => {
  const {request} = await fixture(t);
  const login = (timeZone: string) => request('/auth/login','POST',{...credentials,timeZone});
  const first = await login('Europe/Moscow');
  const cookie = cookieFrom(first);
  assert.equal((await value<{timeZone:string}>(first,200)).timeZone,'Europe/Moscow');
  const edit = { name:admin.name,theme:'system',language:'ru',timeZone:'Asia/Tokyo' };
  assert.equal((await value<{timeZone:string}>(await request('/profile','PATCH',edit,cookie),200)).timeZone,'Asia/Tokyo');
  assert.equal((await value<{timeZone:string}>(await login('America/New_York'),200)).timeZone,'Asia/Tokyo');
  await error(await request('/profile','PATCH',{...edit,timeZone:'Москва/Склад'},cookie),400,'INVALID_INPUT');
  await error(await login('Mars/Phobos'),400,'INVALID_INPUT');
});
