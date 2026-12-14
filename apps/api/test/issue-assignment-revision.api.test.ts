import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('assignee comparison serializes competing assignments and preserves visibility and validation', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Проверить накладные ночной смены', assigneeId: null,
  }), 201);
  const path = '/issues/' + issue.key;
  const patch = {assigneeId: f.member.id, expectedAssigneeId: null};
  await rejected(await f.request(f.viewer, path, 'PATCH', patch), 403, 'FORBIDDEN');
  const hidden = await response(await f.request(f.outsider, path, 'PATCH', patch), 404);
  assert.deepEqual(await response(await f.request(f.outsider, '/issues/' + f.main.key + '-2147483647', 'PATCH', patch), 404), hidden);
  await rejected(await f.request(f.admin, path, 'PATCH', {...patch, expectedAssigneeId: 'мусор'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'PATCH', {expectedAssigneeId: null}), 400, 'INVALID_INPUT');

  const attempts = await Promise.all([
    f.request(f.admin, path, 'PATCH', {assigneeId: f.admin.id, expectedAssigneeId: null}),
    f.request(f.member, path, 'PATCH', patch),
  ]);
  assert.deepEqual(attempts.map(({status}) => status).sort(), [200, 409]);
  const assigned = await response<Issue>(attempts.find(({status}) => status === 200)!, 200);
  assert.ok([f.admin.id, f.member.id].includes(assigned.assigneeId ?? ''));
  await rejected(attempts.find(({status}) => status === 409)!, 409, 'CONFLICT');
  assert.equal((await response<Issue>(await f.request(f.admin, path), 200)).assigneeId, assigned.assigneeId);
  const history = await response<Page<IssueHistory>>(await f.request(f.admin, path + '/history'), 200);
  assert.equal(history.items.filter(row => row.field === 'assigneeId').length, 1);
  const operation = await response<{paths: Record<string, {patch: {
    requestBody: {content: {'application/json': {schema: {properties: Record<string, unknown>}}}};
    responses: Record<string, unknown>;
  }}>}>(await fetch(f.base + '/openapi.json'), 200);
  const assignment = operation.paths['/issues/{issueKey}']?.patch;
  assert.ok(assignment?.requestBody.content['application/json'].schema.properties.expectedAssigneeId);
  assert.ok(assignment.responses['409']);
});
