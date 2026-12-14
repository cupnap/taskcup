import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { migrate } from '../src/migrate';
import { completeMigrationBackfills } from './backfill-fixture';
import { seed } from '../src/seed';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import type { BoardIssue, Issue, IssueOptions, Page, Sprint } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

test('projects have a Scrum board with every default status mapped and new issues have distinct ordered ranks', async (t) => {
  const {db, main, member, request, list} = await issueFixture(t);
  const {rows: [model]} = await db.pool.query<{boards: string | null; rank: string | null}>(
    `SELECT to_regclass('boards')::text AS boards,
       (SELECT column_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name='issues' AND column_name='board_rank') AS rank`,
  );
  assert.deepEqual(model, {boards: 'boards', rank: 'board_rank'}, 'Project creation must provide a board and global issue ordering');
  const {rows: columns} = await db.pool.query(
    `SELECT b.kind, s.name, s.category, c.position FROM boards b
      JOIN board_columns c ON c.board_id=b.id
      JOIN board_column_statuses m ON m.column_id=c.id
      JOIN issue_statuses s ON s.id=m.status_id WHERE b.project_id=$1 ORDER BY c.position`,
    [main.id],
  );
  assert.deepEqual(columns, [
    {kind: 'scrum', name: 'К выполнению', category: 'todo', position: 0},
    {kind: 'scrum', name: 'В работе', category: 'in_progress', position: 1},
    {kind: 'scrum', name: 'Готово', category: 'done', position: 2},
  ]);

  const titles = ['Сверить накладные до приёмки', 'Уведомить диспетчеров о переносе рейса', 'Отгрузка '.repeat(22).trim()];
  const created: Issue[] = [];
  for (const title of titles)
    created.push(await response<Issue>(await request(member, list, 'POST', {title}), 201));
  const {rows} = await db.pool.query<{id: string; rank: string}>(
    'SELECT id,board_rank AS rank FROM issues WHERE project_id=$1 ORDER BY board_rank', [main.id],
  );
  assert.deepEqual(rows.map(({id}) => id), created.map(({id}) => id));
  assert.equal(new Set(rows.map(({rank}) => rank)).size, titles.length);
});

test('legacy independent sprint memberships are reconciled after migration', async (t) => {
  const f = await issueFixture(t);
  const {db, request, member, viewer} = f;
  const board = (await db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id])).rows[0]!;
  const path = '/boards/' + board.id;
  const sprint = async (name: string) => response<Sprint>(
    await request(member, path + '/sprints', 'POST', {name}), 201,
  );
  const [correct, wrong] = [await sprint('Регламент первой смены'), await sprint('Настройка второй линии')];
  const {types} = await response<IssueOptions>(await request(member, f.options), 200);
  const create = async (title: string, fields = {}) =>
    response<Issue>(await request(member, f.list, 'POST', {title, ...fields}), 201);
  const root = await create('Проверить весь маршрут приёмки');
  const child = await create('Сверить показания сканеров', {
    typeId: types.find(({subtask}) => subtask)!.id, parentId: root.id,
  });
  const epic = await create('Обновление процесса разгрузки', {typeId: types.find(({epic}) => epic)!.id});

  const migration = (name: string) => readFile(join(__dirname, '../migrations/boards', name), 'utf8');
  // Restore the previous sprint-schema state before writing legacy memberships to this isolated test database.
  await db.pool.query(
    `DROP TRIGGER normalize_board_sprint_membership ON issues;
     DROP TRIGGER record_board_sprint_membership ON issues;
     DROP FUNCTION record_board_sprint_membership();
     DROP TRIGGER mark_board_sprint_history_subtask ON board_sprint_history;
     DROP FUNCTION mark_board_sprint_history_subtask();
     ALTER TABLE board_sprint_history ALTER COLUMN project_id DROP NOT NULL, DROP COLUMN exit_outcome,DROP COLUMN done_at_exit,DROP COLUMN subtask`,
  );
  await db.pool.query(await migration('0410_boards_sprint_membership.sql'));
  await db.pool.query(
    `UPDATE issues SET board_sprint_id=CASE WHEN id=$1 THEN $4::uuid ELSE $5::uuid END WHERE id IN ($1,$2,$3)`,
    [root.id, child.id, epic.id, correct.id, wrong.id],
  );
  await db.pool.query('DROP FUNCTION sync_board_sprint_history(uuid,boolean,uuid,timestamptz); DROP FUNCTION normalize_board_sprint_membership()');
  await db.pool.query(await migration('0420_boards_sprint_exits.sql'));
  await db.pool.query(await migration('0430_boards_sprint_history_subtask.sql'));
  await db.pool.query(`UPDATE board_sprint_history h SET project_id=s.project_id FROM board_sprints s WHERE h.sprint_id=s.id;
    ALTER TABLE board_sprint_history ALTER COLUMN project_id SET NOT NULL`);

  const {rows} = await db.pool.query<{id: string; sprint: string | null}>(
    'SELECT id,board_sprint_id AS sprint FROM issues WHERE id=ANY($1::uuid[])', [[root.id, child.id, epic.id]],
  );
  assert.deepEqual(new Map(rows.map(({id, sprint}) => [id, sprint])),
    new Map([[root.id, correct.id], [child.id, null], [epic.id, null]]));
  const migrated = await response<Page<BoardIssue>>(
    await request(viewer, path + '/cards?view=backlog&sprintId=' + correct.id), 200,
  );
  assert.deepEqual(migrated.items.map(({id, subtasks}) => [id, subtasks?.map((item) => [item.id, item.sprintId])]),
    [[root.id, [[child.id, correct.id]]]]);
  const {rows: open} = await db.pool.query<{id: string; sprint: string; subtask: boolean}>(
    'SELECT issue_id AS id,sprint_id AS sprint,subtask FROM board_sprint_history WHERE left_at IS NULL',
  );
  assert.deepEqual(new Map(open.map(({id, sprint, subtask}) => [id, [sprint, subtask]])),
    new Map([[root.id, [correct.id, false]], [child.id, [correct.id, true]]]));
});


