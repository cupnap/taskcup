import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {WorklogTimesheet} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('worklog weeks start on the inherited or personally selected calendar day', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query("UPDATE admin_site_settings SET language_preference='ru' WHERE singleton");
  const timesheet = () => f.request(f.member, '/worklog/timesheet?week=2026-12-07').then(res => response<WorklogTimesheet>(res, 200));
  assert.equal((await timesheet()).week, '2026-12-07');
  const regionalFormats = {firstDayOfWeek: 0, dateFormat: 'locale', hourCycle: 'locale'};
  await f.db.pool.query('UPDATE admin_site_settings SET settings=settings || $1::jsonb',
    [JSON.stringify({regionalFormats, timeZone: 'Pacific/Auckland'})]);
  const inherited = await timesheet();
  assert.equal(inherited.week, '2026-12-06');
  assert.equal(inherited.days.at(-1), '2026-12-12');
  assert.equal(inherited.zone, 'Pacific/Auckland');
  await rejected(await f.request(f.member, '/worklog/timesheet?week=0001-01-01'), 400, 'INVALID_INPUT');
  const earliest = await response<WorklogTimesheet>(await f.request(f.member, '/worklog/timesheet?week=0001-01-07'), 200);
  assert.equal(earliest.week, '0001-01-07');
  await response(await f.request(f.member, '/profile', 'PATCH', {
    name: 'Инна Рыбакова', language: 'ru', theme: 'system', regionalFormatsVersion: 1,
    regionalFormats: {...regionalFormats, firstDayOfWeek: 6},
  }), 200);
  assert.equal((await timesheet()).week, '2026-12-05');
});
