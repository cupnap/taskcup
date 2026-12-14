import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import type { Issue } from '@taskcup/shared';
import { forgetCompletedBackfills } from '../src/core/backfill-readiness';
import { Backfills } from '../src/core/backfills';
import { checklistSummaryBackfill, legacySearchBackfills } from '../src/modules/query/document-backfill';
import { migrate } from '../src/migrate';
import { createAppWithPausedBackfills, drainBackfills } from './backfill-fixture';
import { derivedMigrations, revertDerivedColumns } from './issues-derived-migrations';
import { issueFixture, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const day = 86_400_000;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const text = (value: string) => ({type: 'text', text: value});
const due = (days: number) => ({type: 'date', attrs: {timestamp: String(Date.now() + days * day)}});
const task = (localId: string, state: 'TODO' | 'DONE', ...content: unknown[]) => ({type: 'taskItem', attrs: {localId, state}, content});
const checklist = (...items: unknown[]) => ({type: 'taskList', content: items});

// Issues as users wrote them before the summary columns existed, next to legacy Markdown.
async function workspace(f: Fixture) {
  const create = async (title: string, description?: unknown) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', description === undefined ? {title} : {title, description}), 201);
  return [
    await create('Приёмка фуры А123ВС из Подольска', doc(checklist(
      task('seal', 'DONE', text('Проверить пломбы до '), due(-3)), task('count', 'TODO', text('Пересчитать паллеты до '), due(2)),
      task('sign', 'TODO', text('Подписать акт приёмки'))))),
    await create('Отгрузка закрыта', doc(checklist(task('keys', 'DONE', text('Сдать ключи от склада'))))),
    await create('Просроченная сверка остатков', doc(checklist(task('stock', 'TODO', text('Сверить остатки до '), due(-6))))),
    await create('Описание в Markdown', '- [ ] заказать плёнку\n- [x] вызвать погрузчик'),
    await create('Без описания'),
  ];
}

const queries = ['checklist = open', 'checklist = done', 'checklist = none', 'checklistProgress >= 33 ORDER BY checklistProgress DESC',
  'checklistProgress = 0', 'checklistDue < now() ORDER BY checklistDue', 'checklistDue IS NOT EMPTY ORDER BY checklistDue DESC'];

async function results(f: Fixture) {
  const found: Record<string, string[]> = {};
  for (const q of queries) {
    const page = await response<{items: {key: string}[]}>(await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 200);
    found[q] = page.items.map(({key}) => key);
  }
  return found;
}

test('migrations 1552-1558 backfill checklist summaries of existing issues only and keep checklist search results', async (t) => {
  const schema = await readFile(join(__dirname, '../migrations/issues', derivedMigrations[0]!), 'utf8');
  const [columns] = schema.match(/ALTER TABLE issues ADD COLUMN checklist_[^;]+;/g) ?? [];
  assert.equal(columns, 'ALTER TABLE issues ADD COLUMN checklist_progress smallint, ADD COLUMN checklist_due date;');
  assert.doesNotMatch(schema.replace(/\$\$[\s\S]*\$\$/, ''), /\bUPDATE\b|refresh_issue_checklist_summary\(ARRAY/);
  const f = await issueFixture(t, createAppWithPausedBackfills);
  const issues = await workspace(f);
  const before = await results(f);
  assert.deepEqual(before['checklistProgress >= 33 ORDER BY checklistProgress DESC'], [issues[1]!.key, issues[0]!.key]);
  assert.deepEqual(before['checklistDue < now() ORDER BY checklistDue'], [issues[2]!.key]);

  await revertDerivedColumns(f.db.pool);
  const versions = async () => new Map((await f.db.pool.query<{id: string; xmin: string}>(
    'SELECT id, xmin::text FROM issues WHERE id=ANY($1::uuid[])', [issues.map(({id}) => id)])).rows.map((row) => [row.id, row.xmin]));
  const untouched = await versions();
  const pool = new Pool({connectionString: process.env.DATABASE_URL});
  t.after(() => pool.end());
  await migrate(pool, undefined, {maintenance: true});
  forgetCompletedBackfills(f.readiness, [checklistSummaryBackfill, ...legacySearchBackfills]);

  assert.deepEqual(await versions(), untouched, 'migration defers checklist row updates');
  assert.deepEqual(await results(f), before, 'pending checklist queries read the original items');
  await drainBackfills(f.app.get(Backfills));
  const touched = await versions();
  assert.deepEqual(issues.map(({id}) => touched.get(id) !== untouched.get(id)), [true, true, true, false, false]);
  const {rows: added} = await f.db.pool.query(`SELECT attname, attnotnull, atthasmissing FROM pg_attribute
    WHERE attrelid='issues'::regclass AND attname LIKE 'checklist_%' AND NOT attisdropped ORDER BY attname`);
  assert.deepEqual(added, [
    {attname: 'checklist_due', attnotnull: false, atthasmissing: false},
    {attname: 'checklist_due_dates', attnotnull: false, atthasmissing: false},
    {attname: 'checklist_progress', attnotnull: false, atthasmissing: false},
  ]);
  const {rows: indexes} = await f.db.pool.query(`SELECT c.relname, i.indisvalid FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE c.relname IN ('issues_by_checklist_progress','issues_by_checklist_due') ORDER BY c.relname`);
  assert.deepEqual(indexes, [
    {relname: 'issues_by_checklist_due', indisvalid: true},
    {relname: 'issues_by_checklist_progress', indisvalid: true},
  ]);
  const {rows: stored} = await f.db.pool.query<{progress: number | null; due: string | null}>(
    'SELECT checklist_progress AS progress, checklist_due::text AS due FROM issues WHERE id=ANY($1::uuid[]) ORDER BY number', [issues.map(({id}) => id)]);
  const date = (days: number) => new Date(Date.now() + days * day).toISOString().slice(0, 10);
  assert.deepEqual(stored, [
    {progress: 33, due: date(2)}, {progress: 100, due: null}, {progress: 0, due: date(-6)}, {progress: null, due: null}, {progress: null, due: null},
  ]);
  assert.deepEqual(await results(f), before);

  await response(await f.request(f.admin, '/issues/' + issues[0]!.key + '/checklist/count', 'PUT', {state: 'DONE'}), 200);
  const {rows: [toggled]} = await f.db.pool.query('SELECT checklist_progress AS progress, checklist_due AS due FROM issues WHERE id=$1', [issues[0]!.id]);
  assert.deepEqual(toggled, {progress: 66, due: null});
});

test('checklist backfill waits for a toggled checklist before reading its items', async t => {
  const f = await issueFixture(t, createAppWithPausedBackfills);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Пломба на фуре',
    description: doc(checklist(task('seal', 'TODO', text('Снять пломбу '), due(7))))}), 201);
  await f.db.pool.query('UPDATE issues SET checklist_progress=NULL,checklist_due=NULL WHERE id=$1', [issue.id]);
  await f.db.pool.query("UPDATE core_backfills SET completed_at=NULL WHERE name='issues.checklist_summary'");
  const barrier = await f.db.pool.connect();
  async function waitForLock(pattern: string) {
    for (let attempt = 0; attempt < 100; attempt++) {
      const {rowCount} = await f.db.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE $1`, [pattern]);
      if (rowCount) return;
      await delay(15);
    }
    assert.fail('Expected a transaction waiting on ' + pattern);
  }
  const operations: Promise<unknown>[] = [];
  try {
    await barrier.query('BEGIN');
    await barrier.query('LOCK issue_history IN SHARE MODE');
    const toggled = f.request(f.member, '/issues/' + issue.key + '/checklist/seal', 'PUT', {state: 'DONE'});
    operations.push(toggled);
    await waitForLock('%INSERT INTO issue_history%');
    const filled = f.app.get(Backfills).step();
    operations.push(filled);
    await waitForLock('%refresh_issue_checklist_summary%');
    await barrier.query('COMMIT');
    await response(await toggled, 200);
    assert.equal(await filled, true);
    const {rows} = await f.db.pool.query(`SELECT checklist_progress AS progress,checklist_due AS due
      FROM issues WHERE id=$1`, [issue.id]);
    assert.deepEqual(rows, [{progress: 100, due: null}]);
  } finally {
    await barrier.query('ROLLBACK');
    await Promise.allSettled(operations);
    barrier.release();
  }
});
