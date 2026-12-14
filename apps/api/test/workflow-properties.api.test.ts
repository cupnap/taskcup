import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Board, Issue, IssueComment, IssueOpsArchiveJob, IssueOptions, Page, Sprint, WorkflowState} from '@taskcup/shared';
import {SprintDeletionWorker} from '../src/modules/boards/sprint-deletion';
import {issueFixture, rejected, response} from './issues-fixture';

async function projectFixture(t: TestContext) {
  const fixture = await issueFixture(t);
  const route = '/projects/' + fixture.main.id + '/workflow';
  const state = await response<WorkflowState>(await fixture.request(fixture.admin, route), 200);
  const [first, working] = state.live.statuses;
  assert.ok(first && working);
  const issue = await response<Issue>(await fixture.request(fixture.member, fixture.list, 'POST', {
    title: 'Утвердить список контейнеров',
    extensions: {storyPoints: 5},
  }), 201);
  const store = () => fixture.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [fixture.main.id, state.live]);
  const path = '/issues/' + issue.key;
  return {...fixture, first, working, issue, path, store};
}

test('status editability applies to normal fields, extensions and board ranking, and follows a successful transition', async t => {
  const f = await projectFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Разгрузка склада', kind: 'kanban',
  }), 201);
  f.first.properties = {editable: false};
  await f.store();

  const detail = await response<Issue>(await f.request(f.member, f.path), 200);
  assert.ok(!detail.actions.includes('issue.edit'));
  assert.ok(!detail.actions.includes('issue.assign'));
  assert.ok(!detail.actions.includes('board.rank'));
  assert.ok(detail.actions.includes('issue.transition'));
  await rejected(await f.request(f.member, f.path, 'PATCH', {title: 'Редактирование закрытой записи'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, f.path, 'PATCH', {extensions: {storyPoints: 13}}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, f.path, 'PATCH', {assigneeId: f.member.id}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, '/boards/' + board.id + '/move', 'POST', {
    version: board.version, issueIds: [f.issue.id],
  }), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, f.path, 'PATCH', {title: 'Неопознанная задача'}), 404, 'NOT_FOUND');

  await response(await f.request(f.member, f.path, 'PATCH', {statusId: f.working.id}), 200);
  const edited = await response<Issue>(await f.request(f.member, f.path, 'PATCH', {
    title: 'Данные для новой смены', extensions: {storyPoints: 13},
  }), 200);
  assert.equal(edited.title, 'Данные для новой смены');
  assert.equal(edited.extensions?.storyPoints, 13);
});

test('status permission properties intersect group, lead and user matches with existing grants', async t => {
  const f = await projectFixture(t);
  const {rows: [group]} = await f.db.pool.query<{id: string}>(
    'INSERT INTO permission_groups(name) VALUES($1) RETURNING id', ['Руководители смены'],
  );
  assert.ok(group);
  f.first.properties = {permissions: [
    {action: 'issue.comment', allow: [{kind: 'group', id: group.id}, {kind: 'lead'}]},
    {action: 'issue.edit', allow: [{kind: 'user', id: f.viewer.id}]},
  ]};
  await f.store();
  const comment = (who: typeof f.member) => f.request(who, f.path + '/comments', 'POST', {body: 'Сверил акты за ноябрь.'});
  await rejected(await comment(f.member), 403, 'FORBIDDEN');
  await response(await comment(f.admin), 201);
  await rejected(await f.request(f.viewer, f.path, 'PATCH', {title: 'Несанкционированное изменение'}), 403, 'FORBIDDEN');
  await f.db.pool.query('INSERT INTO permission_group_members(group_id,user_id) VALUES($1,$2)', [group.id, f.member.id]);
  await response(await comment(f.member), 201);
  await f.db.pool.query('DELETE FROM permission_group_members WHERE group_id=$1 AND user_id=$2', [group.id, f.member.id]);
  await rejected(await comment(f.member), 403, 'FORBIDDEN');
});

test('a queued bulk archive rechecks a workflow restriction published before delivery', async t => {
  const f = await projectFixture(t);
  const eligible = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Завершённая приёмка', statusId: f.working.id,
  }), 201);
  const endpoint = '/projects/' + f.main.id + '/issue-ops/archive';
  const held = await f.db.pool.connect();
  let job: IssueOpsArchiveJob;
  try {
    await held.query('BEGIN');
    await held.query("SELECT pg_advisory_xact_lock(hashtext('issue-ops.archive-jobs'))");
    job = await response<IssueOpsArchiveJob>(await f.request(f.admin, endpoint + '/bulk', 'POST', {
      keys: [f.issue.key, eligible.key],
    }), 202);
    f.first.properties = {permissions: [{action: 'issue-ops.archive', allow: []}]};
    await f.store();
  } finally {
    await held.query('ROLLBACK');
    held.release();
  }
  let progress = job;
  for (let attempt = 0; attempt < 100 && progress.state !== 'completed'; attempt++) {
    await delay(30);
    progress = await response<IssueOpsArchiveJob>(await f.request(f.admin, endpoint + '/jobs/' + job.id), 200);
    assert.notEqual(progress.state, 'failed');
  }
  assert.deepEqual([progress.state, progress.archived, progress.skipped], ['completed', 1, 1]);
  assert.equal((await response<Issue>(await f.request(f.member, f.path), 200)).archivedAt, undefined);
  assert.ok((await response<Issue>(await f.request(f.member, '/issues/' + eligible.key), 200)).archivedAt);
});

