import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Pool} from 'pg';
import {createApp} from '../src/bootstrap';
import {tokenHash} from '../src/core';
import {migrate} from '../src/migrate';
import {seed} from '../src/seed';
import {response} from './issues-fixture';

test('PWA migrations preserve the demo seed, a legacy issue and its authenticated session',async () => {
  const previous = process.env.DATABASE_URL;
  assert.ok(previous && new URL(previous).pathname.endsWith('_test'));
  const controller = new Pool({connectionString:previous});
  const database = 'taskcup_case_'+randomUUID().replaceAll('-','');
  const url = new URL(previous);
  url.pathname = '/'+database;
  const db = new Pool({connectionString:url.toString()});
  const variables = ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD'] as const;
  const originals = variables.map(name=>process.env[name]);
  const snapshot = () => db.query(`SELECT
    (SELECT jsonb_agg(jsonb_build_object('keyboard_shortcuts',true,'increased_contrast',false,
      'keyboard_shortcuts_set',false,'increased_contrast_set',false,
      'language_inherited',false,'language_preference',NULL,'regional_formats',NULL,'regional_formats_version',1
      ) || to_jsonb(u) ORDER BY id) FROM users u) AS people,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM projects p) AS projects,
    (SELECT jsonb_agg(jsonb_build_object('external_author',NULL) || to_jsonb(i) ORDER BY id) FROM issues i) AS issues,
    (SELECT jsonb_agg(to_jsonb(n) ORDER BY id) FROM notification_schemes n) AS schemes,
    (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sessions s) AS sessions`).then(result=>result.rows);
  try {
    for (const name of variables) process.env[name] = randomBytes(24).toString('base64url');
    await controller.query('CREATE DATABASE '+database);
    await migrate(db,'4150');
    await seed(db);
    const title = 'Согласовать перерыв в утренних рейсах';
    const {rows:[issue]} = await db.query<{id:string;author_id:string}>(`INSERT INTO issues(
        project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,$1,t.id,s.id,r.id,p.lead_id FROM projects p
      JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default
      WHERE p.key='MOB' RETURNING id,author_id`,[title]);
    assert.ok(issue);
    const token = randomBytes(32).toString('hex');
    await db.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
      VALUES($1,$2,now()+interval '1 day')`,[issue.author_id,tokenHash(token)]);
    const before = await snapshot();
    await migrate(db);
    assert.deepEqual(await snapshot(),before);
    assert.equal((await db.query('SELECT id FROM push_devices')).rowCount,0);
    process.env.DATABASE_URL = url.toString();
    const app = await createApp();
    try {
      await app.listen(0,'127.0.0.1');
      const base = await app.getUrl()+'/api';
      const headers = {cookie:'taskcup_session='+token};
      const lease = await response<{userId:string;issueIds:string[]}>(
        await fetch(base+'/pwa/offline-lease?issues='+issue.id,{headers}),200,
      );
      assert.equal(lease.userId,issue.author_id);
      assert.deepEqual(lease.issueIds,[issue.id]);
      assert.equal((await response<{title:string}>(await fetch(base+'/issues/MOB-1',{headers}),200)).title,title);
    } finally {
      await app.close();
    }
  } finally {
    process.env.DATABASE_URL = previous;
    for (const [index,name] of variables.entries()) {
      if (originals[index]===undefined) delete process.env[name];
      else process.env[name] = originals[index];
    }
    await db.end();
    try { await controller.query('DROP DATABASE IF EXISTS '+database); }
    finally { await controller.end(); }
  }
});
