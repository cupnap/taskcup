import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, Issue, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('adding a board column preserves the approval policy on existing statuses', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const board = await response<Board>(await f.request(f.admin, project + '/boards',
    'POST', {name: 'Контроль оплаты', kind: 'business'}), 201);
  const flow = project + '/workflow';
  const original = await response<WorkflowState>(await f.request(f.admin, flow), 200);
  const initial = original.live.workflows[0]!.initialStatusId;
  const approved = original.live.statuses.find(status => status.category === 'done')!;
  const draft = await response<WorkflowState>(await f.request(f.admin, flow + '/draft', 'PUT', {
    version: original.version,
    scheme: {...original.live, workflows: original.live.workflows.map(workflow => ({...workflow,
      transitions: [...workflow.transitions.filter(edge => edge.to !== approved.id), {
        from: initial, to: approved.id, name: 'Подтвердить оплату', permission: 'workflow.manage',
        requiredFields: ['description'], assignment: 'current',
      }],
    }))},
  }), 200);
  const before = await response<WorkflowState>(await f.request(f.admin, flow + '/publish', 'POST', {version: draft.version}), 200);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить платёжное поручение'}), 201);
  const url = '/issues/' + issue.key;
  await rejected(await f.request(f.member, url, 'PATCH', {statusId: approved.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  const path = '/boards/' + board.id;
  const current = await response<Board>(await f.request(f.admin, path), 200);
  const changed = await response<Board>(await f.request(f.admin, path + '/statuses', 'POST', {
    version: current.version, name: 'Сверка счёта', category: 'in_progress',
  }), 201);
  const staged = changed.statuses.find(status => status.name === 'Сверка счёта')!;
  await response(await f.request(f.member, url, 'PATCH', {statusId: staged.id}), 200);
  await rejected(await f.request(f.member, url, 'PATCH', {statusId: approved.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  const after = await response<WorkflowState>(await f.request(f.admin, flow), 200);
  assert.deepEqual(after.live.workflows[0]!.transitions, [
    ...before.live.workflows[0]!.transitions, {from: null, to: staged.id, name: staged.name},
  ]);
  const missingDescription = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать аванс за упаковку',
  }), 201);
  await rejected(await f.request(f.admin, '/issues/' + missingDescription.key, 'PATCH',
    {statusId: approved.id}), 422, 'WORKFLOW_REQUIRED_FIELD');
  const approvable = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Оплатить доставку оборудования', description: 'Получены накладная и подписанный акт.',
  }), 201);
  const accepted = await response<Issue>(await f.request(f.admin, '/issues/' + approvable.key, 'PATCH',
    {statusId: approved.id}), 200);
  assert.equal(accepted.statusId, approved.id);
  assert.equal(accepted.assigneeId, f.admin.id);
});
