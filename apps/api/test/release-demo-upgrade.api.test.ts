import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import {supportedLocales, type AppLocale} from '@taskcup/shared';
import type {Pool} from 'pg';
import {tokenHash} from '../src/core/access';
import {migrationFiles} from '../src/core/migration-files';
import {demoSessionCookie} from '../src/core/demo-mode';
import {DemoCleanup} from '../src/modules/demo';
import {demoIdentity, seedDemo} from '../src/modules/demo/seed';
import {createTestServer} from './harness';

// Migrations numbered below this one are the schema of the previous public release.
const firstUnreleased = '4411';
const lastReleased = '4410_issue_config_stock_type_icons.sql';
const sameOrigin = {'origin': 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'};

type Visit = {locale: AppLocale; userId: string; projectId: string; boardId: string; secret: string};

function enableDemo(t: TestContext) {
  const previous = process.env.TASKCUP_DEMO;
  process.env.TASKCUP_DEMO = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.TASKCUP_DEMO;
    else process.env.TASKCUP_DEMO = previous;
  });
}

async function releasedVisit(pool: Pool, locale: AppLocale, index: number): Promise<Visit> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const userId = randomUUID();
    const projectId = randomUUID();
    const {name, project} = demoIdentity(locale);
    await client.query('INSERT INTO users(id,email,name,language_preference) VALUES($1,$2,$3,$4)',
      [userId, userId + '@demo.invalid', name, locale]);
    await client.query('INSERT INTO projects(id,key,name,lead_id) VALUES($1,$2,$3,$4)',
      [projectId, 'MOB' + String.fromCharCode(65 + index) + 'Q', project, userId]);
    await client.query(`
      WITH visit AS (
        INSERT INTO demo_visits(user_id,project_id,idle_expires_at,expires_at,writes_left)
        VALUES($1,$2,statement_timestamp()+interval '30 minutes',statement_timestamp()+interval '2 hours',200) RETURNING user_id
      ), directory AS (INSERT INTO demo_people(visit_id,user_id) SELECT user_id,user_id FROM visit)
      INSERT INTO project_members(project_id,user_id,role) SELECT $2,user_id,'member' FROM visit`, [userId, projectId]);
    const {boardId} = await seedDemo(client, {userId, projectId, locale, now: new Date()});
    const secret = randomBytes(32).toString('hex');
    await client.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
      SELECT user_id,$2,expires_at FROM demo_visits WHERE user_id=$1`, [userId, tokenHash(secret)]);
    await client.query('COMMIT');
    return {locale, userId, projectId, boardId, secret};
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

test('a demo installation of the previous release upgrades in place and keeps serving and expiring its visits', async t => {
  enableDemo(t);
  const visits: Visit[] = [];
  const server = await createTestServer(undefined, undefined, firstUnreleased, async pool => {
    const {rows: [ledger]} = await pool.query<{last: string}>('SELECT max(name) AS last FROM taskcup_migrations');
    assert.equal(ledger?.last, lastReleased);
    for (const [index, locale] of supportedLocales.entries()) visits.push(await releasedVisit(pool, locale, index));
  });
  t.after(server.close);
  const {base, db, app} = server;

  const files = (await migrationFiles()).map(({file}) => file);
  const {rows: applied} = await db.pool.query<{name: string}>('SELECT name FROM taskcup_migrations');
  assert.deepEqual(applied.map(({name}) => name).sort(), [...files].sort());
  assert.ok(files.some(file => file > lastReleased));

  for (const visit of visits) {
    const response = await fetch(base + '/boards/' + visit.boardId, {headers: {cookie: demoSessionCookie() + '=' + visit.secret}});
    assert.equal(response.status, 200, visit.locale + ': ' + await response.text());
    const {rows: [issues]} = await db.pool.query<{count: number}>('SELECT count(*)::int AS count FROM issues WHERE project_id=$1', [visit.projectId]);
    assert.equal(issues?.count, 22, visit.locale);
  }

  const entry = await fetch(base + '/demo', {method: 'POST', headers: sameOrigin, body: JSON.stringify({language: 'fa'})});
  assert.equal(entry.status, 200, await entry.clone().text());

  const cleanup = app.get(DemoCleanup);
  await cleanup.onModuleDestroy();
  const released = visits.map(visit => visit.userId);
  const {rows: roster} = await db.pool.query<{user_id: string}>('SELECT user_id FROM demo_people WHERE visit_id=ANY($1::uuid[])', [released]);
  assert.equal(roster.length, visits.length * 4);
  await db.pool.query('UPDATE demo_visits SET idle_expires_at=statement_timestamp() WHERE user_id=ANY($1::uuid[])', [released]);
  let purged = 0;
  for (let count = await cleanup.purge(); count; count = await cleanup.purge()) purged += count;
  assert.equal(purged, visits.length);
  const {rows: [left]} = await db.pool.query<{projects: number; users: number; visits: number}>(`SELECT
    (SELECT count(*)::int FROM projects WHERE id=ANY($1::uuid[])) AS projects,
    (SELECT count(*)::int FROM users WHERE id=ANY($2::uuid[])) AS users,
    (SELECT count(*)::int FROM demo_visits) AS visits`, [visits.map(visit => visit.projectId), roster.map(row => row.user_id)]);
  assert.deepEqual(left, {projects: 0, users: 0, visits: 1});
});
