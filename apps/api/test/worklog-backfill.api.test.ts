import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, Page, QueryIssue, TimeTrackingReport, Worklog, WorklogTimesheet} from '@taskcup/shared';
import {tokenHash} from '../src/core';
import {backfillFixture, drainBackfills} from './backfill-fixture';
import {rejected, response} from './issues-fixture';

const issueId = (number: number) => '11000000-0000-4000-8000-' + String(number).padStart(12, '0');
const entryId = (number: number) => '22000000-0000-4000-8000-' + String(number).padStart(12, '0');
const startedAt = '2026-11-23T08:30:00.000Z';

test('legacy worklogs keep projects, estimates, spent time and subtask sums across resumed fills and live edits', async t => {
  const tokens = Array.from({length: 3}, () => randomBytes(32).toString('hex'));
  const projectId = '33000000-0000-4000-8000-000000000001';
  const fixture = await backfillFixture(t, '1902', async pool => {
    const {rows: [admin, viewer, outsider]} = await pool.query<{id: string}>(`
      INSERT INTO users(name,email) VALUES
        ('Инна Воронова','foreman@example.test'),('Павел Кротов','observer@example.test'),
        ('Егор Серов','contractor@example.test') RETURNING id`);
    await pool.query(
      "INSERT INTO projects(id,key,name,lead_id) VALUES($1,'SHIFT','Учёт вечерней смены',$2)", [projectId, admin!.id],
    );
    await pool.query("INSERT INTO project_members VALUES($1,$2,'admin'),($1,$3,'viewer')", [projectId, admin!.id, viewer!.id]);
    await pool.query(`INSERT INTO sessions(user_id,token_hash,expires_at)
      SELECT person,token,now()+interval '1 day' FROM unnest($1::uuid[],$2::text[]) s(person,token)`,
    [[admin!.id, viewer!.id, outsider!.id], tokens.map(tokenHash)]);
    await pool.query(`INSERT INTO issues(id,project_id,number,type_id,status_id,priority_id,title,author_id)
      SELECT batch.id,$1,n,t.id,s.id,p.id,'Сверка заявок смены № '||n,$2
      FROM unnest($3::uuid[]) WITH ORDINALITY batch(id,n)
      JOIN issue_types t ON t.project_id=$1 AND t.is_default
      JOIN issue_statuses s ON s.project_id=$1 AND s.is_default
      CROSS JOIN issue_priorities p WHERE p.is_default`,
    [projectId, admin!.id, Array.from({length: 510}, (_, i) => issueId(i + 1))]);
    await pool.query(`UPDATE issues i SET parent_id=$2,type_id=t.id
      FROM issue_types t WHERE t.project_id=i.project_id AND t.subtask AND i.id=$1`, [issueId(501), issueId(1)]);
    await pool.query(`INSERT INTO worklog_estimates(issue_id,original_seconds,remaining_seconds)
      VALUES($1,21600,18000),($2,10800,5400)`, [issueId(1), issueId(501)]);
    await pool.query(`INSERT INTO worklog_entries(id,issue_id,author_id,seconds,started_at,comment,restriction)
      SELECT logs.id,i.id,CASE WHEN i.number IN (1,501) THEN $2::uuid ELSE $3::uuid END,
        CASE i.number WHEN 1 THEN 3600 WHEN 501 THEN 5400 ELSE 60 END,$4,
        CASE i.number WHEN 501 THEN 'Закрытая сверка табелей' ELSE 'Проверка накладных' END,
        CASE i.number WHEN 501 THEN 'role:admin' END
      FROM unnest($5::uuid[]) WITH ORDINALITY logs(id,n) JOIN issues i ON i.project_id=$1 AND i.number=logs.n`,
    [projectId, admin!.id, viewer!.id, startedAt, Array.from({length: 510}, (_, i) => entryId(i + 1))]);
  });
  const request = (path: string, actor = 0, method = 'GET', body?: unknown) => fetch(fixture.base + path, {
    method,
    headers: {cookie: 'taskcup_session=' + tokens[actor], origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const query = (q: string, actor = 0) => request('/query/search?' + new URLSearchParams({
    q: 'project = SHIFT AND ' + q, columns: 'originalEstimate,timeSpent,workRatio,aggregateTimeSpent',
  }), actor).then(res => response<Page<QueryIssue>>(res, 200)).then(page => page.items.map(({key, values}) => ({key, values})));
  const {rows: [board]} = await fixture.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [projectId]);
  const weekPath = '/worklog/timesheet?week=2026-11-23&projectId=' + projectId;
  const reportPath = '/boards/' + board!.id + '/reports?kind=timeTracking&issues=incomplete&sort=leastComplete';
  const week = (extra = '') => request(weekPath + extra).then(res => response<WorklogTimesheet>(res, 200));
  const report = (extra = '') => request(reportPath + extra, 1).then(res => response<TimeTrackingReport>(res, 200));
  const snapshots = async () => ({
    card: (await response<Issue>(await request('/issues/SHIFT-1', 1), 200)).extensions,
    timeSearch: await query('timeSpent >= 1h ORDER BY workRatio DESC'),
    rollupSearch: await query('aggregateTimeSpent > 2h ORDER BY aggregateOriginalEstimate DESC'),
    privateSearch: await query('worklogComment ~ "Закрытая"'),
    viewerSearch: await query('worklogComment ~ "Закрытая"', 1),
    week: await week(),
    report: await report(),
  });
  const before = await snapshots();
  assert.equal(before.card?.originalEstimate, 21600);
  assert.equal(before.card?.remainingEstimate, 18000);
  assert.equal(before.card?.aggregateOriginalEstimate, 32400);
  assert.equal(before.card?.aggregateTimeSpent, 9000);
  assert.deepEqual(before.timeSearch.map(({key}) => key), ['SHIFT-501', 'SHIFT-1']);
  assert.deepEqual(before.rollupSearch.map(({key}) => key), ['SHIFT-1']);
  assert.deepEqual(before.privateSearch.map(({key}) => key), ['SHIFT-501']);
  assert.deepEqual(before.viewerSearch, []);
  assert.equal(before.week.totalSeconds, 9000);
  assert.equal(before.report.totals.timeSpent, 9000);
  const privateEntry = '/issues/SHIFT-501/worklogs/' + entryId(501);
  assert.deepEqual(await response(await request(privateEntry, 1), 404),
    await response(await request('/issues/SHIFT-501/worklogs/' + entryId(999), 1), 404));
  await rejected(await request(privateEntry, 2), 404, 'NOT_FOUND');
  await rejected(await request('/issues/SHIFT-501/worklogs/мусор'), 400, 'INVALID_INPUT');

  const projects = 'worklog.entry_projects';
  const totals = 'worklog.issue_totals';
  for (const name of [projects, totals])
    assert.deepEqual(await fixture.progress(name), {last_id: null, completed: false}, name + ' must be pending after migration');
  const nextPortion = async (name: string, expected: string) => {
    const worker = fixture.worker();
    for (let n = 0; n < 50 && !(await fixture.progress(name))?.last_id; n++)
      assert.equal(await worker.step(), true);
    assert.deepEqual(await fixture.progress(name), {last_id: expected, completed: false});
  };
  await nextPortion(projects, entryId(500));
  assert.deepEqual(await snapshots(), before);
  const firstWeekPage = await week('&limit=1');
  assert.ok(firstWeekPage.nextCursor);
  const newLog = '/issues/SHIFT-1/worklogs';
  const added = await response<Worklog>(await request(newLog, 0, 'POST', {
    seconds: 660, startedAt, comment: 'Досверили остатки', adjustment: {mode: 'leave'},
  }), 201);
  assert.deepEqual((await fixture.db.pool.query(
    'SELECT id,project_id FROM worklog_entries WHERE id IN ($1,$2) ORDER BY project_id NULLS LAST',
    [added.id, entryId(501)],
  )).rows, [{id: added.id, project_id: projectId}, {id: entryId(501), project_id: null}]);
  const withNewEntry = await snapshots();
  assert.equal(withNewEntry.week.totalSeconds, 9660);
  await fixture.fill(projects, fixture.worker());
  assert.equal((await fixture.progress(projects))?.last_id, entryId(510));
  assert.deepEqual((await week('&limit=1&cursor=' + firstWeekPage.nextCursor)).items.map(({id}) => id), [issueId(501)]);
  assert.deepEqual(await snapshots(), withNewEntry);

  await nextPortion(totals, issueId(500));
  assert.deepEqual(await snapshots(), withNewEntry);
  await response(await request(privateEntry, 0, 'PATCH', {seconds: 4800, adjustment: {mode: 'leave'}}), 200);
  await response(await request('/issues/SHIFT-501', 0, 'PATCH', {extensions: {remainingEstimate: 4200}}), 200);
  await response(await request(newLog + '/' + added.id, 0, 'PATCH', {seconds: 780, adjustment: {mode: 'leave'}}), 200);
  const midway = await snapshots();
  assert.equal(midway.card?.timeSpent, 4380);
  assert.equal(midway.card?.aggregateRemainingEstimate, 22200);
  assert.equal(midway.card?.aggregateTimeSpent, 9180);
  assert.equal(midway.week.totalSeconds, 9180);
  const firstReportPage = await report('&limit=1');
  assert.ok(firstReportPage.nextCursor);
  await fixture.fill(totals, fixture.worker());
  assert.equal((await fixture.progress(totals))?.last_id, issueId(510));
  assert.deepEqual((await report('&limit=1&cursor=' + firstReportPage.nextCursor)).items.map(({id}) => id), [issueId(501)]);
  assert.deepEqual(await snapshots(), midway);
  const {rows} = await fixture.db.pool.query('SELECT count(*)::int AS entries,count(project_id)::int AS assigned FROM worklog_entries');
  assert.deepEqual(rows, [{entries: 511, assigned: 511}]);
  await drainBackfills(fixture.worker());
  assert.equal((await fixture.db.pool.query(`
    SELECT FROM pg_attribute WHERE attrelid='worklog_entries'::regclass
      AND attname='project_id' AND attnotnull`)).rowCount, 1);
});
