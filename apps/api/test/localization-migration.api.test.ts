import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Board, Page, WorkflowState} from '@taskcup/shared';
import type {Pool} from 'pg';
import {tokenHash} from '../src/core';
import {seed} from '../src/seed';
import {configureSeedPasswords, createTestServer} from './harness';
import {issueFixture, response} from './issues-fixture';

async function snapshot(pool: Pool) {
  const users = await pool.query(`SELECT id,name,language,language_preference,language_inherited,regional_formats
    FROM users ORDER BY id`);
  const projects = await pool.query('SELECT id,key,name,lead_id FROM projects ORDER BY id');
  const issues = await pool.query('SELECT id,project_id,number,title,status_id FROM issues ORDER BY id');
  const packs = await pool.query('SELECT locale,messages FROM localization_language_packs ORDER BY locale');
  return {users: users.rows, projects: projects.rows, issues: issues.rows, packs: packs.rows};
}

test('regional migrations preserve the original seed, explicit languages and an existing installed pack', async t => {
  configureSeedPasswords(t);
  let before: Awaited<ReturnType<typeof snapshot>> | undefined;
  const messages = {'workspace.projects': 'Dossiers du port'};
  const f = await createTestServer(undefined, undefined, '4252', async legacy => {
    await seed(legacy);
    await legacy.query("UPDATE users SET language='fr' WHERE email='maria@taskcup.test'");
    await legacy.query("UPDATE admin_site_settings SET version=4 WHERE singleton");
    await legacy.query("INSERT INTO localization_language_packs (locale,messages) VALUES ('fr',$1)", [messages]);
    before = await snapshot(legacy);
    assert.ok(before.users.some(user => user.language_preference === 'fr' && user.language === 'ru'));
    assert.ok(before.projects.length > 0);
  });
  t.after(() => f.close());
  assert.deepEqual(await snapshot(f.db.pool), before);
  const {rows: [history]} = await f.db.pool.query(
    "SELECT revision,messages,changed_keys FROM localization_language_pack_history WHERE locale='fr'");
  assert.deepEqual(history, {revision: 4, messages, changed_keys: ['workspace.projects']});
  const {rows: [account]} = await f.db.pool.query(
    "INSERT INTO users(name,email) VALUES('Новый диспетчер','language-migration@example.test') RETURNING language,language_inherited");
  assert.deepEqual(account, {language: 'ru', language_inherited: true});
});

test('upgrading converts null preferences and keeps explicit preferences pinned', async t => {
  configureSeedPasswords(t);
  const f = await createTestServer(undefined, undefined, '4271', async legacy => {
    await seed(legacy);
    // Recreate stored values from the previously deployed migrations.
    await legacy.query('ALTER TABLE users DROP CONSTRAINT users_language_check');
    await legacy.query("ALTER TABLE users ADD CONSTRAINT users_language_check CHECK (language IN ('ru','en','fr','und'))");
    await legacy.query('ALTER TABLE users ALTER COLUMN language DROP NOT NULL');
    await legacy.query('ALTER TABLE users DISABLE TRIGGER localization_user_language');
    await legacy.query("UPDATE users SET language='fr',language_inherited=false WHERE email='maria@taskcup.test'");
    await legacy.query("UPDATE users SET language='und',language_inherited=true WHERE email='admin@taskcup.test'");
    await legacy.query("UPDATE users SET language=NULL,language_inherited=false WHERE email='oleg@taskcup.test'");
    await legacy.query('ALTER TABLE users ENABLE TRIGGER localization_user_language');
    assert.equal((await legacy.query("SELECT language FROM users WHERE email='oleg@taskcup.test'")).rows[0]?.language, null);
  });
  t.after(() => f.close());
  await f.db.pool.query(`UPDATE admin_site_settings SET settings=settings || '{"language":"de"}' WHERE singleton`);
  const {rows} = await f.db.pool.query(`
    SELECT email,language,language_inherited,
      localization_user_language(coalesce(language_preference,language),language_inherited) AS effective
    FROM users WHERE email IN ('admin@taskcup.test','maria@taskcup.test','oleg@taskcup.test') ORDER BY email`);
  assert.deepEqual(rows, [
    {email:'admin@taskcup.test',language:'ru',language_inherited:true,effective:'de'},
    {email:'maria@taskcup.test',language:'ru',language_inherited:false,effective:'fr'},
    {email:'oleg@taskcup.test',language:'ru',language_inherited:true,effective:'de'},
  ]);
  await f.db.pool.query("UPDATE users SET language='en' WHERE email='oleg@taskcup.test'");
  const updated = await f.db.pool.query("SELECT language,language_inherited FROM users WHERE email='oleg@taskcup.test'");
  assert.deepEqual(updated.rows, [{language:'en',language_inherited:false}]);
});

