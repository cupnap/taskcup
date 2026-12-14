import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, CustomFieldDefinition, Issue, IssueComment, IssueLink, PermissionLevel, Project, ProjectNotificationScheme, Sprint, WorkflowState} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {issueFixture, rejected, response} from './issues-fixture';

test('every project mutation returns PROJECT_ARCHIVED while readers retain access and administrators can restore', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id;
  const addIssue = (title: string) => f.request(f.admin, f.list, 'POST', {title}).then(r => response<Issue>(r, 201));
  const first = await addIssue('Согласовать акт приёмки декабрьской поставки');
  const second = await addIssue('Получить заключение по результатам испытаний');
  const issue = '/issues/' + first.key;
  const yard = await f.project('YARD');
  const third = await response<Issue>(await f.request(f.admin, '/projects/' + yard.id + '/issues', 'POST', {title: 'Подготовить площадку к выгрузке'}), 201);
  const crossLinks = '/issues/' + third.key + '/links';
  const crossLink = await response<IssueLink>(await f.request(f.admin, crossLinks, 'POST', {type: 'blocks', targetKey: first.key}), 201);
  const comment = await response<IssueComment>(await f.request(f.admin, issue + '/comments', 'POST', {body: 'Испытания завершены'}), 201);
  const link = await response<IssueLink>(await f.request(f.admin, issue + '/links', 'POST', {type: 'blocks', targetKey: second.key}), 201);
  const attachmentId = randomUUID();
  await f.db.pool.query(
    "INSERT INTO issue_attachments(id,issue_id,author_id,name,content_type,size,preview) VALUES($1,$2,$3,'Акт.txt','text/plain',7,false)",
    [attachmentId, first.id, f.admin.id],
  );
  const level = await response<PermissionLevel>(await f.request(f.admin, path + '/permission-levels', 'POST', {name: 'Приёмочная комиссия', principals: ['role:admin']}), 201);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, path + '/custom-fields', 'POST', {name: 'Акт приёмки', kind: 'text'}), 201);
  const {rows: [assignment]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_assignments(project_id,role_id,user_id) VALUES($1,'viewer',$2) RETURNING id",
    [f.main.id, f.member.id],
  );
  const {rows: [boardRow]} = await f.db.pool.query<{id: string}>('SELECT id FROM boards WHERE project_id=$1', [f.main.id]);
  const boardPath = '/boards/' + boardRow!.id;
  const board = await response<Board>(await f.request(f.admin, boardPath), 200);
  const dates = {startDate: '2026-12-01', endDate: '2026-12-15'};
  const sprint = await response<Sprint>(await f.request(f.admin, boardPath + '/sprints', 'POST', {name: 'Декабрьские проверки', ...dates}), 201);
  const sprintPath = boardPath + '/sprints/' + sprint.id;
  const workflow = await response<WorkflowState>(await f.request(f.admin, path + '/workflow'), 200);
  const notifications = await response<ProjectNotificationScheme>(await f.request(f.admin, path + '/notification-scheme'), 200);
  const {rows: [permission]} = await f.db.pool.query<{id: string}>('SELECT permission_scheme_id AS id FROM projects WHERE id=$1', [f.main.id]);
  const operator = await f.user('Администратор системы');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [operator.id]);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=array_append(principals,$1) WHERE action='project.update'",
    ['user:' + f.viewer.id],
  );

  const archive = await response<Project>(await f.request(f.admin, path, 'PATCH', {archived: true}), 200);
  assert.equal(archive.archived, true);
  const cases = [
    ['PATCH', path, {name: 'Изменённый проект'}],
    ['POST', path + '/members', {userId: f.outsider.id, role: 'member'}],
    ['DELETE', path + '/members/' + f.viewer.id],
    ['POST', f.list, {title: 'Записать замечание комиссии'}],
    ['PATCH', issue, {title: 'Подменить акт'}],
    ['PATCH', path + '/editor-settings', {renderers: {description: 'plain'}, confirmLoss: true}],
    ['POST', issue + '/worklogs', {seconds: 3600, startedAt: '2026-11-29T08:00:00Z', comment: 'Проверка после архивации', adjustment: {mode: 'leave'}}],
    ['POST', issue + '/comments', {body: 'Добавить замечание'}],
    ['PATCH', issue + '/comments/' + comment.id, {body: 'Заменить заключение', version: comment.version}],
    ['DELETE', issue + '/comments/' + comment.id],
    ['PUT', issue + '/watchers', {}],
    ['DELETE', issue + '/watchers', {}],
    ['POST', issue + '/attachments'],
    ['DELETE', issue + '/attachments/' + attachmentId],
    ['POST', issue + '/links', {type: 'duplicates', targetKey: second.key}],
    ['DELETE', issue + '/links/' + link.id],
    ['POST', crossLinks, {type: 'duplicates', targetKey: second.key}],
    ['DELETE', crossLinks + '/' + crossLink.id],
    ['PUT', issue + '/security', {levelId: level.id}],
    ['POST', path + '/boards', {name: 'Проверки склада', kind: 'kanban'}],
    ['PATCH', boardPath, {name: board.name, columns: board.columns, swimlanes: board.swimlanes, version: board.version}],
    ['POST', boardPath + '/move', {version: board.version, issueIds: [first.id], sprintId: sprint.id}],
    ['POST', boardPath + '/epic', {issueIds: [first.id], epicId: null}],
    ['POST', boardPath + '/sprints', {name: 'Повторные проверки', ...dates}],
    ['PATCH', sprintPath, {name: 'Перенести проверку'}],
    ['POST', sprintPath + '/start', {}],
    ['POST', sprintPath + '/complete', {nextSprintId: null}],
    ['PUT', path + '/workflow/draft', {version: workflow.version, scheme: workflow.live}],
    ['POST', path + '/workflow/publish', {version: workflow.version}],
    ['POST', path + '/custom-fields', {name: 'Контрольная проба', kind: 'text'}],
    ['PATCH', path + '/custom-fields/' + field.id, {name: 'Обновлённый акт', kind: 'text'}],
    ['DELETE', path + '/custom-fields/' + field.id],
    ['PUT', path + '/permissions', {schemeId: permission!.id}],
    ['POST', path + '/permissions/assignments', {kind: 'user', roleId: 'member', subjectId: f.outsider.id}],
    ['DELETE', path + '/permissions/assignments/' + assignment!.id],
    ['POST', path + '/permission-levels', {name: 'Повторная приёмка', principals: ['role:admin']}],
    ['PATCH', path + '/permission-levels/' + level.id, {name: 'Другой уровень'}],
    ['DELETE', path + '/permission-levels/' + level.id],
    ['PATCH', path + '/notification-scheme', {
      schemeId: notifications.scheme.id, version: notifications.scheme.version, projectVersion: notifications.projectVersion, rules: {commented: []},
    }],
    ['PUT', path + '/notification-scheme/assignment', {schemeId: notifications.scheme.id}, operator],
    ['DELETE', issue],
    ['PATCH', path, {archived: false, name: 'Обход восстановления'}],
  ] as const;
  const denied = [];
  for (const [method, route, body, actor] of cases) {
    const result = await f.request(actor ?? f.admin, route, method, body);
    const payload = result.status === 204 ? undefined : await result.json();
    denied.push({method, route, status: result.status, code: payload?.error?.code});
  }
  assert.deepEqual(denied, cases.map(([method, route]) => ({method, route, status: 409, code: 'PROJECT_ARCHIVED'})));
  assert.ok(archive.actions.includes('project.restore'));
  assert.ok(!archive.actions.includes('project.update'));
  const access = f.app.get(AccessService);
  const actor = {id: f.admin.id, sysadmin: false, sessionId: ''};
  assert.equal(await access.can(actor, 'issue.edit', {projectId: f.main.id, issueId: first.id}), false);
  assert.equal(await access.can(actor, 'workflow.manage', {projectId: f.main.id}), false);
  assert.equal(await access.can(actor, 'issue.view', {projectId: f.main.id, issueId: first.id}), true);
  const archivedIssue = await response<Issue>(await f.request(f.member, issue), 200);
  assert.equal(archivedIssue.title, first.title);
  assert.equal(archivedIssue.archived, true);
  assert.deepEqual(archivedIssue.actions, [
    'board.view', 'components.view', 'issue-extras.watchers.view', 'issue.view', 'project.members.view', 'project.settings.view', 'project.view', 'report.view', 'vcs.view',
  ]);
  for (const route of [boardPath, f.list, path + '/members', path + '/workflow', path + '/permissions', path + '/permissions/context', path + '/notification-scheme/context'])
    await response(await f.request(f.admin, route), 200);
  await rejected(await f.request(f.outsider, issue, 'PATCH', {title: 'Закрытый архив'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/issues/SHIP-999', 'PATCH', {title: 'Нет такой задачи'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, '/projects/мусор/issues', 'POST', {title: 'Некорректный проект'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path, 'PATCH', {archived: false}), 409, 'PROJECT_ARCHIVED');
  await rejected(await f.request(f.member, path, 'PATCH', {archived: false}), 409, 'PROJECT_ARCHIVED');

  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'sysadmin') WHERE action='project.update'");
  assert.equal((await response<Project>(await f.request(operator, path, 'PATCH', {archived: false}), 200)).archived, false);
  assert.equal((await response<Project>(await f.request(f.admin, path, 'PATCH', {archived: true}), 200)).archived, true);
  assert.equal((await response<Project>(await f.request(f.admin, path, 'PATCH', {archived: false}), 200)).archived, false);
  const updated = await response<Issue>(await f.request(f.member, issue, 'PATCH', {title: 'Акт принят комиссией'}), 200);
  assert.equal(updated.title, 'Акт принят комиссией');
});
