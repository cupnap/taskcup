import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, TimeTrackingReport, UserWorkloadReport, VersionWorkloadReport} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('worklog reports follow a saved board filter across projects and its public scope', async t => {
  const f = await issueFixture(t);
  const second = await f.project('WAGON');
  const {id: versionId} = await response<{id: string}>(await f.request(f.admin, '/projects/' + second.id + '/versions', 'POST', {
    name: 'Вторая поставка',
  }), 201);
  const create = async (projectId: string, labels: string[], hours: number) => response<Issue>(await f.request(f.admin,
    '/projects/' + projectId + '/issues', 'POST', {title: 'Сверка состава ' + hours, labels, assigneeId: f.admin.id,
      extensions: {remainingEstimate: hours * 3600, ...(projectId === second.id ? {fixVersions: [versionId]} : {})}},
  ), 201);
  const local = await create(f.main.id, ['сверка'], 1);
  const remote = await create(second.id, ['сверка'], 2);
  await create(f.main.id, [], 4);
  await create(second.id, [], 8);
  const {id: filterId} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Проверка вагонов', q: 'labels = "сверка"', share: {kind: 'all'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Составы на сверку', kind: 'kanban', filterId,
  }), 201);
  const path = '/boards/' + board.id + '/reports?kind=';
  const times = () => f.request(f.admin, path + 'timeTracking&issues=all');
  const report = await response<TimeTrackingReport>(await times(), 200);
  assert.deepEqual(report.items.map(i => i.id).sort(), [local.id, remote.id].sort());
  assert.equal(report.totals.remainingEstimate, 10800);
  const workload = await response<UserWorkloadReport>(await f.request(f.admin, path + 'userWorkload&userId=' + f.admin.id), 200);
  assert.equal(workload.totals.remainingEstimate, 10800);
  const version = await response<VersionWorkloadReport>(await f.request(f.admin, path + 'versionWorkload&versionId=' + versionId), 200);
  assert.deepEqual(version.items.map(i => i.key), [remote.key]);
  assert.equal(version.totals.remainingEstimate, 7200);

  await f.db.pool.query('UPDATE policy_settings SET anonymous=true');
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {share: {kind: 'public', id: f.main.id}}), 200);
  const published = await response<TimeTrackingReport>(await times(), 200);
  assert.deepEqual(published.items.map(i => i.id), [local.id]);
  assert.equal(published.totals.remainingEstimate, 3600);
  await response(await f.request(f.admin, path + 'versionWorkload&versionId=' + versionId), 404);
});
