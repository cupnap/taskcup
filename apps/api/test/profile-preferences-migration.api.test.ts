import assert from 'node:assert/strict';
import {test} from 'node:test';
import {seed} from '../src/seed';
import {createTestServer} from './harness';
import {response} from './issues-fixture';

test('preference choice migration preserves the demo seed and its saved settings', async t => {
  const credentials = {
    DEMO_ADMIN_PASSWORD: 'Локальный-Пароль-Демо-4201',
    DEMO_USER_PASSWORD: 'Локальный-Пароль-Профиля-4201',
  };
  const profileSql = 'SELECT id,email,name,theme,language,time_zone,keyboard_shortcuts,increased_contrast FROM users ORDER BY email';
  const projectSql = 'SELECT id,key,name,lead_id FROM projects ORDER BY key';
  let usersBefore: unknown[] = [];
  let projectsBefore: unknown[] = [];
  const server = await createTestServer(undefined, undefined, '4201', async pool => {
    const previous = Object.entries(credentials).map(([key, value]) => {
      const current = process.env[key];
      process.env[key] = value;
      return [key, current] as const;
    });
    try {
      await seed(pool);
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    await pool.query(`UPDATE users SET theme='dark',language='en',time_zone='Europe/Athens',
      keyboard_shortcuts=false,increased_contrast=true WHERE email='maria@taskcup.test'`);
    usersBefore = (await pool.query(profileSql)).rows;
    projectsBefore = (await pool.query(projectSql)).rows;
  });
  t.after(() => server.close());
  assert.equal(usersBefore.length, 4);
  assert.equal(projectsBefore.length, 2);
  assert.deepEqual((await server.db.pool.query(profileSql)).rows, usersBefore);
  assert.deepEqual((await server.db.pool.query(projectSql)).rows, projectsBefore);

  const headers = {origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'};
  const login = await fetch(server.base + '/auth/login', {
    method: 'POST', headers,
    body: JSON.stringify({email: 'maria@taskcup.test', password: credentials.DEMO_USER_PASSWORD}),
  });
  await response(login, 200);
  const cookie = login.headers.getSetCookie().find(value => value.startsWith('taskcup_session='))?.split(';')[0];
  assert.ok(cookie);
  const patched = await response<Record<string, unknown>>(await fetch(server.base + '/profile', {
    method: 'PATCH', headers: {...headers, cookie},
    body: JSON.stringify({legacyKeyboardPreferences: {keyboardShortcuts: false, increasedContrast: true}}),
  }), 200);
  assert.deepEqual(
    [patched.keyboardShortcuts, patched.increasedContrast, patched.theme, patched.language, patched.timeZone],
    [false, true, 'dark', 'en', 'Europe/Athens'],
  );
  assert.ok(!('keyboardShortcutsSet' in patched) && !('increasedContrastSet' in patched));
});
