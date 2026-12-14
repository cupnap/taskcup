import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Issue, IssueOptions, ReleaseVersion} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Week = {
  week: string; days: string[]; zone: string;
  items: {id: string; seconds: number[]; totalSeconds: number}[];
  nextCursor: string | null; dayTotals: number[]; totalSeconds: number;
};
type TimeReport = {
  items: {id: string; originalEstimate: number | null; remainingEstimate: number | null; timeSpent: number;
    accuracy: number | null; aggregateOriginalEstimate: number | null; aggregateRemainingEstimate: number | null;
    aggregateTimeSpent: number; aggregateAccuracy: number | null}[];
  nextCursor: string | null;
  totals: {originalEstimate: number; remainingEstimate: number; timeSpent: number; accuracy: number; done: number; count: number};
};
type Workload = {
  items: {id: string; count?: number; remainingEstimate: number | null}[];
  totals: {count: number; remainingEstimate: number};
  assignees?: {assignee: {id: string} | null; count: number; remainingEstimate: number}[];
  nextCursor: string | null;
};

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const {rows: [board]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const reportPath = '/boards/' + board!.id + '/reports';
  const create = async (title: string, extensions: Record<string, unknown> = {}, fields: Partial<Issue> = {}) =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, extensions, ...fields}), 201);
  const log = async (actor: IssueTestUser, issue: Issue, startedAt: string, seconds: number, visibility?: {kind: string; id: string}) =>
    response<{id: string}>(await f.request(actor, '/issues/' + issue.key + '/worklogs', 'POST', {
      seconds, startedAt, visibility, comment: 'Сверка сопроводительных документов', adjustment: {mode: 'leave'},
    }), 201);
  async function hide(issue: Issue) {
    await f.db.pool.query(
      `WITH level AS (
        INSERT INTO permission_levels(project_id,name,principals) VALUES ($1,$3,ARRAY['role:admin']) RETURNING id
      ) UPDATE issues SET security_level_id=level.id FROM level WHERE issues.id=$2`,
      [f.main.id, issue.id, 'Бухгалтерская проверка ' + issue.key],
    );
  }
  async function version(name: string, projectId = f.main.id) {
    return response<ReleaseVersion>(await f.request(f.admin, '/projects/' + projectId + '/versions', 'POST', {name}), 201);
  }
  return {...f, reportPath, create, log, hide, version};
}

test('weekly timesheet uses local DST boundaries, filters hidden work and totals all keyset pages', async t => {
  const f = await fixture(t);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.member.id]);
  const first = await f.create('Проверить документы к приёмке в Севильи');
  const second = await f.create('Провести инвентаризацию');
  const hidden = await f.create('Завершить служебную проверку');
  const outside = await f.project('OUT', f.member);
  const outsideIssue = await response<Issue>(await f.request(f.member, '/projects/' + outside.id + '/issues', 'POST',
    {title: 'Сверить остатки на втором складе'}), 201);
  const group = await f.db.pool.query<{id: string}>("INSERT INTO permission_groups(name) VALUES('Группа инвентаризации') RETURNING id");
  const groupId = group.rows[0]!.id;
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [groupId, f.member.id]);
  await f.log(f.member, first, '2026-10-18T20:59:59Z', 240);
  await f.log(f.member, first, '2026-10-18T21:00:00Z', 1800);
  const secondLog = await f.log(f.member, second, '2026-10-25T21:59:59Z', 5400);
  await f.log(f.member, second, '2026-10-25T22:00:00Z', 720);
  await f.log(f.admin, first, '2026-10-20T06:00:00Z', 660);
  await f.log(f.member, first, '2026-10-20T06:00:00Z', 360, {kind: 'group', id: groupId});
  await f.log(f.member, hidden, '2026-10-24T06:00:00Z', 600);
  await f.log(f.member, outsideIssue, '2026-10-24T06:00:00Z', 900);
  await f.hide(hidden);

  const path = '/worklog/timesheet?week=2026-10-22&projectId=' + f.main.id;
  const initial = await response<Week>(await f.request(f.member, path + '&limit=1'), 200);
  assert.equal(initial.week, '2026-10-19');
  assert.equal(initial.zone, 'Europe/Athens');
  assert.deepEqual(initial.days, ['2026-10-19', '2026-10-20', '2026-10-21', '2026-10-22', '2026-10-23', '2026-10-24', '2026-10-25']);
  assert.deepEqual(initial.dayTotals, [1800, 360, 0, 0, 0, 0, 5400]);
  assert.equal(initial.totalSeconds, 7560);
  assert.equal(initial.items[0]?.id, first.id);
  assert.equal(initial.items[0]?.totalSeconds, 2160);
  assert.ok(initial.nextCursor);
  const tail = await response<Week>(await f.request(f.member, path + '&limit=1&cursor=' + initial.nextCursor), 200);
  assert.deepEqual(tail.items.map(item => [item.id, item.seconds]), [[second.id, [0, 0, 0, 0, 0, 0, 5400]]]);
  assert.equal(tail.totalSeconds, initial.totalSeconds);
  assert.equal(tail.nextCursor, null);
  const ownGlobal = await response<Week>(await f.request(f.admin, '/worklog/timesheet?week=2026-10-19'), 200);
  assert.equal(ownGlobal.totalSeconds, 660);
  const global = await response<Week>(await f.request(f.member, '/worklog/timesheet?week=2026-10-19'), 200);
  assert.deepEqual(global.dayTotals, [1800, 360, 0, 0, 0, 900, 5400]);
  assert.equal(global.totalSeconds, 8460);

  // The issue remains visible after the worklog group grant has been revoked.
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [groupId, f.member.id]);
  const afterRevocation = await response<Week>(await f.request(f.member, path), 200);
  assert.deepEqual(afterRevocation.dayTotals, [1800, 0, 0, 0, 0, 0, 5400]);
  await response(await f.request(f.member, '/issues/' + second.key + '/worklogs/' + secondLog.id, 'DELETE',
    {adjustment: {mode: 'leave'}}), 204);
  const exhausted = await response<Week>(await f.request(f.member, path + '&limit=1&cursor=' + initial.nextCursor), 200);
  assert.deepEqual(exhausted.items, []);
  assert.deepEqual(exhausted.dayTotals, [1800, 0, 0, 0, 0, 0, 0]);
  assert.equal(exhausted.totalSeconds, 1800);
  assert.equal(exhausted.nextCursor, null);
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, '/worklog/timesheet?projectId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, '/worklog/timesheet?week=2026-02-30'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, path + '&limit=-1'), 400, 'INVALID_INPUT');
});

