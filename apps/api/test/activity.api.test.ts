import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type StreamEntry = {id: string; key: string; kind: string; person: {id: string}};
type Summary = {
  total: number;
  overview: {created: number; updated: number; completed: number; due: number};
  status: {name: string; count: number}[];
  priority: {name: string; count: number}[];
  type: {name: string; count: number}[];
  assignee: {id: string | null; count: number}[];
};

test('project and user activity page through readable events after issue access changes', async t => {
  const f = await issueFixture(t);
  const projectPath = '/projects/' + f.main.id + '/views/activity';
  const title = 'Сверить документы зимней поставки';
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {title: title + ' на складе'}), 200);
  const body = 'В накладной указан внутренний номер поставщика 249872.';
  await response(await f.request(f.member, '/issues/' + issue.key + '/comments', 'POST', {body}), 201);
  const stream = (path: string) => f.request(f.viewer, path).then(result => response<Page<StreamEntry>>(result, 200));
  const first = await stream(projectPath + '?limit=1');
  assert.deepEqual(first.items.map(item => [item.kind, item.key]), [['commented', issue.key]]);
  assert.ok(first.nextCursor);
  const following = await stream(projectPath + '?cursor=' + first.nextCursor);
  assert.deepEqual(following.items.map(item => item.kind), ['updated', 'created']);
  assert.doesNotMatch(JSON.stringify(first), /249872/);
  assert.deepEqual((await stream('/views/activity?personId=' + f.member.id)).items.map(item => item.kind),
    ['commented', 'updated', 'created']);
  assert.deepEqual((await stream('/views/activity')).items, []);
  assert.deepEqual((await response<Page<StreamEntry>>(await f.request(f.member, '/views/activity'), 200)).items
    .map(item => item.person.id), Array(3).fill(f.member.id));
  const read = await response<{secret: string}>(await f.request(f.viewer, '/profile/tokens', 'POST', {
    name: 'Дежурный монитор отгрузок', scopes: ['read'],
  }), 201);
  assert.deepEqual((await response<Page<StreamEntry>>(await fetch(f.base + projectPath, {
    headers: {authorization: 'Bearer ' + read.secret},
  }), 200)).items.map(item => item.kind), ['commented', 'updated', 'created']);
  await rejected(await f.request(f.outsider, projectPath), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/projects/' + randomUUID() + '/views/activity'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, projectPath + '?personId=неизвестно'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, projectPath + '?kind=worklog'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, projectPath + '?kind=created&cursor=' + first.nextCursor), 400, 'INVALID_INPUT');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Внутренние накладные', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual((await stream(projectPath + '?cursor=' + first.nextCursor)).items, []);
  assert.deepEqual((await stream('/views/activity?personId=' + f.member.id)).items, []);
  assert.ok((await response<Page<StreamEntry>>(await f.request(f.admin, projectPath), 200)).items.length >= 3);
});

test('project summary counts visible issues in every section and localizes the group labels', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/views/summary';
  const dueDate = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Принять поставку в третьем терминале', assigneeId: f.member.id, dueDate,
  }), 201);
  const secret = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Подготовить заявку на проверку контрагента',
  }), 201);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Руководители', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);
  const visible = await response<Summary>(await f.request(f.viewer, path), 200);
  assert.equal(visible.total, 1);
  assert.deepEqual(visible.overview, {created: 1, updated: 1, completed: 0, due: 1});
  assert.deepEqual(visible.status.map(group => [group.name, group.count]), [[issue.status.name, 1]]);
  assert.deepEqual(visible.priority.map(group => [group.name, group.count]), [[issue.priority.name, 1]]);
  assert.deepEqual(visible.type.map(group => [group.name, group.count]), [[issue.type.name, 1]]);
  assert.deepEqual(visible.assignee.map(group => [group.id, group.count]), [[f.member.id, 1]]);
  await response(await f.request(f.viewer, '/profile', 'PATCH', {language: 'de'}), 200);
  const germanIssue = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  const germanSummary = await response<Summary>(await f.request(f.viewer, path), 200);
  assert.equal(germanIssue.status.name, 'Zu erledigen');
  assert.deepEqual(germanSummary.status.map(group => [group.name, group.count]), [[germanIssue.status.name, 1]]);
  assert.deepEqual(germanSummary.priority.map(group => [group.name, group.count]), [[germanIssue.priority.name, 1]]);
  assert.deepEqual(germanSummary.type.map(group => [group.name, group.count]), [[germanIssue.type.name, 1]]);
  assert.equal((await response<Summary>(await f.request(f.admin, path), 200)).total, 2);
  assert.equal((await response<Summary>(await f.request(f.viewer, path + '?assigneeId=unassigned'), 200)).total, 0);
  assert.equal((await response<Summary>(await f.request(f.viewer, path + '?from=1999-01-01&through=1999-01-02'), 200)).total, 0);
  const scopedActivity = '/projects/' + f.main.id + '/views/activity?assigneeId=unassigned';
  assert.deepEqual(await response<Page<StreamEntry>>(await f.request(f.viewer, scopedActivity), 200),
    {items: [], nextCursor: null});
  assert.deepEqual((await response<Page<StreamEntry>>(await f.request(f.admin, scopedActivity), 200)).items
    .map(item => item.key), [secret.key]);
  const pastActivity = scopedActivity + '&from=1999-01-01&through=1999-01-02';
  assert.deepEqual((await response<Page<StreamEntry>>(await f.request(f.admin, pastActivity), 200)).items, []);
  await rejected(await f.request(f.viewer, path + '?typeId=неизвестно'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path + '?from=2025-01-02&through=2025-01-01'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, '/projects/' + randomUUID() + '/views/summary'), 404, 'NOT_FOUND');
});
