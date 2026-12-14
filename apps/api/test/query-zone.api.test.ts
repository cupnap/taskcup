import assert from 'node:assert/strict';
import test from 'node:test';
import type { Issue, QueryIssue } from '@taskcup/shared';
import { QueryService } from '../src/modules/query';
import { issueFixture, response } from './issues-fixture';

test('UTC+3 calendar boundaries apply to created and resolved timestamps on the same local day', async (t) => {
  const f = await issueFixture(t);
  const profile = { name: 'Диспетчер', theme: 'system', language: 'ru', timeZone: 'Europe/Moscow' };
  await response(await f.request(f.member, '/profile', 'PATCH', profile), 200);
  const issue = await response<Issue>(
    await f.request(f.admin, f.list, 'POST', { title: 'Закрытие ночной смены' }),
    201,
  );
  for (const period of ['Day', 'Week', 'Month']) {
    for (const [edge, seconds] of [
      ['startOf', 60],
      ['endOf', -60],
    ] as const) {
      const unit = period.toLowerCase();
      const boundary = `(date_trunc('${unit}',now() AT TIME ZONE 'Europe/Moscow') + interval '${edge === 'startOf' ? '0 days' : '1 ' + unit}') AT TIME ZONE 'Europe/Moscow'`;
      await f.db.pool.query(
        `UPDATE issues SET created_at=(${boundary}) + $1*interval '1 second',
        resolved_at=(${boundary}) - $1*interval '1 second' WHERE id=$2`,
        [seconds, issue.id],
      );
      for (const [field, expected] of [
        ['created', 1],
        ['resolved', 0],
      ] as const) {
        const q = field + (edge === 'startOf' ? ' >= ' : ' <= ') + edge + period + '()';
        const result = await response<{ items: QueryIssue[] }>(
          await f.request(f.member, '/query/search?' + new URLSearchParams({ q })),
          200,
        );
        assert.equal(result.items.length, expected, q);
      }
    }
  }
  // Reports use the same actor-scoped transaction for both daily series.
  await f.db.pool.query(
    "UPDATE issues SET created_at='2026-11-26T20:59Z', resolved_at='2026-11-26T21:01Z' WHERE id=$1",
    [issue.id],
  );
  const actor = { id: f.member.id, sessionId: '', sysadmin: false };
  const days = await f.app.get(QueryService).timed(actor, async (client) => {
    const { rows } = await client.query(
      'SELECT created_at::date::text AS created,resolved_at::date::text AS resolved FROM issues WHERE id=$1',
      [issue.id],
    );
    return rows;
  });
  assert.deepEqual(days, [{ created: '2026-11-26', resolved: '2026-11-27' }]);
});
