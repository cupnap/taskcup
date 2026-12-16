import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Pool } from 'pg';
import { createApp } from '../src/bootstrap';
import { tokenHash } from '../src/core';
import { migrate } from '../src/migrate';
import { seed } from '../src/seed';
import { response } from './issues-fixture';

const seedSnapshot = async (db: Pool) => {
  // Later packages add columns here. Compare the original values and check the new defaults separately.
  const {rows:[snapshot]} = await db.query(`SELECT
    (SELECT jsonb_agg(to_jsonb(u) - $1::text[] ORDER BY id) FROM users u WHERE email LIKE '%@taskcup.test') AS users,
    (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM projects p WHERE key IN ('MOB','OPS')) AS projects,
    (SELECT jsonb_agg(to_jsonb(m) ORDER BY project_id,user_id) FROM project_members m) AS memberships,
    (SELECT jsonb_agg(to_jsonb(i) - $2::text[] ORDER BY id) FROM issues i) AS issues,
    (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM api_tokens t) AS tokens`,[
    ['keyboard_shortcuts','increased_contrast','keyboard_shortcuts_set','increased_contrast_set',
      'regional_formats','regional_formats_version','language_inherited','language_preference'],
    ['form_count','open_form_count','submitted_form_count','locked_form_count',
      'external_link_count','linked_page_count','linked_design_count','security_scope_xid','external_author'],
  ]);
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
};

test('additive migration preserves the actual demo seed, existing issue and read token across two concurrent migrators', async () => {
  const originalUrl = process.env.DATABASE_URL;
  assert.ok(originalUrl && new URL(originalUrl).pathname.endsWith('_test'));
  const controller = new Pool({connectionString:originalUrl});
  const database = 'taskcup_case_'+randomUUID().replaceAll('-','');
  const url = new URL(originalUrl);
  url.pathname = '/'+database;
  const db = new Pool({connectionString:url.toString()});
  const variables = ['DEMO_ADMIN_PASSWORD','DEMO_USER_PASSWORD'] as const;
  const originals = variables.map(name=>process.env[name]);
  for (const name of variables) process.env[name] = randomBytes(24).toString('base64url');
  try {
    await controller.query('CREATE DATABASE '+database);
    await migrate(db,'3700');
    await seed(db);
    const title = 'Проверить журнал доставки перед обновлением';
    const {rows:[issue]} = await db.query<{id:string;author_id:string}>(`INSERT INTO issues(project_id,number,title,type_id,status_id,priority_id,author_id)
      SELECT p.id,1,$1,t.id,s.id,priority.id,u.id FROM projects p JOIN users u ON u.email='admin@taskcup.test'
      JOIN issue_types t ON t.project_id=p.id AND t.is_default JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      CROSS JOIN issue_priorities priority WHERE p.key='MOB' AND priority.is_default RETURNING id,author_id`,[title]);
    assert.ok(issue);
    const secret = 'trk_'+randomBytes(32).toString('base64url');
    await db.query(`INSERT INTO api_tokens(owner_id,token_hash,name,scopes,expires_at)
      VALUES($1,$2,'Существующий отчёт',ARRAY['read'],now()+interval '1 day')`,[issue.author_id,tokenHash(secret)]);
    const before = await seedSnapshot(db);
    await assert.rejects(db.query('SELECT id FROM observability_exports'),{code:'42P01'});
    await Promise.all([migrate(db),migrate(db)]);
    assert.equal(await seedSnapshot(db),before);
    const defaults = await db.query(`SELECT
      EXISTS (SELECT FROM users WHERE email LIKE '%@taskcup.test' AND
        (keyboard_shortcuts,increased_contrast,keyboard_shortcuts_set,increased_contrast_set)
          IS DISTINCT FROM (true,false,false,false)) AS "badPreferences",
      EXISTS (SELECT FROM users WHERE email LIKE '%@taskcup.test' AND
        (regional_formats,regional_formats_version,language_inherited,language_preference)
          IS DISTINCT FROM (NULL::jsonb,1,false,NULL::text)) AS "badRegionalFormats",
      EXISTS (SELECT FROM issues WHERE
        (form_count,open_form_count,submitted_form_count,locked_form_count) IS DISTINCT FROM
          (NULL::int,NULL::int,NULL::int,NULL::int)) AS "badFormCounts",
      EXISTS (SELECT FROM issues WHERE (external_link_count,linked_page_count,linked_design_count)
        IS DISTINCT FROM (0,0,0)) AS "badLinkCounts",
      EXISTS (SELECT FROM issues WHERE security_scope_xid IS NOT NULL) AS "badSecurityScope",
      EXISTS (SELECT FROM issues WHERE external_author IS NOT NULL) AS "badExternalAuthor"`);
    assert.deepEqual(defaults.rows,[{badPreferences:false,badRegionalFormats:false,badFormCounts:false,badLinkCounts:false,badSecurityScope:false,
      badExternalAuthor:false}]);
    const migration = await db.query('SELECT count(*)::int AS count FROM observability_exports');
    assert.deepEqual(migration.rows,[{count:0}]);

    process.env.DATABASE_URL = url.toString();
    const app = await createApp();
    try {
      await app.listen(0,'127.0.0.1');
      const res = await fetch(await app.getUrl()+'/api/issues/MOB-1',{headers:{authorization:'Bearer '+secret}});
      const saved = await response<{id:string;title:string}>(res,200);
      assert.deepEqual({id:saved.id,title:saved.title},{id:issue.id,title});
    } finally {
      await app.close();
    }
  } finally {
    process.env.DATABASE_URL = originalUrl;
    for (const [index,name] of variables.entries()) {
      if (originals[index] === undefined) delete process.env[name];
      else process.env[name] = originals[index];
    }
    await db.end();
    try { await controller.query('DROP DATABASE IF EXISTS '+database); }
    finally { await controller.end(); }
  }
});

