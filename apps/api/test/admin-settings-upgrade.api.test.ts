import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {resolve} from 'node:path';
import {test} from 'node:test';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {settleBackfills} from '../src/core/backfills';
import '../src/generated/features';
import {migrate} from '../src/migrate';

const exec = promisify(execFile);

test('the legacy demo seed and existing issue and profile data survive the site settings migration', async t => {
  const original = new URL(process.env.DATABASE_URL!);
  assert.ok(original.pathname.endsWith('_test'));
  const name = 'taskcup_site_upgrade_' + randomUUID().replaceAll('-', '');
  const url = new URL(original);
  url.pathname = '/' + name;
  const admin = new Pool({connectionString: original.href});
  t.after(() => admin.end());
  await admin.query('CREATE DATABASE ' + name);
  const pool = new Pool({connectionString: url.href});
  t.after(async () => {
    await pool.end();
    const cleanup = new Pool({connectionString: original.href});
    try {
      await cleanup.query('DROP DATABASE ' + name + ' WITH (FORCE)');
    } finally {
      await cleanup.end();
    }
  });

  await migrate(pool, '1000');
  const seed = () => exec(process.execPath, ['--import', 'tsx', resolve(__dirname, '../src/seed.ts')], {env: {
    ...process.env, DATABASE_URL: url.href,
    DEMO_ADMIN_PASSWORD: randomUUID(), DEMO_USER_PASSWORD: randomUUID(),
  }});
  await seed();
  await pool.query(`
    INSERT INTO issues(project_id,number,type_id,status_id,author_id,priority_id,title)
    SELECT p.id,1,t.id,s.id,p.lead_id,r.id,'Уточнить график ночной смены'
    FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
    JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
    JOIN issue_priorities r ON r.is_default WHERE p.key='MOB'`);
  await migrate(pool, '3604');
  await pool.query("UPDATE issues SET workflow_resolution='done'");
  const legacyBanner = {audience:'everyone',message:'График обслуживания до обновления системы'};
  const legacyWelcome = {title:'Первая смена',message:'Откройте памятку по складу'};
  await pool.query(`UPDATE admin_site_settings SET onboarding_version=1,settings=settings || $1::jsonb`,
    [JSON.stringify({banner:legacyBanner,onboarding:legacyWelcome})]);
  await pool.query("UPDATE users SET language='en',time_zone='Asia/Tokyo' WHERE email='maria@taskcup.test'");
  const snapshot = async () => (await pool.query<{accounts: unknown[]; projects: unknown[]; issues: unknown[]}>(`
    SELECT
      (SELECT jsonb_agg(jsonb_build_array(id,email,name,language,theme,time_zone) ORDER BY email) FROM users) AS accounts,
      (SELECT jsonb_agg(jsonb_build_array(id,key,name,lead_id) ORDER BY key) FROM projects) AS projects,
      (SELECT jsonb_agg(jsonb_build_array(id,project_id,number,type_id,status_id,title,assignee_id) ORDER BY project_id,number)
       FROM issues) AS issues`)).rows[0]!;
  const before = await snapshot();
  assert.equal(before.accounts.length, 4);
  assert.equal(before.projects.length, 2);
  assert.ok(before.issues.length > 0);

  await migrate(pool);
  await seed();
  assert.deepEqual(await snapshot(), before);
  await settleBackfills(pool);
  const projectIssueColumns = 'id,project_id,type_id,author_id,assignee_id,security_level_id,created_at,deleted_at,' +
    'archived_at,number,parent_id,team_id,resolution_id';
  const checkIssueProjection = async () => {
    const compactIssues = await pool.query('SELECT ' + projectIssueColumns + ' FROM query_document_issue_rows ORDER BY id');
    const legacyIssues = await pool.query('SELECT ' + projectIssueColumns + ' FROM issues ORDER BY id');
    assert.deepEqual(compactIssues.rows, legacyIssues.rows);
  };
  await checkIssueProjection();
  await pool.query("UPDATE issues SET workflow_resolution='duplicate'");
  await checkIssueProjection();
  const {rows: [settings]} = await pool.query(`
    SELECT version,admin_site_setting_text('name') AS name,admin_site_setting_text('language') AS language,
      admin_site_setting_text('timeZone') AS "timeZone",admin_site_setting('features') AS features,
      admin_site_setting('banner') AS banner,banner_version AS "bannerRevision",admin_site_setting('onboarding') AS onboarding
    FROM admin_site_settings`);
  assert.deepEqual(settings, {version:1,name:'Taskcup',language:'ru',timeZone:'UTC',banner:legacyBanner,bannerRevision:1,onboarding:legacyWelcome,features:{
    voting:true,watching:true,unassigned:true,subtasks:true,links:true,attachments:true,
  }});
  const {rows: issueLabels} = await pool.query(`SELECT c.name AS type,s.name AS status,r.name AS priority FROM issues i
    JOIN issue_types t ON t.id=i.type_id JOIN issue_type_catalogue c ON c.id=t.catalogue_id
    JOIN issue_statuses s ON s.id=i.status_id JOIN issue_priorities r ON r.id=i.priority_id`);
  assert.deepEqual(issueLabels, [{type:'Задача',status:'К выполнению',priority:'Средний'}]);
  const {rows: existing} = await pool.query('SELECT site_onboarding_seen FROM users WHERE site_onboarding_seen IS NOT NULL');
  assert.deepEqual(existing, []);
  const {rows: [regional]} = await pool.query(`
    SELECT admin_site_setting('regionalFormats') AS formats,
      (SELECT bool_and(to_jsonb(users)->>'regional_formats' IS NULL
        AND to_jsonb(users)->>'regional_formats_version' = '1') FROM users) AS inherited
  `);
  assert.deepEqual(regional, {
    formats: {dateFormat:'locale', hourCycle:'locale', firstDayOfWeek:'locale'},
    inherited: true,
  });
});
