import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, BoardIssue, BoardLane, Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('business boards group visible cards by a registered issue-category provider', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const board = await response<Board>(await f.request(f.admin, project + '/boards', 'POST', {
    name: 'Сверка поставщиков', kind: 'business',
  }), 201);
  const path = '/boards/' + board.id;
  const laneQuery = path + '/lanes?groupBy=category';
  assert.equal(board.businessCategoryGrouping, undefined);
  await rejected(await f.request(f.viewer, laneQuery), 400, 'BOARD_CATEGORY_GROUPING_UNAVAILABLE');

  const {registerBusinessCategoryGrouping} = await import('../src/modules/boards');
  t.after(registerBusinessCategoryGrouping(projectId => `
    SELECT issue_id,category_id,name FROM test_board_categories WHERE project_id=${projectId}
  `));
  await f.db.pool.query(`CREATE TABLE test_board_categories (
    issue_id uuid PRIMARY KEY, project_id uuid NOT NULL, category_id uuid NOT NULL, name text NOT NULL
  )`);
  const makeIssue = async (title: string) => response<Issue>(
    await f.request(f.member, f.list, 'POST', {title}), 201,
  );
  const classified = await makeIssue('Проверить расчёт доставки');
  const unclassified = await makeIssue('Согласовать расписание');
  const hidden = await makeIssue('Пересмотреть условия договора');
  const category = randomUUID();
  const secretCategory = randomUUID();
  await f.db.pool.query(
    'INSERT INTO test_board_categories VALUES ($1,$2,$3,$4),($5,$2,$6,$7)',
    [classified.id, f.main.id, category, 'Логистика', hidden.id, secretCategory, 'Закрытые договоры'],
  );
  const level = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST',
    {name: 'Условия договора', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);

  assert.equal((await response<Board>(await f.request(f.viewer, path), 200)).businessCategoryGrouping, true);
  const first = await response<Page<BoardLane>>(await f.request(f.viewer, laneQuery + '&limit=1'), 200);
  assert.deepEqual(first.items, [{id: category, name: 'Логистика'}]);
  assert.ok(first.nextCursor);
  const next = await response<Page<BoardLane>>(
    await f.request(f.viewer, laneQuery + '&limit=1&cursor=' + encodeURIComponent(first.nextCursor)), 200,
  );
  assert.deepEqual(next.items, [{id: 'other', name: null}]);
  const adminLanes = await response<Page<BoardLane>>(await f.request(f.admin, laneQuery), 200);
  assert.ok(adminLanes.items.some(lane => lane.id === secretCategory && lane.name === 'Закрытые договоры'));
  const cards = async (laneId: string) => (await response<Page<BoardIssue>>(
    await f.request(f.viewer, path + '/cards?groupBy=category&laneId=' + laneId), 200,
  )).items.map(({id, laneId}) => ({id, laneId}));
  assert.deepEqual(await cards(category), [{id: classified.id, laneId: category}]);
  assert.deepEqual(await cards('other'), [{id: unclassified.id, laneId: 'other'}]);
  assert.deepEqual(await cards(secretCategory), await cards(randomUUID()));
  const changedCard = await response<{items: BoardIssue[]}>(await f.request(f.viewer,
    path + '/cards/' + classified.id + '?groupBy=category'), 200);
  assert.equal(changedCard.items[0]?.laneId, category);
  await f.db.pool.query('DELETE FROM test_board_categories WHERE issue_id=$1', [classified.id]);
  const regrouped = await response<{items: BoardIssue[]}>(await f.request(f.viewer,
    path + '/cards/' + classified.id + '?groupBy=category'), 200);
  assert.equal(regrouped.items[0]?.laneId, 'other');
  await rejected(await f.request(f.viewer, path + '/cards/' + hidden.id + '?groupBy=category'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, laneQuery), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path + '/cards?groupBy=category&laneId=query:0'), 404, 'NOT_FOUND');
});
