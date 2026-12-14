import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

test('upgrades the demo seed with prior issue records and remote links intact', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const control = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const db = new Pool({connectionString: url.toString()});
  const snapshot = async () => {
    const projects = await db.query('SELECT id,key,name,lead_id FROM projects ORDER BY key');
    const issues = await db.query(`SELECT id,project_id,number,title,status_id,author_id,updated_at
      FROM issues ORDER BY project_id,number`);
    const remote = await db.query('SELECT id,issue_id,global_id,data FROM issue_remote_links ORDER BY id');
    return {projects: projects.rows, issues: issues.rows, remote: remote.rows};
  };
  try {
    await control.query('CREATE DATABASE ' + name);
    await migrate(db, '3999');
    await promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 35_000,
      env: {...process.env, DATABASE_URL: url.toString(), DEMO_ADMIN_PASSWORD: 'test-admin-password',
        DEMO_USER_PASSWORD: 'test-user-password'},
    });
    const {rows: [issue]} = await db.query<{id: string}>(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT p.id,181,t.id,s.id,r.id,'Проверка ворот перед разгрузкой',p.lead_id
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r
      WHERE p.key='MOB' AND r.is_default RETURNING id`);
    assert.ok(issue);
    const previous = {object: {url: 'https://wiki.example.test/old', title: 'Старый регламент'}};
    await db.query('INSERT INTO issue_remote_links(issue_id,global_id,data) VALUES($1,$2,$3::jsonb)',
      [issue.id, 'warehouse::rules', JSON.stringify(previous)]);
    const before = await snapshot();
    assert.ok(before.projects.length >= 2 && before.issues.length >= 1 && before.remote.length >= 1);
    await migrate(db, '4029');
    assert.deepEqual(await snapshot(), before);
    assert.equal((await db.query('SELECT FROM external_links')).rowCount, 0);
    assert.equal((await db.query(`SELECT FROM issues WHERE external_link_count<>0 OR linked_page_count<>0
      OR linked_design_count<>0`)).rowCount, 0);
    const figma = 'https://www.figma.com/design/Ab12Cd34Ef/Gates';
    const {rows: smart} = await db.query<{id: string}>(`INSERT INTO external_links(issue_id,url,title,kind,display,version)
      VALUES($1,$2,'Макет ворот','design','card',3),($1,$2,'Макет ворот, копия','design','url',1),
        ($1,'https://wiki.example.test/old','Старый регламент','page','inline',1) RETURNING id`, [issue.id, figma]);
    await db.query(`INSERT INTO external_links(project_id,url,title,kind,display)
      SELECT id,'https://wiki.example.test/mobile','Регламент мобильной команды','page','card' FROM projects WHERE key='MOB'`);
    const counts = () => db.query('SELECT external_link_count,linked_page_count,linked_design_count FROM issues WHERE id=$1', [issue.id]);
    assert.deepEqual((await counts()).rows, [{external_link_count: 3, linked_page_count: 1, linked_design_count: 2}]);
    await migrate(db);
    const permissions = await db.connect();
    try {
      await permissions.query("SET taskcup.ecosystem_permissions='on'");
      await permissions.query(`INSERT INTO permission_extension_rules(scheme_id,action,principals)
        SELECT p.permission_scheme_id, a.action, a.default_principals FROM projects p
        CROSS JOIN permission_extension_actions a WHERE p.key='MOB' AND (a.action LIKE 'links.%' OR a.action='peer-sync.view')
        ON CONFLICT (scheme_id,action) DO NOTHING`);
      const readGrants = async () => (await permissions.query<{action: string}>(`
        SELECT DISTINCT action FROM project_permission_rules
        WHERE action LIKE 'links.%' OR action='peer-sync.view' ORDER BY action`)).rows.map(({action}) => action);
      assert.deepEqual(await readGrants(), ['peer-sync.view']);
      await permissions.query("SET taskcup.link_permissions='on'");
      assert.deepEqual(await readGrants(), ['links.issue.manage','links.pages.manage','links.pages.view','peer-sync.view']);
      await permissions.query("RESET taskcup.link_permissions");
      assert.deepEqual(await readGrants(), ['peer-sync.view']);
    } finally {permissions.release(true);}
    assert.deepEqual((await counts()).rows, [{external_link_count: 3, linked_page_count: 1, linked_design_count: 2}]);
    const {rows: moved} = await db.query(`SELECT id,global_id AS "globalId",data,kind,display,version FROM issue_remote_links
      WHERE id=ANY($1::uuid[]) ORDER BY version DESC,display`, [smart.map(({id}) => id)]);
    assert.deepEqual(moved.map(({id: _id, globalId: _globalId, ...link}) => link), [
      {data: {object: {url: figma, title: 'Макет ворот'}}, kind: 'design', display: 'card', version: 3},
      {data: {object: {url: 'https://wiki.example.test/old', title: 'Старый регламент'}}, kind: 'page', display: 'inline', version: 1},
      {data: {object: {url: figma, title: 'Макет ворот, копия'}}, kind: 'design', display: 'url', version: 1},
    ]);
    // Two links of one issue to the same page cannot share a global ID: one of them keeps the URL.
    assert.deepEqual(moved.map(link => link.globalId).sort(), ['https://wiki.example.test/old', figma, null]);
    const {rows: pages} = await db.query('SELECT title,kind FROM external_links');
    assert.deepEqual(pages, [{title: 'Регламент мобильной команды', kind: 'page'}]);
    const {rows: remote} = await db.query('SELECT kind,display,version,counted FROM issue_remote_links WHERE id=$1', [before.remote[0]!.id]);
    assert.deepEqual(remote, [{kind: 'link', display: 'inline', version: 1, counted: false}]);
    // A remote link the counts never included is not subtracted from them.
    await db.query('DELETE FROM issue_remote_links WHERE id=$1', [before.remote[0]!.id]);
    assert.deepEqual((await counts()).rows, [{external_link_count: 3, linked_page_count: 1, linked_design_count: 2}]);
  } finally {
    await db.end();
    await control.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await control.end();
  }
});
