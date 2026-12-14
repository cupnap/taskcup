import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { Pool } from 'pg';
import { systemDashboardId } from '@taskcup/shared';
import { settleBackfills } from '../src/core/backfills';
import { migrate } from '../src/migrate';
import { seedPerfIssues } from '../src/seed-perf';
import '../src/generated/features';

test('dashboard migrations preserve a seeded shared layout and backfill the latest live issue dates', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  assert.ok(url.pathname.endsWith('_test'));
  const admin = new Pool({connectionString: url.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  url.pathname = '/' + name;
  const pool = new Pool({connectionString: url.toString()});
  try {
    await admin.query('CREATE DATABASE ' + name);
    await migrate(pool, '3050');
    await promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 20_000,
      env: {...process.env, DATABASE_URL: url.toString(),
        DEMO_ADMIN_PASSWORD: 'test-dashboard-admin-password', DEMO_USER_PASSWORD: 'test-dashboard-user-password'},
    });
    await seedPerfIssues(pool, 'DATES', 3, {analyze: false});
    const sample = {id: randomUUID(), column: 1, kind: 'results', fields: ['key', 'title'], source: {kind: 'tql', q: 'project = OPS'}};
    const {rows: [legacy]} = await pool.query<{id: string}>(
      `WITH saved AS (
        INSERT INTO dashboards(owner_id,name,share_kind,project_id,columns,widgets,version)
        SELECT p.lead_id,'Сводка · внутренние сервисы','project',p.id,2,$1,11 FROM projects p WHERE p.key='OPS'
        RETURNING id
      ) INSERT INTO dashboard_defaults(user_id,dashboard_id) SELECT u.id,saved.id FROM users u CROSS JOIN saved
        WHERE email='maria@taskcup.test' RETURNING dashboard_id AS id`, [JSON.stringify([sample])],
    );
    const snapshot = async () => (await pool.query(
      `SELECT u.email,p.key,d.name,d.version,d.widgets,d.columns,d.share_kind
       FROM dashboard_defaults pref JOIN users u ON u.id=pref.user_id JOIN dashboards d ON d.id=pref.dashboard_id
       JOIN projects p ON d.project_id=p.id WHERE d.id=$1`, [legacy!.id],
    )).rows;
    const before = await snapshot();
    assert.deepEqual(before, [{email: 'maria@taskcup.test', key: 'OPS', name: 'Сводка · внутренние сервисы',
      version: 11, widgets: [sample], columns: 2, share_kind: 'project'}]);
    type UpdatedDay = {issue_id: string; project_id: string; day: string};
    const updatedDays = async () => (await pool.query<UpdatedDay>(
      `SELECT id AS issue_id,project_id,((updated_at AT TIME ZONE 'UTC')::date)::text AS day
       FROM issues WHERE deleted_at IS NULL AND archived_at IS NULL ORDER BY id`,
    )).rows;
    const earlierDays = await updatedDays();
    assert.ok(earlierDays.length > 2);
    const validated = async () => (await pool.query<{validated: boolean}>(
      "SELECT convalidated AS validated FROM pg_constraint WHERE conrelid='dashboards'::regclass AND conname='dashboards_system_owner'",
    )).rows[0]?.validated;
    await migrate(pool, '3052');
    assert.equal(await validated(), false);
    const savedCalendar = {id: randomUUID(), column: 0, kind: 'calendar', dateField: 'updated', includeVersions: false, source: sample.source};
    const {rows: [previous]} = await pool.query<{id: string}>(
      `INSERT INTO dashboards(owner_id,name,widgets,version)
       SELECT id,'Календарь до обновления формата',$1,9 FROM users WHERE email='maria@taskcup.test' RETURNING id`,
      [JSON.stringify([savedCalendar])],
    );
    await migrate(pool);
    assert.equal(await validated(), true);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual((await pool.query('SELECT id,owner_id,share_kind FROM dashboards WHERE owner_id IS NULL')).rows,
      [{id: systemDashboardId, owner_id: null, share_kind: 'all'}]);
    const normalized = await pool.query(`SELECT widgets AS legacy, dashboard_read_widgets(widgets,widget_extensions) AS widgets,version
      FROM dashboards WHERE id=$1`, [previous!.id]);
    assert.deepEqual(normalized.rows, [{legacy: [{id: savedCalendar.id, column: 0, kind: 'results', fields: ['key'],
      source: {kind: 'tql', q: 'key IS EMPTY'}}], widgets: [savedCalendar], version: 9}]);
    const {rows: [calendar]} = await pool.query<{complete: boolean}>(
      "SELECT completed_at IS NOT NULL AS complete FROM core_backfills WHERE name='dashboard.calendar_updates'",
    );
    assert.equal(calendar?.complete, false);
    const [edited, archived] = earlierDays;
    await pool.query("UPDATE issues SET updated_at=updated_at+interval '48 hours' WHERE id=$1", [edited!.issue_id]);
    await pool.query('UPDATE issues SET archived_at=now() WHERE id=$1', [archived!.issue_id]);
    await settleBackfills(pool);
    const currentDays = (await pool.query<UpdatedDay>(
      'SELECT issue_id,project_id,utc_day::text AS day FROM dashboard_calendar_updates ORDER BY issue_id',
    )).rows;
    assert.deepEqual(currentDays, await updatedDays());
    const untouched = (row: UpdatedDay) => row.issue_id !== edited!.issue_id && row.issue_id !== archived!.issue_id;
    assert.deepEqual(currentDays.filter(untouched), earlierDays.filter(untouched));
    assert.notEqual(currentDays.find(row => row.issue_id === edited!.issue_id)?.day, edited!.day);
    assert.ok(!currentDays.some(row => row.issue_id === archived!.issue_id));
  } finally {
    await pool.end();
    await admin.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await admin.end();
  }
});