test('legacy BI job migration expires unmaterialized files and restarts unfinished snapshots', async () => {
  const originalUrl = process.env.DATABASE_URL;
  assert.ok(originalUrl && new URL(originalUrl).pathname.endsWith('_test'));
  const controller = new Pool({connectionString:originalUrl});
  const database = 'taskcup_case_'+randomUUID().replaceAll('-','');
  const url = new URL(originalUrl);
  url.pathname = '/'+database;
  const db = new Pool({connectionString:url.toString()});
  try {
    await controller.query('CREATE DATABASE '+database);
    await migrate(db,'3714');
    const {rows:[owner]} = await db.query<{id:string}>(
      'INSERT INTO users(name,email) VALUES($1,$2) RETURNING id',['Ольга Михайлова','export.owner@example.test']);
    const cursor = randomUUID();
    const {rows:jobs} = await db.query<{id:string;state:string;rowCount:number}>(`
      INSERT INTO observability_exports(owner_id,project_ids,scheduled_at,started_at,finished_at,state,cursor,row_count,attempts,lease_until)
      SELECT $1,'{}',now(),now(),CASE WHEN state='completed' THEN now() END,state,
        CASE WHEN row_count>0 THEN $2::uuid END,row_count,CASE WHEN state='running' THEN 2 ELSE 0 END,
        CASE WHEN state='running' THEN now()+interval '30 seconds' END
      FROM (VALUES ('completed',1),('completed',0),('running',1)) legacy(state,row_count)
      RETURNING id,state,row_count::int AS "rowCount"`,[owner!.id,cursor]);
    await db.query(`INSERT INTO observability_export_issues(export_id,issue_id)
      SELECT id,$2 FROM unnest($1::uuid[]) id`,[jobs.filter(job=>job.rowCount>0).map(job=>job.id),cursor]);

    await migrate(db);
    const read = async (state:string,rowCount:number) => {
      const job = jobs.find(job=>job.state===state && job.rowCount===rowCount);
      assert.ok(job);
      const {rows:[migrated]} = await db.query(`SELECT state,failure,cursor,row_count::int AS "rowCount",attempts,lease_until AS "lease"
        FROM observability_exports WHERE id=$1`,[job.id]);
      return migrated;
    };
    assert.deepEqual(await read('completed',1),{state:'failed',failure:'processing',cursor,rowCount:1,attempts:0,lease:null});
    assert.deepEqual(await read('completed',0),{state:'completed',failure:null,cursor:null,rowCount:0,attempts:0,lease:null});
    assert.deepEqual(await read('running',1),{state:'running',failure:null,cursor:null,rowCount:0,attempts:0,lease:null});
  } finally {
    await db.end();
    try { await controller.query('DROP DATABASE IF EXISTS '+database); }
    finally { await controller.end(); }
  }
});