test('time tracking report compares original, remaining and all logged time with subtask sums for a version', async t => {
  const f = await fixture(t);
  const version = await f.version('Осенняя приёмка');
  const otherProject = await f.project('OUT');
  const otherVersion = await f.version('Следующая поставка', otherProject.id);
  const first = await f.create('Сверить накладные', {originalEstimate: '5h', remainingEstimate: '2h', fixVersions: [version.id]});
  const second = await f.create('Согласовать дату отправки', {originalEstimate: '1h', remainingEstimate: 0, fixVersions: [version.id]});
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const typeId = types.find(type => type.subtask)!.id;
  const child = await f.create('Посчитать коробки', {originalEstimate: '1h', remainingEstimate: '15m', fixVersions: [version.id]},
    {parentId: first.id, typeId});
  const hidden = await f.create('Пересчитать стоимость недостачи', {originalEstimate: '4h', remainingEstimate: '3h'},
    {parentId: first.id, typeId});
  await f.create('Подготовить запись в журнале', {originalEstimate: '10h', affectedVersions: [version.id]});
  await f.log(f.member, first, '2026-10-23T10:00:00Z', 3600);
  await f.log(f.admin, first, '2026-10-24T10:00:00Z', 5400, {kind: 'role', id: 'admin'});
  await f.log(f.member, child, '2026-10-23T12:00:00Z', 1800);
  await f.hide(hidden);
  await f.db.pool.query(`UPDATE issues SET status_id=(SELECT id FROM issue_statuses
       WHERE project_id=$1 AND category='done' LIMIT 1) WHERE id=$2`, [f.main.id, second.id]);

  const path = f.reportPath + '?kind=timeTracking&versionId=' + version.id;
  const page = await response<TimeReport>(await f.request(f.viewer, path + '&limit=1'), 200);
  assert.deepEqual(page.items, [{id: first.id, key: first.key, title: first.title, done: false,
    originalEstimate: 18000, remainingEstimate: 7200, timeSpent: 9000, accuracy: -1800,
    aggregateOriginalEstimate: 21600, aggregateRemainingEstimate: 8100, aggregateTimeSpent: 10800, aggregateAccuracy: -2700}]);
  assert.ok(page.nextCursor);
  const tail = await response<TimeReport>(await f.request(f.viewer, path + '&cursor=' + page.nextCursor), 200);
  assert.deepEqual(tail.items.map(item => item.id), [second.id, child.id]);
  assert.deepEqual(page.totals, {originalEstimate: 25200, remainingEstimate: 8100, timeSpent: 10800, accuracy: -6300, done: 1, count: 3});
  assert.deepEqual(tail.totals, page.totals);
  const owner = await response<TimeReport>(await f.request(f.admin, path), 200);
  assert.equal(owner.totals.originalEstimate, 39600);
  assert.equal(owner.totals.timeSpent, 10800);
  assert.equal(owner.items[0]?.aggregateOriginalEstimate, 36000);
  await rejected(await f.request(f.viewer, f.reportPath + '?kind=timeTracking&versionId=' + otherVersion.id), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, f.reportPath + '?kind=timeTracking&versionId=bad'), 400, 'INVALID_INPUT');
  const hiddenBoard = await response(await f.request(f.outsider, path), 404);
  const missingBoard = await response(await f.request(f.outsider, '/boards/' + randomUUID() + '/reports?kind=timeTracking'), 404);
  assert.deepEqual(hiddenBoard, missingBoard);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='project.view'");
  const hiddenVersion = await response(await f.request(f.viewer, path), 404);
  const missingVersion = await response(await f.request(f.viewer, f.reportPath + '?kind=timeTracking&versionId=' + randomUUID()), 404);
  assert.deepEqual(hiddenVersion, missingVersion);
});

