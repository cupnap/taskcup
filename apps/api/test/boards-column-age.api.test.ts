import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardIssue, Issue, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';
import {presentColumnAge} from '../src/modules/boards/column-age';
import {registerIssueVisibility} from '../src/modules/issues';

type TimedCard = BoardIssue & {columnEnteredAt: string | null};

test('column entry tracks transitions across column boundaries, not between statuses in one column', async (t) => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards', 'POST', {
    name: 'Поставка на склад', kind: 'kanban',
  }), 201);
  const path = '/boards/' + board.id;
  const [todo, working, done] = board.columns;
  const configure = (current: Board, columns: Board['columns']) => ctx.request(ctx.admin, path, 'PATCH', {
    name: current.name, version: current.version, swimlanes: current.swimlanes, columns,
  });
  const mapped = await response<Board>(await configure(board, [
    {...todo!, statusIds: []}, {...working!, statusIds: [...todo!.statusIds, ...working!.statusIds]}, done!,
  ]), 200);
  const issue = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Проверить накладную'}), 201);
  await ctx.db.pool.query("UPDATE issues SET created_at='2024-01-01T12:00:00Z' WHERE id=$1", [issue.id]);
  const status = async (id: string) => response<Issue>(await ctx.request(ctx.member, '/issues/' + issue.key, 'PATCH', {statusId: id}), 200);
  await status(working!.statusIds[0]!);
  await status(done!.statusIds[0]!);
  await status(working!.statusIds[0]!);
  const entry = '2024-02-20T12:00:00.000Z';
  await ctx.db.pool.query(`UPDATE issue_history SET created_at = CASE
      WHEN new_value #>> '{}'=$2 THEN '2024-02-20T12:00:00Z'::timestamptz
      ELSE '2024-02-10T12:00:00Z'::timestamptz END
    WHERE issue_id=$1 AND field='statusId'`, [issue.id, working!.statusIds[0]]);
  // Distinguish the earlier same-column transition from the latest entry.
  await ctx.db.pool.query(`UPDATE issue_history SET created_at='2024-02-01T12:00:00Z'
    WHERE issue_id=$1 AND field='statusId' AND old_value #>> '{}'=$2`, [issue.id, todo!.statusIds[0]]);
  const secret = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Закрытый внутренний акт'}), 201);
  const level = await response<{id: string}>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/permission-levels', 'POST', {
    name: 'Закрытая приёмка', principals: ['role:admin'],
  }), 201);
  await response(await ctx.request(ctx.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);
  await rejected(await ctx.request(ctx.viewer, path + '/cards/' + secret.id), 404, 'NOT_FOUND');
  const cards = async () => response<Page<TimedCard>>(await ctx.request(ctx.viewer, path + '/cards'), 200);
  const visible = await cards();
  assert.deepEqual(visible.items.map(({id}) => id), [issue.id]);
  assert.equal(visible.items[0]?.columnEnteredAt, entry);
  const stale = {...visible.items[0]!, statusId: todo!.statusIds[0]!};
  await presentColumnAge(ctx.db.pool, board.id, [stale]);
  assert.equal(stale.columnEnteredAt, null);
  const changed = await response<{items: TimedCard[]}>(await ctx.request(ctx.viewer, path + '/cards/' + issue.id), 200);
  assert.equal(changed.items[0]?.columnEnteredAt, entry);
  await rejected(await ctx.request(ctx.outsider, path + '/cards'), 404, 'NOT_FOUND');
  await rejected(await ctx.request(ctx.viewer, path + '/cards/мусор'), 400, 'INVALID_INPUT');
  await rejected(await ctx.request(ctx.viewer, path + '/cards/00000000-0000-0000-0000-000000000000'), 404, 'NOT_FOUND');
  await response<Board>(await configure(mapped, [mapped.columns[0]!,
    {...mapped.columns[1]!, statusIds: [...mapped.columns[1]!.statusIds, ...mapped.columns[2]!.statusIds]},
    {...mapped.columns[2]!, statusIds: []},
  ]), 200);
  assert.equal((await cards()).items[0]?.columnEnteredAt, '2024-01-01T12:00:00.000Z');
});

test('a single-status column starts at creation and resets after entering it', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards', 'POST', {
    name: 'Стандартная поставка', kind: 'kanban',
  }), 201);
  const issue = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Проверить вес груза'}), 201);
  const path = '/boards/' + board.id + '/cards/' + issue.id;
  const read = async () => (await response<{items: TimedCard[]}>(await ctx.request(ctx.viewer, path), 200)).items[0]!;
  assert.equal((await read()).columnEnteredAt, issue.createdAt);
  const entered = Date.now();
  await response<Issue>(await ctx.request(ctx.member, '/issues/' + issue.key, 'PATCH', {
    statusId: board.columns[1]!.statusIds[0],
  }), 200);
  const card = await read();
  assert.equal(card.columnId, board.columns[1]!.id);
  assert.ok(Date.parse(card.columnEnteredAt!) >= entered - 1000);
  assert.ok(Date.parse(card.columnEnteredAt!) <= Date.now());
});


test('changed-card lookup includes visible subtasks and hides restricted children', async t => {
  const ctx = await issueFixture(t);
  const board = await response<Board>(await ctx.request(ctx.admin, '/projects/' + ctx.main.id + '/boards', 'POST', {
    name: 'Учёт контейнеров', kind: 'kanban',
  }), 201);
  const options = await response<IssueOptions>(await ctx.request(ctx.member, ctx.options), 200);
  const parent = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Принять контейнер'}), 201);
  const child = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {
    title: 'Проверить пломбу', parentId: parent.id, typeId: options.types.find(({subtask}) => subtask)!.id,
  }), 201);
  const path = '/boards/' + board.id + '/cards/' + parent.id;
  const read = async (person: typeof ctx.admin) => (await response<{items: TimedCard[]}>(await ctx.request(person, path), 200)).items;
  assert.deepEqual(new Set((await read(ctx.viewer)).map(({id}) => id)), new Set([parent.id, child.id]));
  t.after(registerIssueVisibility((access, actor) => {
    const allowed = access.accessibleProjects(actor, 'issue.view');
    return {
      sql: `SELECT i.* FROM issues i JOIN (${allowed.sql}) p ON p.id=i.project_id
        WHERE i.deleted_at IS NULL AND ($4::boolean OR i.id<>$5)`,
      values: [...allowed.values, String(actor.id === ctx.admin.id), child.id],
    };
  }));
  assert.deepEqual((await read(ctx.viewer)).map(({id}) => id), [parent.id]);
  assert.deepEqual(new Set((await read(ctx.admin)).map(({id}) => id)), new Set([parent.id, child.id]));
});
