import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import type { Dashboard, DashboardWidgetData, Issue } from '@taskcup/shared';
import { createAppWithPausedBackfills, drainBackfills } from './backfill-fixture';
import { Backfills } from '../src/core/backfills';
import { CalendarProjectionRecovery } from '../src/modules/dashboard/calendar-backfill';
import { issueFixture, response } from './issues-fixture';

test('Updated calendar keeps live issues when PostgreSQL loses its date projection', async t => {
  let recovery: CalendarProjectionRecovery | undefined;
  const f = await issueFixture(t, async () => {
    const app = await createAppWithPausedBackfills();
    recovery = app.get(CalendarProjectionRecovery);
    await recovery!.onModuleDestroy();
    return app;
  });
  const {pool} = f.db;
  const widget = {id: randomUUID(), kind: 'calendar', column: 0, dateField: 'updated',
    source: {kind: 'tql', q: 'project = SHIP'}, includeVersions: false};
  const dashboard = await response<Dashboard>(await f.request(f.admin, '/dashboards', 'POST',
    {name: 'Обновлённые накладные', widgets: [widget]}), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Уточнить адрес склада'}), 201);
  await pool.query("UPDATE issues SET updated_at='2025-11-18 17:00:00+00' WHERE id=$1", [issue.id]);
  const url = `/dashboards/${dashboard.id}/widgets/${widget.id}?month=2025-11`;
  const events = async () => (await response<DashboardWidgetData>(await f.request(f.admin, url), 200))
    .rows.map(({id, day}) => ({id, day}));
  const expected = [{id: issue.id, day: '2025-11-18'}];
  assert.deepEqual(await events(), expected);

  // PostgreSQL clears both unlogged tables on crash recovery.
  await pool.query('TRUNCATE dashboard_calendar_updates,dashboard_calendar_projection_ready');
  assert.deepEqual(await events(), expected);

  assert.equal(await recovery!.restart(), true);
  assert.equal(await recovery!.restart(), false);
  await drainBackfills(new Backfills(f.db));
  assert.deepEqual(await events(), expected);
  assert.equal((await pool.query('SELECT FROM dashboard_calendar_projection_ready WHERE complete')).rowCount, 1);
  assert.equal((await pool.query('SELECT FROM dashboard_calendar_updates WHERE issue_id=$1', [issue.id])).rowCount, 1);

  // The portion worker can run before the recovery poll on an unfinished backfill.
  await pool.query('TRUNCATE dashboard_calendar_updates,dashboard_calendar_projection_ready');
  await pool.query(`UPDATE core_backfills SET completed_at=NULL,last_id=$1
    WHERE name='dashboard.calendar_updates'`, [issue.id]);
  await drainBackfills(new Backfills(f.db));
  assert.equal((await pool.query('SELECT FROM dashboard_calendar_updates WHERE issue_id=$1', [issue.id])).rowCount, 1);
  await pool.query("UPDATE issues SET updated_at='2025-11-19 17:00:00+00' WHERE id=$1", [issue.id]);
  assert.deepEqual(await events(), [{id: issue.id, day: '2025-11-19'}]);
});
