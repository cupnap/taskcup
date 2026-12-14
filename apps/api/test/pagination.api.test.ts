import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pageSchema, type Page } from '@taskcup/shared';
import { createTestServer } from './harness';
import { ApiError } from '../src/core/errors';
import { queryPage, type SortKey } from '../src/core/pagination';

type Task = {
  id: string;
  name: string;
  priority: number | null;
  due: Date | null;
  rank: string;
};
test('numeric, date and rank keysets paginate mixed directions, ties and NULLs', async (t) => {
  const { db, close } = await createTestServer();
  t.after(close);
  await db.pool
    .query(`CREATE TABLE tasks(id uuid PRIMARY KEY, name text, priority int, due timestamptz, rank text);
    INSERT INTO tasks SELECT gen_random_uuid(), 'Исправить расчёт сметы', (ARRAY[NULL,20,-3,5])[1+n%4],
      (ARRAY[NULL,'2026-12-01 10:00:00.000002Z'::timestamptz,'2026-12-01 10:00:00.000001Z'::timestamptz])[1+n%3],
      (ARRAY['','a|Ю','b01'])[1+n%3] FROM generate_series(1,75) n`);
  for (const direction of ['asc', 'desc'] as const) {
    const reverse = direction === 'asc' ? 'desc' : 'asc';
    const keys: SortKey<Task>[] = [
      { column: 'priority', direction, nulls: 'last' },
      { column: 'due', direction: reverse, nulls: 'first' },
      { column: 'rank', direction },
    ];
    const sort = { keys, id: { column: 'id', direction: reverse } } as const;
    const expected = (
      await db.pool.query<{ id: string }>(
        `SELECT id FROM tasks ORDER BY priority ${direction} NULLS LAST,due ${reverse} NULLS FIRST,rank ${direction},id ${reverse}`,
      )
    ).rows.map((row) => row.id);
    const actual: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Page<Task> = await queryPage<Task>(
        db,
        { sql: 'SELECT * FROM tasks' },
        pageSchema.parse({ limit: 4, cursor: cursor ?? undefined }),
        sort,
      );
      actual.push(...page.items.map((row) => row.id));
      if (page.nextCursor && !cursor) {
        const [data, mac] = page.nextCursor.split('.');
        assert.ok(mac);
        const changed = (mac[0] === 'A' ? 'B' : 'A') + mac.slice(1);
        await assert.rejects(
          queryPage<Task>(
            db,
            { sql: 'SELECT * FROM tasks' },
            pageSchema.parse({ cursor: data + '.' + changed }),
            sort,
          ),
          (err: unknown) => err instanceof ApiError && err.getStatus() === 400,
        );
      }
      cursor = page.nextCursor;
      assert.ok(actual.length <= expected.length);
    } while (cursor);
    assert.deepEqual(actual, expected);
  }
});
