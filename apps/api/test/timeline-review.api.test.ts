import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import type {Board, Issue, IssueHierarchySettings, IssueOptions, Project, Sprint, TimelineSnapshot} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('Review: nested levels and progress agree with the issue hierarchy', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const configPath = '/admin/issue-hierarchy';
  const before = await response<IssueHierarchySettings>(await f.request(f.admin, configPath), 200);
  const initial = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const initiativeType = initial.types.find(type => type.name === 'История')!;
  const levels = before.levels.map(level => ({...level, typeIds: level.typeIds.filter(id => id !== initiativeType.catalogueId)}));
  levels.push({level: 2, name: 'Инициатива', typeIds: [initiativeType.catalogueId!]});
  await response(await f.request(f.admin, configPath, 'PATCH', {version: before.version, levels}), 200);
  const config = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const add = (title: string, typeId: string, parentId?: string) =>
    f.request(f.admin, f.list, 'POST', {title, typeId, parentId}).then(result => response<Issue>(result, 201));
  const initiative = await add('Автоматизировать обработку возвратов', initiativeType.id);
  const epic = await add('Приёмка на распределительном центре', config.types.find(type => type.epic)!.id, initiative.id);
  const task = await add('Согласовать журнал приёмки', config.types.find(type => type.isDefault)!.id, epic.id);
  const subtask = await add('Проверить обязательные реквизиты', config.types.find(type => type.subtask)!.id, task.id);
  await response(await f.request(f.admin, '/issues/' + subtask.key, 'PATCH', {
    statusId: config.statuses.find(status => status.category === 'done')!.id,
  }), 200);
  const source = await response<Issue>(await f.request(f.viewer, '/issues/' + epic.key), 200);
  const path = '/projects/' + f.main.id + '/timeline';
  const page = await response<TimelineSnapshot>(await f.request(f.viewer, path), 200);
  const row = page.items.find(item => item.id === epic.id)!;
  t.diagnostic(JSON.stringify({issueParent: source.parentId, timelineParent: row.parentId, expectedParent: initiative.id, epicProgress: row.progress}));
  assert.deepEqual({parentId: row.parentId, progress: row.progress}, {
    parentId: initiative.id, progress: {done: 1, total: 2},
  });
  assert.deepEqual(page.items.find(item => item.id === initiative.id)?.progress, {done: 1, total: 3});
  const fromEpic = await response<TimelineSnapshot>(await f.request(f.viewer, path + '?level=1'), 200);
  assert.equal(fromEpic.items.some(item => item.id === initiative.id), false);
  assert.equal(fromEpic.items.find(item => item.id === epic.id)?.parentId, initiative.id);
});

test('Timeline date writes reject stale versions and follow the original project scope', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Пересчитать нормы разгрузки'}), 201);
  const issuePath = '/issues/' + issue.key;
  const route = '/projects/' + f.main.id + '/timeline';
  const readVersion = async () => {
    const page = await response<{items: {id:string; version?:string}[]}>(await f.request(f.member, route), 200);
    // The fallback lets this exercise the write against branches without the projection.
    return page.items.find(row => row.id === issue.id)?.version ?? '1700000000.123456';
  };
  const original = {projectId: f.main.id, version: await readVersion()};
  const edit = (expected: typeof original, dueDate: string) => f.request(f.member, issuePath, 'PATCH', {dueDate, expected});
  await response<Issue>(await edit(original, '2027-06-15'), 200);
  await rejected(await edit(original, '2027-06-03'), 409, 'ISSUE_EDIT_STALE');
  await rejected(await edit({...original, version:'invalid'}, '2027-06-03'), 400, 'INVALID_INPUT');
  const beforeMove = {...original, version: await readVersion()};
  const target = await f.project('NORTH');
  await f.db.pool.query("INSERT INTO project_members VALUES ($1,$2,'member')", [target.id,f.member.id]);
  const config = await response<IssueOptions>(await f.request(f.admin, '/projects/' + target.id + '/issue-options'), 200);
  const moved = await response<Issue>(await f.request(f.admin, issuePath + '/move', 'POST', {
    projectId:target.id,typeId:config.types.find(type => type.isDefault)!.id,
  }), 200);
  await rejected(await edit(beforeMove, '2027-06-03'), 409, 'ISSUE_MOVE_STALE');
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + moved.key), 200)).dueDate, '2027-06-15');
});

test('Timeline respects private board sprint access for lanes and issue schedules', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id;
  const {id:filterId} = await response<{id:string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name:'Закрытый фильтр отгрузок', q:'project = SHIP', share:{kind:'private'},
  }), 201);
  const board = await response<Board>(await f.request(f.admin, path + '/boards', 'POST', {
    name:'Секретный график', kind:'scrum', filterId,
  }), 201);
  const boardPath = '/boards/' + board.id;
  const sprint = await response<Sprint>(await f.request(f.admin, boardPath + '/sprints', 'POST', {
    name:'Контракт с перевозчиком', startDate:'2027-04-06', endDate:'2027-04-13',
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title:'Проверить пломбы'}), 201);
  await response(await f.request(f.admin, boardPath + '/move', 'POST', {
    version:board.version, issueIds:[issue.id], sprintId:sprint.id,
  }), 200);
  await rejected(await f.request(f.viewer, boardPath + '/sprints'), 404, 'NOT_FOUND');
  const timeline = async (user: typeof f.admin) =>
    response<TimelineSnapshot>(await f.request(user, path + '/timeline?from=2027-04-01&to=2027-04-30'), 200);
  assert.deepEqual((await timeline(f.viewer)).sprints, []);
  assert.equal((await timeline(f.viewer)).items[0]?.sprintId, null);
  const admitted = await timeline(f.admin);
  assert.deepEqual(admitted.sprints.map(row => row.id), [sprint.id]);
  assert.equal(admitted.items[0]?.sprintId, sprint.id);
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {share:{kind:'all'}}), 200);
  assert.equal((await timeline(f.viewer)).items[0]?.sprintId, sprint.id);
  await response(await f.request(f.admin, '/query/filters/' + filterId, 'PATCH', {share:{kind:'private'}}), 200);
  assert.equal((await timeline(f.viewer)).items[0]?.sprintId, null);
});