test('sprint deletion and its retry check workflow edit restrictions across work items', async t => {
  const f = await projectFixture(t);
  await f.app.get(SprintDeletionWorker).onModuleDestroy();
  const {items: [listed]} = await response<Page<Board>>(await f.request(f.member, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + listed!.id;
  const board = await response<Board>(await f.request(f.member, path), 200);
  const sprint = await response<Sprint>(await f.request(f.member, path + '/sprints', 'POST', {
    name: 'Повторная проверка комплекта',
  }), 201);
  await response(await f.request(f.member, path + '/move', 'POST', {
    version: board.version, issueIds: [f.issue.id], sprintId: sprint.id,
  }), 200);
  f.first.properties = {permissions: [{action: 'issue.edit', allow: [{kind: 'author'}]}]};
  await f.store();
  const deletion = path + '/sprints/' + sprint.id;
  await rejected(await f.request(f.admin, deletion, 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, deletion, 'DELETE'), 404, 'NOT_FOUND');
  const sprints = await response<Page<Sprint>>(await f.request(f.admin, path + '/sprints?status=planned'), 200);
  assert.ok(sprints.items.some(({id}) => id === sprint.id));
  await response(await f.request(f.member, deletion, 'DELETE'), 204);
  await f.db.pool.query("UPDATE board_sprint_deletions SET state='failed' WHERE sprint_id=$1", [sprint.id]);
  f.first.properties = {permissions: [{action: 'issue.edit', allow: [{kind: 'lead'}]}]};
  await f.store();
  await rejected(await f.request(f.member, deletion, 'DELETE'), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, deletion, 'DELETE'), 204);
  const {rows: [job]} = await f.db.pool.query(
    'SELECT state,actor_id FROM board_sprint_deletions WHERE sprint_id=$1', [sprint.id],
  );
  assert.deepEqual(job, {state: 'queued', actor_id: f.admin.id});
});

test('a non-editable status prevents direct flag and worklog writes while comments use their own permission', async t => {
  const f = await projectFixture(t);
  f.first.properties = {editable: false};
  await f.store();
  const worklog = {
    seconds: 480, startedAt: '2026-11-24T12:00:00Z', comment: 'Разбор двух накладных', adjustment: {mode: 'leave'},
  };
  await rejected(await f.request(f.member, f.path + '/flag', 'PUT', {}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, f.path + '/worklogs', 'POST', worklog), 403, 'FORBIDDEN');
  await response(await f.request(f.member, f.path + '/comments', 'POST', {body: 'Накладные проверены.'}), 201);
  await response(await f.request(f.member, f.path, 'PATCH', {statusId: f.working.id}), 200);
  await response(await f.request(f.member, f.path + '/flag', 'PUT', {}), 200);
  await response(await f.request(f.member, f.path + '/worklogs', 'POST', worklog), 201);
});

test('a non-editable status blocks changes to attachments and existing comments', async t => {
  const f = await projectFixture(t);
  const comments = f.path + '/comments';
  const original = await response<IssueComment>(await f.request(f.member, comments, 'POST', {
    body: 'Сверка контракта прошла успешно.',
  }), 201);
  const attachments = f.path + '/attachments';
  const upload = () => {
    const form = new FormData();
    form.set('file', new Blob(['Подписано обеими сторонами.'], {type: 'text/plain'}), 'Акт.txt');
    return fetch(f.base + attachments, {
      method: 'POST', body: form,
      headers: {cookie: f.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'},
    });
  };
  const document = await response<{id: string}>(await upload(), 201);
  const edit = () => f.request(f.member, comments + '/' + original.id, 'PATCH', {
    body: 'Добавить ссылку на подписанный акт.', version: original.version,
  });
  const remove = () => f.request(f.member, attachments + '/' + document.id, 'DELETE');
  f.first.properties = {editable: false};
  await f.store();
  await rejected(await edit(), 403, 'FORBIDDEN');
  await rejected(await upload(), 403, 'FORBIDDEN');
  await rejected(await remove(), 403, 'FORBIDDEN');
  await response(await f.request(f.member, f.path, 'PATCH', {statusId: f.working.id}), 200);
  await response(await edit(), 200);
  await response(await remove(), 204);
});

test('a non-editable parent rejects new subtasks until it leaves the status', async t => {
  const f = await projectFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const subtask = types.find(type => type.subtask);
  assert.ok(subtask);
  const add = () => f.request(f.member, f.list, 'POST', {
    title: 'Сверить номера пломб', typeId: subtask.id, parentId: f.issue.id,
  });
  f.first.properties = {editable: false};
  await f.store();
  await rejected(await add(), 403, 'FORBIDDEN');
  await response(await f.request(f.member, f.path, 'PATCH', {statusId: f.working.id}), 200);
  const child = await response<Issue>(await add(), 201);
  assert.equal(child.parentId, f.issue.id);
});
