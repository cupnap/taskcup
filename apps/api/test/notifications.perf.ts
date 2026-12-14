import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { Issue, Notification, Page } from '@taskcup/shared';
import { issueFixture, response } from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

const historySize = 12000;
const unreadHistory = 10000;
const sampleCount = 50;
const projectIssues = 200_000;

for (const mode of perfStatsModes()) {
  test('notifications budgets with ' + mode + ' PostgreSQL statistics', async (t) => {
    for (let run = 1; run <= 3; run++) {
      await t.test('sample ' + run, async (sample) => {
        const f = await issueFixture(sample);
        const {pool} = f.db;
        const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
          title: 'Перенести выдачу на запасную линию',
        }), 201);
        for (let attempt = 0; attempt < 80; attempt++) {
          const {rowCount} = await pool.query(
            `SELECT 1 FROM outbox_consumers c JOIN outbox_events e ON e.payload->>'issueId'=$1
             WHERE c.consumer='notifications.deliver' AND e.type='issue.created'
               AND (c.writer_xid,c.position)>=(e.writer_xid,e.position)`, [issue.id],
          );
          if (rowCount) break;
          assert.ok(attempt < 79, 'Issue creation did not reach the durable checkpoint');
          await delay(25);
        }

        // Begin with fresh statistics on nearly empty tables, then simulate a bulk import.
        const tables = [
          'users', 'project_members', 'issues', 'issue_watchers', 'notification_state',
          'notifications', 'notification_events', 'notification_changes',
        ];
        await disablePerfAutoAnalyze(pool, tables);
        await pool.query('ANALYZE ' + tables.join(','));
        await pool.query(
          `WITH people AS (
             INSERT INTO users(name,email)
             SELECT 'Диспетчер смены ' || n, 'shift-' || n || '@example.test'
             FROM generate_series(1,199) n RETURNING id
           ), membership AS (
             INSERT INTO project_members(project_id,user_id,role)
             SELECT $1,id,'viewer' FROM people
           )
           INSERT INTO issue_watchers(issue_id,user_id)
           SELECT $2::uuid,id FROM people UNION ALL SELECT $2::uuid,$3::uuid`, [f.main.id, issue.id, f.viewer.id],
        );
        await pool.query('DELETE FROM issue_watchers WHERE issue_id=$1 AND user_id=$2', [issue.id, f.admin.id]);
        const batch = 10_000;
        for (let first = 2; first <= projectIssues; first += batch) {
          await pool.query(
            `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,description,author_id)
             SELECT i.project_id,n,i.type_id,i.status_id,i.priority_id,
                    'Ночная сортировка грузовой накладной ' || n,
                    repeat('Обновить график выдачи и передать его диспетчерам. ', 5), i.author_id
             FROM issues i CROSS JOIN generate_series($2::int,$3::int) n WHERE i.id=$1`,
            [issue.id, first, Math.min(first + batch - 1, projectIssues)],
          );
        }
        await pool.query(
          `INSERT INTO notification_state(user_id,unread_count) VALUES($1,$2)
           ON CONFLICT(user_id) DO UPDATE SET unread_count=excluded.unread_count`, [f.viewer.id, unreadHistory],
        );
        await pool.query(
          `WITH ids AS MATERIALIZED (
             SELECT gen_random_uuid() AS id,n,statement_timestamp() - n * interval '1 minute' AS at
             FROM generate_series(1,$1::int) n
           ), tasks AS MATERIALIZED (
             SELECT i.id,row_number() OVER (ORDER BY i.number) AS n FROM issues i WHERE i.project_id=$4
           ), groups AS (
             INSERT INTO notifications(id,user_id,issue_id,actor_id,first_event_at,last_event_at,read_at)
             SELECT ids.id,$2,tasks.id,$3,ids.at,ids.at,CASE WHEN ids.n>$5 THEN ids.at END
             FROM ids JOIN tasks ON tasks.n=2+ids.n%4200
             RETURNING id
           ), events AS (
             INSERT INTO notification_events(id,delivered_at) SELECT id,at FROM ids
           )
           INSERT INTO notification_changes(event_id,user_id,notification_id,event_at,event_position,changes)
           SELECT ids.id,$2,groups.id,ids.at,ids.n,'[{"kind":"updated","fields":["title","labels"]}]'
           FROM ids JOIN groups USING(id)`, [historySize, f.viewer.id, f.admin.id, f.main.id, unreadHistory],
        );
        await analyzePerfTables(pool, mode, tables);

        assert.equal((await pool.query(
          'SELECT count(*)::int AS total FROM issue_watchers WHERE issue_id=$1', [issue.id],
        )).rows[0]?.total, 200);

        // Measure commit to observable fan-out with the real durable worker and its poll interval.
        await f.db.transaction(async (tx) => {
          tx.publish({type: 'issue.updated', payload: {
            projectId: f.main.id, issueId: issue.id, actorId: f.admin.id, fields: ['labels'],
          }});
        });
        const committed = performance.now();
        let delivered = 0;
        do {
          const {rows: [state]} = await pool.query<{unread_count: number}>(
            'SELECT unread_count FROM notification_state WHERE user_id=$1', [f.viewer.id],
          );
          if (state?.unread_count === unreadHistory + 1) delivered = performance.now() - committed;
          else await delay(3);
        } while (!delivered && performance.now() - committed < 1000);
        assert.equal((await pool.query(
          'SELECT count(*)::int AS total FROM notifications WHERE issue_id=$1', [issue.id],
        )).rows[0]?.total, 200);

        const listPaths = ['/notifications?limit=50', '/notifications?unread=true&limit=50'];
        const listTimes = listPaths.map(() => [] as number[]);
        const countTimes = [];
        for (let request = 0; request < sampleCount + 5; request++) {
          for (const [index, path] of listPaths.entries()) {
            const start = performance.now();
            const page = await response<Page<Notification>>(await f.request(f.viewer, path), 200);
            const elapsed = performance.now() - start;
            assert.equal(page.items.length, 50);
            assert.equal(page.items[0]?.issue?.key, issue.key);
            assert.ok(page.nextCursor);
            if (request >= 5) listTimes[index]!.push(elapsed);
          }

          const startCount = performance.now();
          const count = await response<{count: number}>(
            await f.request(f.viewer, '/notifications/unread-count'), 200,
          );
          const endCount = performance.now();
          assert.equal(count.count, unreadHistory + 1);
          if (request >= 5) countTimes.push(endCount - startCount);
        }
        const p95 = (times: number[]) => times.sort((a, b) => a - b)[Math.ceil(times.length * 0.95) - 1]!;
        const plan = await pool.query<{ 'QUERY PLAN': string }>(
          'EXPLAIN (ANALYZE, BUFFERS) SELECT unread_count FROM notification_state WHERE user_id=$1',
          [f.viewer.id],
        );
        assert.match(plan.rows[0]!['QUERY PLAN'], /Scan .*notification_state .*actual.*rows=1/);
        assert.doesNotMatch(plan.rows.map((row) => row['QUERY PLAN']).join('\n'), /Aggregate|on notifications\b/);
        const [all, unread] = listTimes.map(p95) as [number, number];
        sample.diagnostic(`${mode} #${run}, ${projectIssues} issues, 200 watchers, ${historySize} stored notifications: ` +
          `delivery ${delivered.toFixed(2)} ms; list p95 ${all.toFixed(2)} ms; unread list p95 ${unread.toFixed(2)} ms; ` +
          `count p95 ${p95(countTimes).toFixed(2)} ms (stored state row)`);
        assert.ok(delivered > 0 && delivered < 300, 'delivery took ' + delivered + ' ms');
        assert.ok(all < 50, 'list p95 ' + all + ' ms');
        assert.ok(unread < 50, 'unread list p95 ' + unread + ' ms');
      });
    }
  });
}
