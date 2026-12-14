import assert from 'node:assert/strict';
import test from 'node:test';
import type { Issue } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';

test('user literals resolve project members without assignments and conceal outsiders', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE users SET name='Пётр Новиков' WHERE id=$1", [f.member.id]);
  for (const field of ['assignee', 'reporter']) {
    const get = (name: string) =>
      f.request(f.viewer, '/query/search?' + new URLSearchParams({ q: field + ' = "' + name + '"' }));
    assert.deepEqual((await response<{ items: Issue[] }>(await get('Пётр Новиков'), 200)).items, []);
    await response(await get('Оператор Гобеленов'), 400);
  }
});

test('status and category accept localized names and codes regardless of case', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', { title: 'Завершена приёмка' }),
    201,
  );
  await f.db.pool.query(
    "UPDATE issues SET status_id=(SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done') WHERE id=$2",
    [f.main.id, issue.id],
  );
  for (const q of [
    'status = "готово"',
    'status WAS "готово"',
    'statusCategory = Done',
    'statusCategory = "Готово"',
    'statusCategory NOT IN ("To Do","В работе")',
  ]) {
    const { items } = await response<{ items: Issue[] }>(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q })),
      200,
    );
    assert.deepEqual(
      items.map((i) => i.key),
      [issue.key],
      q,
    );
  }
});

test('unquoted EMPTY matches absent current and prior values, quoted EMPTY is a label', async (t) => {
  const f = await issueFixture(t);
  const add = async (title: string) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', { title }), 201);
  const one = await add('Пока не назначена');
  const two = await add('Назначена позднее');
  await response(
    await f.request(f.admin, '/issues/' + two.key, 'PATCH', { assigneeId: f.member.id, labels: ['EMPTY'] }),
    200,
  );
  for (const [q, keys] of [
    ['labels = EMPTY', [one.key]],
    ['labels = "EMPTY"', [two.key]],
    ['assignee != EMPTY', [two.key]],
    ['assignee WAS EMPTY ORDER BY rank', [one.key, two.key]],
    ['labels WAS EMPTY ORDER BY rank', [one.key, two.key]],
  ] as const) {
    const { items } = await response<{ items: Issue[] }>(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q })),
      200,
    );
    assert.deepEqual(
      items.map((i) => i.key),
      keys,
      q,
    );
  }
});

test('resolved WAS compares previous instants and calendar dates', async (t) => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', { title: 'Повторно открыта' }),
    201,
  );
  await f.db.pool.query(
    "INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) VALUES($1,$2,'resolvedAt',to_jsonb($3::text),'null')",
    [issue.id, f.admin.id, '2026-11-26T10:12:00.000Z'],
  );
  for (const date of ['2026-11-26', '2026-11-26T13:12:00+03:00']) {
    const result = await response<{ count: number }>(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q: 'resolved WAS ' + date })),
      200,
    );
    assert.equal(result.count, 1, date);
  }
});

test('default keyset visits every issue once across title changes between pages', async (t) => {
  const f = await issueFixture(t);
  const issues: Issue[] = [];
  for (let n = 0; n < 4; n++)
    issues.push(
      await response<Issue>(await f.request(f.admin, f.list, 'POST', { title: 'Накладная ' + n }), 201),
    );
  const page = (cursor?: string) =>
    f
      .request(
        f.viewer,
        '/query/search?' + new URLSearchParams({ limit: '2', ...(cursor ? { cursor } : {}) }),
      )
      .then((r) => response<{ items: Issue[]; nextCursor: string }>(r, 200));
  const first = await page();
  await response(
    await f.request(f.admin, '/issues/' + issues[0]!.key, 'PATCH', { title: 'Уточнена накладная' }),
    200,
  );
  const second = await page(first.nextCursor);
  assert.deepEqual(
    [...first.items, ...second.items].map((i) => i.key),
    issues.reverse().map((i) => i.key),
  );
});
