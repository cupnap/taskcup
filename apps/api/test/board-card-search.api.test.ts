import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Board, BoardIssue, BoardOverview, Issue, Page, Sprint } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

for (const kind of ['kanban', 'scrum'] as const) {
  test(kind + ' text search filters paginated cards, counts and live lookup by title or key', async (t) => {
    const f = await issueFixture(t);
    const { request, admin, viewer, outsider } = f;
    const { rows: [initial] } = await f.db.pool.query<{id: string}>(
      'SELECT id FROM boards WHERE project_id=$1 AND kind=$2', [f.main.id, kind],
    );
    const board = initial ?? await response<Board>(await request(admin, '/projects/' + f.main.id + '/boards', 'POST', {
      name: 'Сортировка вагонов', kind,
    }), 201);
    const path = '/boards/' + board.id;
    const current = await response<Board>(await request(admin, path), 200);
    const configured = await response<Board>(await request(admin, path, 'PATCH', {
      name: current.name, columns: current.columns, version: current.version, swimlanes: 'none',
      quickFilters: [{name: 'Региональные рейсы', q: 'labels = "регион"'}],
    }), 200);
    const make = (title: string, labels = ['регион']) =>
      request(admin, f.list, 'POST', {title, labels}).then(res => response<Issue>(res, 201));
    await make('Уточнение условий перевозки');
    const a = await make('Пломба 100%_Восток «А»');
    const b = await make('Пломба 100%_Восток «Б»');
    const hidden = await make('Пломба 100%_Восток «Закрытая»');
    await make('Пломба 100%_Восток «Другой фильтр»', []);
    const level = await response<{id: string}>(await request(admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
      name: 'Закрытые акты', principals: ['role:admin'],
    }), 201);
    await response(await request(admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);
    if (kind === 'scrum') {
      const sprint = await response<Sprint>(await request(admin, path + '/sprints', 'POST', {name: 'Приёмка на линии', startDate: '2027-04-12', endDate: '2027-04-26'}), 201);
      const all = await response<Page<Issue>>(await request(admin, f.list), 200);
      await response(await request(admin, path + '/move', 'POST', {
        version: configured.version, issueIds: all.items.map(({id}) => id), sprintId: sprint.id,
      }), 200);
      await response(await request(admin, path + '/sprints/' + sprint.id + '/start', 'POST'), 200);
    }
    const filter = new URLSearchParams({text: '   100%_восток   ', quickFilterId: configured.quickFilters[0]!.id});
    const list = (params: URLSearchParams) => request(viewer, path + '/cards?' + params);
    const page = new URLSearchParams(filter);
    page.set('limit','1');
    const first = await response<Page<BoardIssue>>(await list(page), 200);
    assert.ok(first.nextCursor);
    page.set('cursor', first.nextCursor);
    const last = await response<Page<BoardIssue>>(await list(page), 200);
    assert.deepEqual(new Set([...first.items, ...last.items].map(({id}) => id)), new Set([a.id, b.id]));
    assert.equal(last.nextCursor, null);
    const overview = await response<BoardOverview>(await request(viewer, path + '/overview?' + filter), 200);
    assert.equal(overview.columns.reduce((sum, column) => sum + column.count, 0), 2);
    const byKey = await response<Page<BoardIssue>>(await list(new URLSearchParams({text: a.key.toLowerCase()})), 200);
    assert.deepEqual(byKey.items.map(({id}) => id), [a.id]);
    const item = path + '/cards/' + b.id;
    assert.deepEqual((await response<{items: BoardIssue[]}>(await request(viewer, item + '?' + filter), 200))
      .items.map(({id}) => id), [b.id]);
    assert.deepEqual(await response(await request(viewer, item + '?text=нет-совпадений'), 200), {items: []});
    for (const endpoint of [path + '/cards', path + '/overview', item]) {
      for (const text of [' ', 'Ж'.repeat(255), 'акт\0№2']) {
        await rejected(await request(viewer, endpoint + '?' + new URLSearchParams({text})), 400, 'INVALID_INPUT');
      }
      await rejected(await request(outsider, endpoint + '?' + filter), 404, 'NOT_FOUND');
    }
    await rejected(await request(viewer, path + '/cards/' + randomUUID() + '?' + filter), 404, 'NOT_FOUND');
  });
}
