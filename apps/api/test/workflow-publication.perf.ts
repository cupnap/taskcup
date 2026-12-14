import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, WorkflowState} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';
import {analyzePerfTables, disablePerfAutoAnalyze, perfStatsModes} from './perf-stats';

for (const mode of perfStatsModes('fresh')) test('retiring a status on 20,000 issues permits concurrent creation and transition within the publication budget' + ' (' + mode + ' statistics)', async (t) => {
  for (let run = 1; run <= 3; run++) await t.test('publication ' + run, async (sample) => {
    const f = await issueFixture(sample);
    const route = '/projects/' + f.main.id + '/workflow';
    const {live, version} = await response<WorkflowState>(await f.request(f.admin, route), 200);
    const [todo, working, done] = live.statuses;
    const other = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить отгрузку'}), 201);
    const count = 20_000;
    const tables = ['issues'];
    await disablePerfAutoAnalyze(f.db.pool, tables);
    await f.db.pool.query(
      `INSERT INTO issues(project_id, number, title, type_id, status_id, priority_id, author_id)
       SELECT $1,g+1,'Проверка накладной № ' || g,$2,$3,$4,$5 FROM generate_series(1,$6) g`,
      [f.main.id, other.typeId, working!.id, other.priorityId, f.member.id, count]);
    await f.db.pool.query('UPDATE issue_counters SET last_number=$2 WHERE project_id=$1', [f.main.id, count + 1]);
    await analyzePerfTables(f.db.pool, mode, tables);
    live.statuses = live.statuses.filter(s => s.id !== working!.id);
    const flow = live.workflows[0]!;
    flow.statusIds = live.statuses.map(s => s.id);
    flow.transitions = flow.transitions.filter(edge => edge.to !== working!.id);
    const saved = await response<WorkflowState>(await f.request(f.admin, route + '/draft', 'PUT', {version, scheme: live}), 200);

    // Hold an affected issue until publication reaches the move. This makes the overlap
    // observable even on fast machines, independently of HTTP scheduling.
    const blocker = await f.db.pool.connect();
    try {
      await blocker.query('BEGIN');
      const {rows: [backend]} = await blocker.query<{pid: number}>(
        'SELECT pg_backend_pid() AS pid FROM issues WHERE project_id=$1 AND number=2 FOR UPDATE', [f.main.id]);
      const start = performance.now();
      const pending = f.request(f.admin, route + '/publish', 'POST', {
        version: saved.version, moves: {[working!.id]: todo!.id},
      }).then(async result => ({status: result.status, duration: performance.now() - start, body: await result.json()}));
      let publisherPid: number | undefined;
      while (performance.now() - start < 2500) {
        const {rows} = await f.db.pool.query<{pid: number}>(`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [backend!.pid]);
        publisherPid = rows[0]?.pid;
        if (publisherPid) break;
        await delay(10);
      }
      const create = f.request(f.member, f.list, 'POST', {title: 'Новая заявка во время переноса'});
      const move = f.request(f.member, '/issues/' + other.key, 'PATCH', {statusId: done!.id});
      let waitingWriters = 0;
      while (publisherPid && performance.now() - start < 2500) {
        const waiting = await f.db.pool.query(`SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))`, [publisherPid]);
        waitingWriters = waiting.rowCount ?? 0;
        if (waitingWriters === 2) break;
        await delay(10);
      }
      const counterAvailable = await f.db.pool.query(
        'SELECT 1 FROM issue_counters WHERE project_id=$1 FOR UPDATE NOWAIT', [f.main.id],
      ).then(() => true, (error: {code?: string}) => {
        if (error.code !== '55P03') throw error;
        return false;
      });
      await blocker.query('COMMIT');
      const [published, created, changed] = await Promise.all([pending, create, move]);
      sample.diagnostic(`20,000 issues, ${published.duration.toFixed(1)} ms; HTTP publish/create/transition ${published.status}/${created.status}/${changed.status}`);
      assert.equal(published.status, 200, JSON.stringify(published.body));
      assert.ok(publisherPid, 'publication reached the locked issue');
      assert.equal(waitingWriters, 2, 'both HTTP writers reached the database during the move');
      assert.ok(counterAvailable, 'publication leaves the project counter unlocked while moving issues');
      assert.equal((await response<Issue>(created, 201)).statusId, todo!.id);
      assert.equal((await response<Issue>(changed, 200)).statusId, done!.id);
      assert.ok(published.duration < 3000, 'publication took ' + published.duration + ' ms');
      const {rows: [result]} = await f.db.pool.query(
        `SELECT (SELECT count(*)::int FROM issues WHERE project_id=$1 AND status_id=$2 AND number BETWEEN 2 AND $3) AS moved,
         (SELECT count(*)::int FROM issue_history WHERE field='statusId' AND old_value=to_jsonb($4::text)) AS history,
         (SELECT count(*)::int FROM outbox_events WHERE type='workflow.published' AND payload->>'projectId'=$1::text) AS publications,
         (SELECT count(*)::int FROM outbox_events WHERE type='issue.updated' AND payload->>'projectId'=$1::text
          AND payload->>'issueId'<>$5) AS issue_events`,
        [f.main.id, todo!.id, count + 1, working!.id, other.id]);
      assert.deepEqual(result, {moved: count, history: count, publications: 1, issue_events: 0});
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
  });
});