async function checkLegacyStockLabels(t: TestContext, beforeMigration: '4261' | '4263') {
  configureSeedPasswords(t);
  const session = randomBytes(32).toString('hex');
  type References = {id: string; project_id: string; type_id: string; priority_id: string; status_id: string};
  let original!: References;
  const refs = await createTestServer(undefined, undefined, beforeMigration, async legacy => {
    await seed(legacy);
    const {rows: [issue]} = await legacy.query<References>(
      `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
       SELECT p.id,1,t.id,s.id,r.id,'Проверить пломбы до выгрузки',p.lead_id
       FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
       JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
       JOIN project_issue_priorities r ON r.project_id=p.id AND r.is_default WHERE p.key='OPS'
       RETURNING id,project_id,type_id,priority_id,status_id`);
    original = issue!;
    const {project_id, type_id, priority_id, status_id} = original;
    await legacy.query(`UPDATE issue_type_catalogue c SET name='Проверка партии',
      translations=c.translations || '{"de":{"name":"Wareneingang prüfen"},"ja":{"name":"タスク","description":"荷札と照合"}}'
      FROM issue_types t WHERE t.id=$1 AND c.id=t.catalogue_id`, [type_id]);
    await legacy.query("UPDATE issue_types SET name='Проверка партии' WHERE id=$1", [type_id]);
    await legacy.query(`UPDATE issue_priorities SET name='Срочно к терминалу',
      translations=translations || '{"de":{"name":"Spezialfracht"}}' WHERE id=$1`, [priority_id]);
    await legacy.query(`INSERT INTO workflow_retired_statuses(id,project_id,name,translations)
      SELECT id,project_id,name,translations FROM issue_statuses WHERE id=$1`, [status_id]);
    await legacy.query(`UPDATE issue_statuses SET name='Ожидает досмотра',
      translations=translations || '{"fr":{"name":"Inspection à quai"}}' WHERE id=$1`, [status_id]);
    await legacy.query(`UPDATE workflow_schemes w SET live=jsonb_set(w.live,'{statuses}',(
      SELECT jsonb_agg(CASE WHEN e.status->>'id'=s.id::text THEN
        e.status || jsonb_build_object('name',s.name,'translations',s.translations) ELSE e.status END ORDER BY e.ordinal)
      FROM jsonb_array_elements(w.live->'statuses') WITH ORDINALITY e(status,ordinal)
    )) FROM issue_statuses s WHERE s.id=$1 AND w.project_id=s.project_id`, [status_id]);
    await legacy.query(`UPDATE board_columns c
      SET name=(ARRAY['Ожидание судна','Сверка груза','Принято'])[position+1],stock_status_category=NULL
      FROM boards b WHERE c.board_id=b.id AND b.project_id=$1`, [project_id]);
    if (beforeMigration === '4263')
      await legacy.query('UPDATE boards SET stock_name=false WHERE project_id=$1', [project_id]);
    await legacy.query("INSERT INTO boards(project_id,name,kind) VALUES($1,'Ночная смена','scrum')", [project_id]);
    await legacy.query("UPDATE users SET language='de' WHERE id=(SELECT lead_id FROM projects WHERE id=$1)", [project_id]);
    await legacy.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
      SELECT lead_id,$2,now()+interval '1 day' FROM projects WHERE id=$1`, [project_id, tokenHash(session)]);
  });
  t.after(() => refs.close());
  await t.test('stale type and priority names are removed even where one locale overrides the stock bundle', async () => {
    const {rows: [current]} = await refs.db.pool.query(`
      SELECT i.id,i.project_id,i.type_id,i.priority_id,i.status_id,
        localization_constant_value(c.translations,'ja','name',t.name) AS type,
        localization_constant_value(p.translations,'ja','name',p.name) AS priority,
        localization_constant_value(s.translations,'de','name',s.name) AS status,
        c.translations->'de'->>'name' AS german_type,p.translations->'de'->>'name' AS german_priority,
        c.translations->'ja'->>'description' AS japanese_description
      FROM issues i JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
      JOIN issue_priorities p ON p.id=i.priority_id JOIN issue_statuses s ON s.id=i.status_id WHERE i.id=$1`, [original.id]);
    assert.deepEqual(current, {
      ...original, type: 'Проверка партии', priority: 'Срочно к терминалу', status: 'Ожидает досмотра',
      german_type: 'Wareneingang prüfen', german_priority: 'Spezialfracht', japanese_description: '荷札と照合',
    });
    const {rows: [workflow]} = await refs.db.pool.query<{live: WorkflowState['live']}>(
      'SELECT live FROM workflow_schemes WHERE project_id=$1', [original.project_id]);
    const renamed = workflow!.live.statuses.find(status => status.id === original.status_id);
    assert.deepEqual(renamed?.translations, {fr: {name: 'Inspection à quai'}});
  });
  await t.test('the original default board keeps its localized title after all columns were renamed', async () => {
    const {items} = await response<Page<Board>>(await fetch(refs.base + '/projects/' + original.project_id + '/boards', {
      headers: {cookie: 'taskcup_session=' + session},
    }), 200);
    assert.deepEqual(items.map(board => board.name).sort(), ['Standardboard', 'Ночная смена']);
  });
}

test('a seeded instance with stale stock translations and a reconfigured default board upgrades intact',
  t => checkLegacyStockLabels(t, '4261'));
test('already migrated catalogues and boards receive the same forward repair',
  t => checkLegacyStockLabels(t, '4263'));

test('fresh scrum and business boards keep stock labels and their own status grouping', async t => {
  const f = await issueFixture(t);
  const business = await f.project('PORT');
  await f.db.pool.query('DELETE FROM boards WHERE project_id=$1', [business.id]);
  const {rows: [inspection]} = await f.db.pool.query<{id: string}>(`
    INSERT INTO issue_statuses (project_id,name,category,position,translations)
    VALUES ($1,'Сверка пломб','in_progress',3,'{"de":{"name":"Plombenprüfung"}}') RETURNING id`, [business.id]);
  await f.db.pool.query("SELECT init_project_board($1::uuid,'business')", [business.id]);
  await response(await f.request(f.admin, '/profile', 'PATCH', {
    name: 'Lea Schmidt', language: 'de', theme: 'dark',
  }), 200);

  async function provisionedBoard(project: string) {
    const {items} = await response<Page<Board>>(await f.request(f.admin, `/projects/${project}/boards`), 200);
    assert.equal(items.length, 1);
    return response<Board>(await f.request(f.admin, '/boards/' + items[0]!.id), 200);
  }
  const scrumBoard = await provisionedBoard(f.main.id);
  assert.equal(scrumBoard.kind, 'scrum');
  assert.equal(scrumBoard.name, 'Standardboard');
  assert.deepEqual(scrumBoard.columns.map(column => column.name), ['Zu erledigen', 'In Bearbeitung', 'Erledigt']);

  const businessBoard = await provisionedBoard(business.id);
  assert.equal(businessBoard.kind, 'business');
  assert.equal(businessBoard.name, 'Standardboard');
  assert.equal(businessBoard.columns.length, 4);
  assert.deepEqual(businessBoard.columns.map(column => [column.name, column.statusIds]),
    businessBoard.statuses.map(status => [status.name, [status.id]]));
  assert.ok(businessBoard.columns.some(column => column.name === 'Plombenprüfung' && column.statusIds[0] === inspection!.id));
});