test('Timeline is a project feature: switching it off hides the timeline like other features and switching it on restores the data', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const route = project + '/timeline/settings';
  const features = (timeline: unknown, user = f.admin) => f.request(user, project, 'PATCH', {features: {timeline}});
  const child = await response<Issue>(await f.request(f.member, f.list, 'POST', {title:'Сверить ведомость', dueDate:'2027-07-03'}), 201);
  const before = await response<TimelineSnapshot>(await f.request(f.viewer, project + '/timeline'), 200);
  assert.equal(before.items[0]?.id, child.id);
  assert.deepEqual(await response(await f.request(f.admin, route), 200), {childScheduling:'dates', version:0});
  await rejected(await f.request(f.admin, route, 'PUT', {enabled:false, childScheduling:'dates', version:0}), 400, 'INVALID_INPUT');
  await rejected(await features(false, f.member), 403, 'FORBIDDEN');
  await rejected(await features('off'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, project, 'PATCH', {features:{backlog:false}}), 400, 'INVALID_INPUT');
  const off = await response<Project>(await features(false), 200);
  assert.deepEqual([off.features, 'timelineEnabled' in off], [{timeline:false}, false]);
  assert.deepEqual((await response<Project>(await f.request(f.viewer, project), 200)).features, {timeline:false});
  const hidden = await response(await f.request(f.viewer, project + '/timeline'), 404);
  assert.deepEqual(hidden, await response(await f.request(f.viewer, '/projects/' + randomUUID() + '/timeline'), 404));
  assert.deepEqual(await response(await f.request(f.admin, route), 200), {childScheduling:'dates', version:0});
  const on = await response<Project>(await features(true), 200);
  assert.deepEqual(on.features, {timeline:true});
  const after = await response<TimelineSnapshot>(await f.request(f.viewer, project + '/timeline'), 200);
  assert.equal(after.items[0]?.id, child.id);
  assert.equal(after.items[0]?.dueDate, child.dueDate);
  assert.equal('canEditDates' in after.items[0]! && after.items[0]!.canEditDates, false);
  assert.equal((await f.db.pool.query(
    "SELECT id FROM audit_entries WHERE project_id=$1 AND action='project.update' AND actor_id=$2", [f.main.id, f.admin.id],
  )).rowCount, 2);
  assert.equal((await f.db.pool.query(
    "SELECT id FROM outbox_events WHERE type='project.updated' AND payload->>'projectId'=$1", [f.main.id],
  )).rowCount, 2);
  await rejected(await f.request(f.member, route, 'PUT', {childScheduling:'off', version:0}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, route, 'PUT', {childScheduling:'invalid', version:0}), 400, 'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.admin, route, 'PUT', {childScheduling:'off', version:0}), 200),
    {childScheduling:'off', version:1});
  await rejected(await f.request(f.admin, route, 'PUT', {childScheduling:'sprints', version:0}), 409, 'CONFLICT');
  assert.equal((await f.db.pool.query(
    "SELECT id FROM outbox_events WHERE type='timeline.settings.changed' AND payload->>'projectId'=$1", [f.main.id],
  )).rowCount, 1);
  const {paths} = await response<{paths:Record<string,{put:{'x-token-scopes':string[]}}>}>(
    await f.request(f.admin, '/openapi.json'), 200);
  assert.deepEqual(paths['/projects/{projectId}/timeline/settings']?.put['x-token-scopes'], ['project:admin', 'project:reports']);
});

test('Review: epic rollup includes each child bar even with one date', async t => {
  const f = await issueFixture(t);
  const config = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const epic = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Перевезти архив поставок', typeId: config.types.find(type => type.epic)!.id,
  }), 201);
  for (const dueDate of ['2027-04-08','2027-04-12']) await response(await f.request(f.member, f.list, 'POST', {
    title: 'Перевезти коробки за ' + dueDate, parentId: epic.id, dueDate,
  }), 201);
  const page = await response<TimelineSnapshot>(await f.request(f.viewer, '/projects/' + f.main.id + '/timeline'), 200);
  const row = page.items.find(item => item.id === epic.id)!;
  t.diagnostic(JSON.stringify({childDueDates: page.items.filter(item => item.parentId === epic.id).map(item => item.dueDate), epicStart: row.rolledUpStart, epicEnd: row.rolledUpEnd}));
  assert.equal(row.rolledUpStart, '2027-04-08');
});

test('Review: timeline route rejects malformed filter combinations and nonexistent projects', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/timeline';
  for (const query of ['?limit=0', '?limit=101', '?label=%00', '?label=' + 'a'.repeat(65),
    '?from=0000-01-01', '?from=2027-12-31&to=2027-01-01', '?assigneeId=none', '?completed=0',
    '?cursor=x', '?limit=1&limit=2'])
    await rejected(await f.request(f.viewer, path + query), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, '/projects/unknown/timeline'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, '/projects/00000000-0000-4000-8000-000000000001/timeline'), 404, 'NOT_FOUND');
});
