import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { createApp } from '../src/bootstrap';
import { tokenHash } from '../src/core';
import { migrate } from '../src/migrate';

test('upgrades the demo seed and seals pre-existing filesystem attachments on restart', async t => {
  const originalUrl = process.env.DATABASE_URL!;
  const base = new URL(originalUrl);
  assert.ok(base.pathname.endsWith('_test'));
  const control = new Pool({connectionString: originalUrl});
  const database = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  base.pathname = '/' + database;
  const pool = new Pool({connectionString: base.toString()});
  const storage = await mkdtemp(join(tmpdir(), 'legacy-attachments-'));
  const previousDirectory = process.env.ATTACHMENTS_DIR;
  const previousOrigin = process.env.APP_ORIGIN;
  t.after(async () => {
    await pool.end();
    await control.query('DROP DATABASE IF EXISTS ' + database + ' WITH (FORCE)');
    await control.end();
    await rm(storage, {recursive: true, force: true});
    process.env.DATABASE_URL = originalUrl;
    if (previousDirectory === undefined) delete process.env.ATTACHMENTS_DIR;
    else process.env.ATTACHMENTS_DIR = previousDirectory;
    if (previousOrigin === undefined) delete process.env.APP_ORIGIN;
    else process.env.APP_ORIGIN = previousOrigin;
  });
  await control.query('CREATE DATABASE ' + database);
  await migrate(pool, '2400');
  await promisify(execFile)(process.execPath, ['--import', 'tsx', join(__dirname, '../src/seed.ts')], {
    env: {...process.env, DATABASE_URL: base.toString(), DEMO_ADMIN_PASSWORD: 'legacy-test-admin-password',
      DEMO_USER_PASSWORD: 'legacy-test-user-password'},
  });
  const {rows: [legacy]} = await pool.query<{id: string; author_id: string}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,creator_id,assignee_id)
    SELECT p.id,1,t.id,s.id,r.id,'Архив накладных старого склада',p.lead_id,p.lead_id,p.lead_id
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    CROSS JOIN issue_priorities r WHERE p.key='MOB' AND r.is_default
    RETURNING id,author_id`);
  assert.ok(legacy);
  const token = randomBytes(32).toString('hex');
  await pool.query("INSERT INTO sessions(user_id,token_hash,expires_at) VALUES($1,$2,now()+interval '1 hour')",
    [legacy.author_id, tokenHash(token)]);
  const id = randomUUID();
  const payload = Buffer.from('Акт сверки сохранён в первой версии Трекера.\n'.repeat(12345));
  const name = 'Акт сверки старого склада.txt';
  await pool.query(`INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview)
    VALUES($1,$2,$3,$4,'application/octet-stream',$5,false)`, [id, legacy.id, legacy.author_id, name, payload.length]);
  await writeFile(join(storage, id), payload);
  const snapshot = async () => ({
    users: (await pool.query('SELECT id,email,name,sysadmin FROM users ORDER BY id')).rows,
    projects: (await pool.query('SELECT id,key,name FROM projects ORDER BY id')).rows,
    issues: (await pool.query('SELECT id,title,author_id,status_id,updated_at FROM issues ORDER BY id')).rows,
    files: (await pool.query('SELECT id,issue_id,name,size,created_at FROM issue_attachments ORDER BY id')).rows,
  });
  const before = await snapshot();
  assert.equal(before.users.length, 4);
  assert.equal(before.projects.length, 2);
  assert.equal(before.files.length, 1);
  await migrate(pool);
  assert.deepEqual(await snapshot(), before);
  const readCount = async () => (await pool.query('SELECT attachment_count FROM issues WHERE id=$1', [legacy.id])).rows[0];
  assert.deepEqual(await readCount(), {attachment_count: null});
  process.env.DATABASE_URL = base.toString();
  process.env.APP_ORIGIN = 'http://taskcup.test';
  process.env.ATTACHMENTS_DIR = storage;
  const app = await createApp();
  try {
    await app.listen(0, '127.0.0.1');
    const path = await app.getUrl() + '/api/issues/MOB-1/attachments/' + id;
    const download = async (range?: string) => fetch(path, {
      headers: {cookie: 'taskcup_session=' + token, ...(range ? {range} : {})},
    });
    const full = await download();
    assert.equal(full.status, 200);
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), payload);
    const deadline = performance.now() + 5000;
    while (performance.now() < deadline) {
      const {rows: [row]} = await pool.query('SELECT sealed FROM issue_attachments WHERE id=$1', [id]);
      if (row?.sealed && (await readdir(storage)).length === 1 && (await readCount())?.attachment_count === 1) break;
      await delay(25);
    }
    assert.deepEqual(await readdir(storage), [id + '.sealed']);
    assert.deepEqual(await readCount(), {attachment_count: 1});
    assert.equal((await readFile(join(storage, id + '.sealed'))).includes(payload.subarray(0, 128)), false);
    const range = await download('bytes=262130-262170');
    assert.equal(range.status, 206);
    assert.deepEqual(Buffer.from(await range.arrayBuffer()), payload.subarray(262130, 262171));
    const preview = await fetch(path + '/preview', {headers: {cookie: 'taskcup_session=' + token}});
    assert.equal(preview.status, 200);
    assert.match(preview.headers.get('content-type') ?? '', /^text\/plain/);
    assert.deepEqual(Buffer.from(await preview.arrayBuffer()), payload);
    assert.deepEqual(await snapshot(), before);
  } finally {
    await app.close();
  }
});
