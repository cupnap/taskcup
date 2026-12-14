import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {promisify} from 'node:util';
import {Pool} from 'pg';
import {migrate} from '../src/migrate';

test('calendar indexes allow concurrent issue writes and preserve the existing demo workspace', async () => {
  const root = new URL(process.env.DATABASE_URL!);
  assert.ok(root.pathname.endsWith('_test'));
  const control = new Pool({connectionString: root.toString()});
  const name = 'taskcup_case_' + randomUUID().replaceAll('-', '');
  root.pathname = '/' + name;
  const db = new Pool({connectionString: root.toString()});
  const snapshot = async () => (await db.query(`
    SELECT p.key,i.id,i.number,i.title,i.start_date::text,i.due_date::text,i.updated_at,i.xmin::text AS revision
    FROM projects p LEFT JOIN issues i ON i.project_id=p.id ORDER BY p.key,i.number
  `)).rows;
  try {
    await control.query('CREATE DATABASE ' + name);
    await migrate(db, '2851');
    await promisify(execFile)('pnpm', ['run', 'seed'], {
      cwd: join(__dirname, '..'), timeout: 30_000,
      env: {...process.env, DATABASE_URL: root.toString(), DEMO_ADMIN_PASSWORD: 'Пароль-администратора',
        DEMO_USER_PASSWORD: 'Пароль-команды'},
    });
    await db.query(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,start_date,due_date)
      SELECT p.id,entry.number,t.id,s.id,r.id,entry.title,p.lead_id,entry.start_date,entry.due_date
      FROM projects p JOIN issue_types t ON t.project_id=p.id AND t.is_default
      JOIN issue_statuses s ON s.project_id=p.id AND s.is_default
      JOIN project_issue_priorities r ON r.project_id=p.id AND r.position=1
      CROSS JOIN (VALUES (1,'Обновить инструкции по отгрузке',NULL::date,NULL::date),
        (2,'Сверить накладные задним числом',DATE '2027-02-12',DATE '2027-02-10')) entry(number,title,start_date,due_date)
      WHERE p.key='MOB'`);
    const before = await snapshot();
    assert.equal(before.filter(row => row.number !== null).length, 2);
    await migrate(db, '2861');
    for (const [index, before] of [
      ['views_calendar_range', '2862'],
      ['views_calendar_unscheduled', '2863'],
      ['views_calendar_chronology', '2864'],
    ] as const) {
      const writer = await db.connect();
      const incoming = await db.connect();
      await writer.query('BEGIN');
      await writer.query('LOCK TABLE issues IN ROW EXCLUSIVE MODE');
      const building = migrate(db, before);
      try {
        const deadline = performance.now() + 5000;
        let locks: {mode: string; granted: boolean}[] = [];
        while (performance.now() < deadline && !locks.length) {
          ({rows: locks} = await incoming.query(`SELECT l.mode,l.granted FROM pg_locks l
            JOIN pg_stat_activity a ON a.pid=l.pid
            WHERE a.datname=current_database() AND a.pid<>pg_backend_pid()
            AND a.query LIKE $1 AND l.relation='issues'::regclass`,
          ['CREATE INDEX%' + index + ' ON issues%']));
          if (!locks.length) await delay(20);
        }
        assert.ok(locks.some(lock => lock.mode === 'ShareUpdateExclusiveLock' && lock.granted), JSON.stringify({index, locks}));
        await incoming.query("SET lock_timeout='250ms'");
        await incoming.query("UPDATE issues SET title='Запись во время миграции' WHERE number < 0");
      } finally {
        incoming.release(true);
        await writer.query('ROLLBACK');
        writer.release();
        await building;
      }
    }
    await db.query("DELETE FROM taskcup_migrations WHERE name ~ '^286[123]_views_calendar_'");
    await migrate(db, '2864'); // An installation that ran the old migration already has these same index names.
    assert.equal((await db.query(`SELECT 1 FROM pg_index
      WHERE indexrelid IN ('views_calendar_range'::regclass,'views_calendar_unscheduled'::regclass,
        'views_calendar_chronology'::regclass) AND indisvalid`)).rowCount, 3);
    assert.deepEqual(await snapshot(), before);
    const {rows: [row]} = await db.query<{span: string}>(`
      SELECT daterange(LEAST(start_date,due_date),due_date,'[]')::text AS span FROM issues WHERE number=2
    `);
    assert.equal(row?.span, '[2027-02-10,2027-02-11)');
  } finally {
    await db.end();
    await control.query('DROP DATABASE IF EXISTS ' + name + ' WITH (FORCE)');
    await control.end();
  }
});