test('user and version workload reports group available unresolved issues and exclude hidden projects and assignments', async t => {
  const f = await fixture(t);
  const version = await f.version('Открытие склада');
  const first = await f.create('Передать пропуск дежурному', {remainingEstimate: '3h', fixVersions: [version.id]}, {assigneeId: f.member.id});
  const second = await f.create('Отметить коробки по цвету сканера', {remainingEstimate: '2h', fixVersions: [version.id]});
  const hiddenIssue = await f.create('Обновить ключи', {remainingEstimate: '7h', fixVersions: [version.id]}, {assigneeId: f.member.id});
  const done = await f.create('Установить оборудование', {remainingEstimate: '10h', fixVersions: [version.id]}, {assigneeId: f.member.id});
  await f.hide(hiddenIssue);
  await f.db.pool.query(`UPDATE issues SET status_id=(SELECT id FROM issue_statuses
       WHERE project_id=$1 AND category='done' LIMIT 1) WHERE id=$2`, [f.main.id, done.id]);
  const other = await f.project('OUT', f.member);
  await response(await f.request(f.member, '/projects/' + other.id + '/issues', 'POST', {
    title: 'Завершить подготовку второго склада', assigneeId: f.member.id, extensions: {remainingEstimate: '5h'},
  }), 201);

  const userPath = f.reportPath + '?kind=userWorkload&userId=' + f.member.id;
  const viewer = await response<Workload>(await f.request(f.viewer, userPath), 200);
  assert.deepEqual(viewer.items.map(row => [row.id, row.count, row.remainingEstimate]), [[f.main.id, 1, 10800]]);
  assert.deepEqual(viewer.totals, {count: 1, remainingEstimate: 10800});
  const member = await response<Workload>(await f.request(f.member, userPath + '&limit=1'), 200);
  assert.deepEqual(member.items.map(row => row.id), [other.id]);
  assert.ok(member.nextCursor);
  assert.deepEqual(member.totals, {count: 2, remainingEstimate: 28800});

  const result = await response<Workload>(await f.request(f.viewer, f.reportPath + '?kind=versionWorkload&versionId=' + version.id), 200);
  assert.deepEqual(result.items.map(row => row.id), [first.id, second.id]);
  assert.deepEqual(result.assignees?.map(row => [row.assignee?.id, row.count, row.remainingEstimate]),
    [[f.member.id, 1, 10800], [undefined, 1, 7200]]);
  assert.deepEqual(result.totals, {count: 2, remainingEstimate: 18000});
  await rejected(await f.request(f.viewer, f.reportPath + '?kind=userWorkload&userId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, f.reportPath + '?kind=versionWorkload'), 400, 'INVALID_INPUT');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='report.view'");
  await rejected(await f.request(f.viewer, userPath), 403, 'FORBIDDEN');
  await response(await f.request(f.member, userPath), 200);

  await f.db.pool.query('UPDATE worklog_settings SET enabled=false');
  await rejected(await f.request(f.member, userPath), 409, 'WORKLOG_DISABLED');
});

test('read scope tokens can fetch worklog reports and OpenAPI describes their models', async t => {
  const f = await fixture(t);
  const {secret} = await response<{secret: string}>(await f.request(f.member, '/profile/tokens', 'POST', {
    name: 'Сверка табелей', scopes: ['read'],
  }), 201);
  const get = async (path: string) => fetch(f.base + path, {headers: {authorization: 'Bearer ' + secret}});
  await response<Week>(await get('/worklog/timesheet'), 200);
  await response<TimeReport>(await get(f.reportPath + '?kind=timeTracking'), 200);

  type Operation = {
    'x-permission': string; 'x-token-scopes': string[];
    parameters: {name: string}[];
    responses: {'200': {content: {'application/json': {schema: unknown}}}};
  };
  const spec = await response<{paths: Record<string, {get: Operation}>}>(await f.request(f.member, '/openapi.json'), 200);
  const timesheet = spec.paths['/worklog/timesheet']?.get;
  const reports = spec.paths['/boards/{boardId}/reports']?.get;
  assert.equal(timesheet?.['x-permission'], 'worklog.timesheet.read');
  assert.ok(timesheet?.['x-token-scopes'].includes('read'));
  assert.ok(timesheet?.parameters.some(({name}) => name === 'week'));
  assert.ok(JSON.stringify(timesheet?.responses[200]).includes('dayTotals'));
  assert.ok(reports?.['x-token-scopes'].includes('read'));
  assert.deepEqual(reports?.parameters.map(({name}) => name).filter(name => ['kind', 'versionId', 'subtasks'].includes(name)),
    ['kind', 'versionId', 'subtasks']);
  const reportResponse = JSON.stringify(reports?.responses[200]);
  for (const kind of ['aggregateAccuracy', 'userWorkload', 'versionWorkload']) assert.ok(reportResponse.includes(kind));
});

test('version reports select subtask scope and order unfinished estimates by remaining time', async t => {
  const f = await fixture(t);
  const version = await f.version('Апрельская приёмка');
  const other = await f.version('Майская приёмка');
  const root = await f.create('Согласовать поставку', {originalEstimate: '5h', remainingEstimate: '2h', fixVersions: [version.id]});
  const pending = await f.create('Подтвердить работу смены', {originalEstimate: '6h', remainingEstimate: '6h', fixVersions: [version.id]});
  await f.create('Обновить нижний порог', {originalEstimate: '1h', remainingEstimate: 0, fixVersions: [version.id]});
  await f.create('Оценить укомплектованность', {remainingEstimate: '9h', fixVersions: [version.id]});
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const typeId = types.find(type => type.subtask)!.id;
  const same = await f.create('Внести накладные', {originalEstimate: '1h', fixVersions: [version.id]}, {parentId: root.id, typeId});
  const empty = await f.create('Снять показания', {originalEstimate: '2h'}, {parentId: root.id, typeId});
  const different = await f.create('Согласовать майские накладные', {originalEstimate: '3h', fixVersions: [other.id]}, {parentId: root.id, typeId});
  const timePath = f.reportPath + '?kind=timeTracking&versionId=' + version.id;
  const versionPath = f.reportPath + '?kind=versionWorkload&versionId=' + version.id;
  const base = await response<TimeReport>(await f.request(f.viewer, timePath), 200);
  assert.equal(base.items[0]?.aggregateOriginalEstimate, 39600);
  assert.equal(base.totals.originalEstimate, 64800);
  const noOther = await response<TimeReport>(await f.request(f.viewer, timePath + '&subtasks=sameOrUnversioned'), 200);
  assert.equal(noOther.items[0]?.aggregateOriginalEstimate, 28800);
  assert.equal(noOther.totals.originalEstimate, 54000);
  const sameOnly = await response<TimeReport>(await f.request(f.viewer, timePath + '&subtasks=sameVersion'), 200);
  assert.equal(sameOnly.items[0]?.aggregateOriginalEstimate, 21600);
  assert.equal(sameOnly.totals.originalEstimate, 46800);
  const least = await response<TimeReport>(await f.request(f.viewer, timePath + '&sort=leastComplete&issues=incomplete'), 200);
  assert.deepEqual(least.items.map(row => row.id), [pending.id, root.id, same.id]);
  assert.equal(least.totals.count, 3);
  const most = await response<TimeReport>(await f.request(f.viewer, timePath + '&sort=mostComplete&issues=incomplete'), 200);
  assert.deepEqual(most.items.map(row => row.id), [same.id, root.id, pending.id]);

  const versionLoad = await response<Workload>(await f.request(f.viewer, versionPath), 200);
  assert.ok(versionLoad.items.some(row => row.id === empty.id));
  assert.ok(versionLoad.items.some(row => row.id === different.id));
  const filtered = await response<Workload>(await f.request(f.viewer, versionPath + '&subtasks=sameOrUnversioned'), 200);
  assert.ok(filtered.items.some(row => row.id === empty.id));
  assert.ok(!filtered.items.some(row => row.id === different.id));
  await rejected(await f.request(f.viewer, timePath + '&subtasks=invalid'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.reportPath + '?kind=timeTracking&subtasks=sameVersion'), 400, 'INVALID_INPUT');
});