test('composition migration preserves the demo seed boards, columns and queues legacy sprint memberships', async (t) => {
  const url = new URL(process.env.DATABASE_URL!);
  const database = 'taskcup_legacy_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: url.toString()});
  await admin.query('CREATE DATABASE ' + database);
  url.pathname = '/' + database;
  const old = new Pool({connectionString: url.toString()});
  t.after(async () => {
    await old.end();
    await admin.query('DROP DATABASE ' + database + ' WITH (FORCE)');
    await admin.end();
  });
  await migrate(old, '2550');
  const environment = ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD'];
  const previous = environment.map(name => process.env[name]);
  for (const name of environment) process.env[name] = 'Демо-пароль ноября 2026';
  try {
    await seed(old);
  } finally {
    for (const [index, name] of environment.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  }
  const {rows: [fixture]} = await old.query<{project_id: string; issue_id: string; sprint_id: string}>(
    `WITH sprint AS (
       INSERT INTO board_sprints(project_id,board_id,name)
       SELECT b.project_id,b.id,'Сдача мобильного кабинета' FROM boards b JOIN projects p ON p.id=b.project_id
       WHERE p.key='MOB' RETURNING id,project_id
     ), issue AS (
       INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,board_sprint_id,story_points)
       SELECT p.id,1,t.id,s.id,r.id,'Проверить доставку приглашений',p.lead_id,sp.id,8
       FROM sprint sp JOIN projects p ON p.id=sp.project_id JOIN issue_types t ON t.project_id=p.id AND t.is_default
       JOIN issue_statuses s ON s.project_id=p.id AND s.is_default CROSS JOIN issue_priorities r WHERE r.is_default
       RETURNING id,board_sprint_id,project_id
     )
     SELECT id AS issue_id,board_sprint_id AS sprint_id,project_id FROM issue`,
  );
  assert.ok(fixture);
  const snapshot = async () => (await old.query(
    `SELECT p.key,b.id,b.name,b.kind,c.position,c.name AS column,array_agg(m.status_id ORDER BY m.status_id) AS statuses
     FROM projects p JOIN boards b ON b.project_id=p.id JOIN board_columns c ON c.board_id=b.id
     JOIN board_column_statuses m ON m.column_id=c.id GROUP BY p.key,b.id,c.id ORDER BY p.key,c.position`,
  )).rows;
  const before = await snapshot();
  assert.equal(before.length, 6);
  const indexAndConstraint = async () => (await old.query(
    `SELECT c.convalidated AS validated,idx.indisvalid AS indexed
     FROM pg_constraint c CROSS JOIN pg_index idx
     WHERE c.conrelid='issues'::regclass AND c.conname='issues_board_sprint_id_fkey'
       AND idx.indexrelid='issues_sprint_members'::regclass`,
  )).rows;
  await migrate(old, '2554');
  assert.deepEqual(await indexAndConstraint(), [{validated: false, indexed: true}]);
  await migrate(old);
  assert.deepEqual(await indexAndConstraint(), [{validated: false, indexed: true}]);
  assert.deepEqual(await snapshot(), before);
  const state = await old.query("SELECT last_id,completed_at FROM core_backfills WHERE name='boards.sprint_history_project'");
  assert.deepEqual(state.rows, [{last_id: null, completed_at: null}]);
  const {rows: [member]} = await old.query(
    `SELECT h.issue_id,h.sprint_id,i.project_id,h.start_points,i.story_points
     FROM board_sprint_history h JOIN issues i ON i.id=h.issue_id
     WHERE h.issue_id=$1 AND h.left_at IS NULL AND h.project_id IS NULL`,
    [fixture.issue_id],
  );
  assert.deepEqual(member, {...fixture, start_points: null, story_points: 8});
  // A legacy issue edited before the background copy has to contribute its
  // new value once, alongside the untouched issues read by the backfill.
  await old.query('UPDATE issues SET story_points=13 WHERE id=$1', [fixture.issue_id]);
  await completeMigrationBackfills(new URL(String(old.options.connectionString)));
  const projection = (table: 'board_issue_counts' | 'issues', tally: string, scope: string) => old.query(
    `SELECT project_id,status_id,type_id,board_sprint_id,priority_id,${tally}
     FROM ${table} ${scope} GROUP BY 1,2,3,4,5 ORDER BY 1,2,3,4,5`,
  ).then(({rows}) => rows);
  const expected = await projection('issues',
    'count(*)::int AS count,coalesce(sum(story_points::numeric),0)::double precision AS points',
    'WHERE deleted_at IS NULL AND archived_at IS NULL');
  for (const kind of [0, 1, 2]) {
    assert.deepEqual(await projection('board_issue_counts', 'sum(issue_count)::int AS count,sum(points)::double precision AS points',
      'WHERE label IS NULL AND second_label IS NULL AND person_kind=' + kind), expected);
  }
  assert.deepEqual(await indexAndConstraint(), [{validated: true, indexed: true}]);
  assert.equal((await old.query(`
    SELECT FROM pg_attribute WHERE attrelid='board_sprint_history'::regclass
      AND attname='project_id' AND attnotnull`)).rowCount, 1);
});

test('board presentation preserves the demo seed and supports provisioning a business project board', async (t) => {
  const url = new URL(process.env.DATABASE_URL!);
  const database = 'taskcup_legacy_' + randomUUID().replaceAll('-', '');
  const admin = new Pool({connectionString: url.toString()});
  await admin.query('CREATE DATABASE ' + database);
  url.pathname = '/' + database;
  const legacy = new Pool({connectionString: url.toString()});
  t.after(async () => {
    await legacy.end();
    await admin.query('DROP DATABASE ' + database + ' WITH (FORCE)');
    await admin.end();
  });
  await migrate(legacy, '2705');
  const environment = ['DEMO_ADMIN_PASSWORD', 'DEMO_USER_PASSWORD'];
  const previous = environment.map(name => process.env[name]);
  for (const name of environment) process.env[name] = 'Демо-пароль ноября 2026';
  try {
    await seed(legacy);
  } finally {
    for (const [index, name] of environment.entries()) {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    }
  }
  const snapshot = async () => (await legacy.query(
    `SELECT p.key,b.id,b.kind,b.name,b.version,b.swimlanes,c.id AS column,m.status_id
       FROM projects p JOIN boards b ON p.id=b.project_id JOIN board_columns c ON c.board_id=b.id
       JOIN board_column_statuses m ON m.board_id=b.id AND m.column_id=c.id ORDER BY p.key,c.position,m.status_id`,
  )).rows;
  const before = await snapshot();
  assert.equal(before.length, 6);
  await migrate(legacy);
  assert.deepEqual(await snapshot(), before);
  const {rows: defaults} = await legacy.query('SELECT DISTINCT presentation FROM boards');
  assert.deepEqual(defaults, [{presentation: {}}]);
  const {rows: [project]} = await legacy.query<{id: string}>("SELECT id FROM projects WHERE key='MOB'");
  await legacy.query('DELETE FROM boards WHERE project_id=$1', [project!.id]);
  await legacy.query("SELECT init_project_board($1::uuid, 'business')", [project!.id]);
  const {rows} = await legacy.query(
    `SELECT b.kind,c.name,s.name AS status FROM boards b JOIN board_columns c ON c.board_id=b.id
       JOIN board_column_statuses m ON m.board_id=b.id AND m.column_id=c.id JOIN issue_statuses s ON s.id=m.status_id
       WHERE b.project_id=$1 ORDER BY c.position`, [project!.id],
  );
  assert.ok(rows.length >= 3);
  assert.ok(rows.every(row => row.kind === 'business' && row.name === row.status));
});
