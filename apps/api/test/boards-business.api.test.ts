import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('adding a business column publishes its workflow status once and honors board and workflow access', async t => {
  const ctx = await issueFixture(t);
  const project = '/projects/' + ctx.main.id;
  const board = await response<Board>(await ctx.request(ctx.admin, project + '/boards', 'POST',
    {name: 'Согласование поставок', kind: 'business'}), 201);
  const mirror = await response<Board>(await ctx.request(ctx.admin, project + '/boards', 'POST',
    {name: 'Обзор согласований', kind: 'business'}), 201);
  const path = '/boards/' + board.id + '/statuses';
  const input = {version: board.version, name: 'На согласовании', category: 'in_progress'};
  await rejected(await ctx.request(ctx.member, path, 'POST', input), 403, 'FORBIDDEN');
  await rejected(await ctx.request(ctx.outsider, path, 'POST', input), 404, 'NOT_FOUND');
  await rejected(await ctx.request(ctx.admin, path, 'POST', {...input, name: '\u0000'}), 400, 'INVALID_INPUT');

  const before = await response<WorkflowState>(await ctx.request(ctx.admin, project + '/workflow'), 200);
  const draft = await response<WorkflowState>(await ctx.request(ctx.admin, project + '/workflow/draft', 'PUT',
    {version: before.version, scheme: before.live}), 200);
  await rejected(await ctx.request(ctx.admin, path, 'POST', input), 409, 'BOARD_WORKFLOW_COMPLEX');
  await response(await ctx.request(ctx.admin, project + '/workflow/publish', 'POST', {version: draft.version}), 200);
  const attempts = await Promise.all([ctx.request(ctx.admin, path, 'POST', input), ctx.request(ctx.admin, path, 'POST', input)]);
  assert.deepEqual(attempts.map(result => result.status).sort(), [201, 409]);
  const updated = await response<Board>(attempts.find(result => result.status === 201)!, 201);
  const destination = updated.columns.find(column => column.name === input.name);
  assert.ok(destination);
  const statusId = destination.statusIds[0]!;
  const workflow = await response<WorkflowState>(await ctx.request(ctx.admin, project + '/workflow'), 200);
  assert.ok(workflow.live.statuses.some(status => status.id === statusId));
  const mirrored = await response<Board>(await ctx.request(ctx.viewer, '/boards/' + mirror.id), 200);
  assert.ok(mirrored.columns.some(column => column.statusIds.includes(statusId)));
  assert.equal(mirrored.version, mirror.version + 1);
  const issue = await response<Issue>(await ctx.request(ctx.member, ctx.list, 'POST', {title: 'Согласовать график рейсов'}), 201);
  await response(await ctx.request(ctx.member, '/boards/' + board.id + '/move', 'POST',
    {version: updated.version, issueIds: [issue.id], columnId: destination.id}), 200);
  const moved = await response<Issue>(await ctx.request(ctx.viewer, '/issues/' + issue.key), 200);
  assert.equal(moved.statusId, statusId);
});

test('ordinary workflow renames and removals synchronize every business board', async t => {
  const ctx = await issueFixture(t);
  const project = '/projects/' + ctx.main.id;
  const board = await response<Board>(await ctx.request(ctx.admin, project + '/boards', 'POST',
    {name: 'Сверка счетов', kind: 'business'}), 201);
  const path = '/boards/' + board.id;
  const added = await response<Board>(await ctx.request(ctx.admin, path + '/statuses', 'POST',
    {version: board.version, name: 'Проверка ведомости', category: 'in_progress'}), 201);
  const status = added.statuses.find(status => status.name === 'Проверка ведомости')!;
  const columnId = added.columns.find(column => column.statusIds.includes(status.id))!.id;
  const flowPath = project + '/workflow';
  const current = await response<WorkflowState>(await ctx.request(ctx.admin, flowPath), 200);
  const publish = async (version: number, scheme: WorkflowState['live']) => {
    const {version: pending} = await response<WorkflowState>(await ctx.request(ctx.admin, flowPath + '/draft',
      'PUT', {version, scheme}), 200);
    return response<WorkflowState>(await ctx.request(ctx.admin, flowPath + '/publish', 'POST', {version: pending}), 200);
  };
  const rename = 'На проверке у бухгалтера';
  const renamed = await publish(current.version, {...current.live, statuses: current.live.statuses.map(item =>
    item.id === status.id ? {...item, name: rename} : item)});
  const afterRename = await response<Board>(await ctx.request(ctx.viewer, path), 200);
  assert.equal(afterRename.columns.find(column => column.id === columnId)?.name, rename);
  assert.equal(afterRename.version, added.version + 1);
  await publish(renamed.version, {
    statuses: renamed.live.statuses.filter(item => item.id !== status.id),
    workflows: renamed.live.workflows.map(flow => ({...flow, statusIds: flow.statusIds.filter(id => id !== status.id),
      transitions: flow.transitions.filter(edge => edge.from !== status.id && edge.to !== status.id)})),
  });
  const afterRemoval = await response<Board>(await ctx.request(ctx.viewer, path), 200);
  assert.ok(afterRemoval.columns.every(column => column.id !== columnId));
  assert.equal(afterRemoval.version, afterRename.version + 1);
});
