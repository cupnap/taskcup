import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { seed } from '../src/seed';
import { createUnconfiguredTestServer } from './harness';

process.env.DEMO_ADMIN_PASSWORD = randomUUID();
process.env.DEMO_USER_PASSWORD = randomUUID();

test('demo seed creates accounts and projects on an empty installation', async t => {
  const { db, close } = await createUnconfiguredTestServer();
  t.after(close);

  await seed(db.pool, true);

  const users = await db.pool.query<{email: string; name: string; sysadmin: boolean}>('SELECT email,name,sysadmin FROM users');
  assert.equal(users.rowCount, 4);
  assert.deepEqual(users.rows.filter(user => user.sysadmin).map(user => user.email), ['admin@taskcup.test']);
  const projects = await db.pool.query<{key: string; name: string; description: string}>('SELECT key,name,description FROM projects ORDER BY key');
  assert.deepEqual(projects.rows.map(project => project.key), ['MOB', 'OPS']);
  assert.doesNotMatch(JSON.stringify([...users.rows, ...projects.rows]), /\p{Script=Cyrillic}/u);
  const settings = await db.pool.query('SELECT localization_site_language() AS language');
  assert.deepEqual(settings.rows, [{language: 'en'}]);
});

test('a repeated demo seed keeps the edited accounts and projects', async t => {
  const { db, close } = await createUnconfiguredTestServer();
  t.after(close);
  await seed(db.pool);
  await db.pool.query("UPDATE users SET name='Renamed lead' WHERE email='maria@taskcup.test'");
  await db.pool.query("UPDATE projects SET name='Renamed project' WHERE key='MOB'");
  await db.pool.query("INSERT INTO users(email,name) VALUES('member@example.test','Existing member')");
  const state = async () => [
    (await db.pool.query('SELECT id,email,name,password_hash,sysadmin FROM users ORDER BY email')).rows,
    (await db.pool.query('SELECT id,key,name FROM projects ORDER BY key')).rows,
  ];
  const before = await state();

  await seed(db.pool, true);

  assert.deepEqual(await state(), before);
});

test('demo seed refuses an installation with an existing user', async t => {
  const { db, close } = await createUnconfiguredTestServer();
  t.after(close);
  const existing = { email: 'member@example.test', name: 'Existing member' };
  await db.pool.query('INSERT INTO users(email,name) VALUES($1,$2)', [existing.email, existing.name]);

  await assert.rejects(seed(db.pool, true), /demo data requires an empty user directory/i);

  const users = await db.pool.query('SELECT email,name FROM users');
  assert.deepEqual(users.rows, [existing]);
  assert.equal((await db.pool.query('SELECT 1 FROM projects')).rowCount, 0);
});
