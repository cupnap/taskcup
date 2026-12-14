import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueHistory, IssueOptions, Page, TimelineSnapshot} from '@taskcup/shared';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, rejected, response} from './issues-fixture';

test('Timeline shows visible epic children, progress, conflicts, sprints and releases', async (t) => {
  const {admin, member, viewer, outsider, main, request, list, options, db} = await issueFixture(t);
  const project = '/projects/' + main.id;
  const timeline = project + '/timeline';
  const config = await response<IssueOptions>(await request(member, options), 200);
  const epic = await response<Issue>(await request(member, list, 'POST', {
    title: 'Запуск распределительного центра', typeId: config.types.find(type => type.epic)!.id,
  }), 201);
  const makeChild = (title: string, startDate: string, dueDate: string, assigneeId?: string) =>
    request(member, list, 'POST', {title, parentId: epic.id, labels: ['склад'], dueDate, assigneeId, extensions: {startDate}})
      .then(result => response<Issue>(result, 201));
  const first = await makeChild('Подготовить склад', '2027-04-03', '2027-04-08', member.id);
  const second = await makeChild('Принять поставку', '2027-04-08', '2027-04-12');
  const hidden = await makeChild('Договор с охраной', '2027-01-01', '2027-12-31');
  const unscheduled = await response<Issue>(await request(member, list, 'POST', {title: 'Обновить пропуск'}), 201);
  const done = config.statuses.find(status => status.category === 'done')!;
  await response(await request(member, '/issues/' + first.key, 'PATCH', {statusId: done.id}), 200);
  const level = await response<{id: string}>(await request(admin, project + '/permission-levels', 'POST', {
    name: 'Договоры', principals: ['role:admin'],
  }), 201);
  await response(await request(admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);
  for (const target of [second, hidden]) {
    await response(await request(admin, '/issues/' + first.key + '/links', 'POST', {
      targetKey: target.key, type: 'blocks',
    }), 201);
  }
  await db.pool.query(`INSERT INTO board_sprints(project_id,board_id,name,start_date,end_date)
    SELECT project_id,id,'Апрельские поставки','2027-04-01','2027-04-14' FROM boards WHERE project_id=$1 LIMIT 1`, [main.id]);
  await response(await request(admin, project + '/versions', 'POST', {name: 'Открытие склада', releaseDate: '2027-04-20'}), 201);

  const page = await response<TimelineSnapshot>(await request(viewer, timeline + '?from=2027-04-01&to=2027-04-30'), 200);
  assert.deepEqual(page.items.map(item => item.id).sort(), [epic.id, first.id, second.id, unscheduled.id].sort());
  assert.equal(page.items.find(item => item.id === unscheduled.id)?.startDate, null);
  assert.equal(page.items.find(item => item.id === unscheduled.id)?.dueDate, null);
  assert.deepEqual(page.items.find(item => item.id === epic.id)?.progress, {done: 1, total: 2});
  assert.equal(page.items.find(item => item.id === epic.id)?.rolledUpStart, '2027-04-03');
  assert.equal(page.items.find(item => item.id === epic.id)?.rolledUpEnd, '2027-04-12');
  assert.deepEqual(page.dependencies.map(({sourceId,targetId,conflict}) => ({sourceId,targetId,conflict})), [
    {sourceId: first.id, targetId: second.id, conflict: true},
  ]);
  assert.deepEqual(page.sprints.map(sprint => sprint.name), ['Апрельские поставки']);
  assert.deepEqual(page.releases.map(release => release.name), ['Открытие склада']);
  const filtered = await response<TimelineSnapshot>(await request(viewer, timeline + '?label=' + encodeURIComponent('склад') + '&completed=false'), 200);
  assert.deepEqual(filtered.items.map(item => item.id), [second.id,first.id]);
  for (const [query, expected] of [
    ['statusId=' + done.id, [first.id]],
    ['assigneeId=' + member.id, [first.id]],
    ['epicId=' + epic.id, [second.id, first.id, epic.id]],
    ['epicId=' + epic.id + '&assigneeId=unassigned', [second.id, epic.id]],
  ] as const) {
    const result = await response<TimelineSnapshot>(await request(viewer, timeline + '?' + query), 200);
    assert.deepEqual(result.items.map(item => item.id), expected);
  }
  const outside = await response<TimelineSnapshot>(await request(viewer, timeline + '?from=2027-05-01&to=2027-05-31'), 200);
  assert.deepEqual(outside.sprints, []);
  assert.deepEqual(outside.releases, []);
  const limited = await response<TimelineSnapshot>(await request(viewer, timeline + '?limit=1'), 200);
  assert.equal(limited.items.length, 1);
  assert.ok(limited.nextCursor);
  const next = await response<TimelineSnapshot>(await request(viewer, timeline + '?limit=1&cursor=' + encodeURIComponent(limited.nextCursor)), 200);
  assert.notEqual(next.items[0]?.id, limited.items[0]?.id);
  assert.equal((await response<TimelineSnapshot>(await request(admin, timeline), 200)).items.find(item => item.id === epic.id)?.progress.total, 3);
  await rejected(await request(outsider, timeline), 404, 'NOT_FOUND');
  await rejected(await request(viewer, '/projects/' + randomUUID() + '/timeline'), 404, 'NOT_FOUND');
  for (const query of ['?from=2027-02-30', '?from=2027-04-30&to=2027-04-01', '?statusId=abc', '?cursor=garbage', '?previous=1'])
    await rejected(await request(viewer, timeline + query), 400, 'INVALID_INPUT');
});

test('Timeline follows date edits and link history while enforcing read scopes and sprint permissions', async (t) => {
  const {base, admin, member, viewer, main, request, list, db} = await issueFixture(t);
  const timeline = '/projects/' + main.id + '/timeline';
  const first = await response<Issue>(await request(member, list, 'POST', {
    title: 'Доставка к началу смены', dueDate: '2027-04-10', extensions: {startDate: '2027-04-05'},
  }), 201);
  const second = await response<Issue>(await request(member, list, 'POST', {
    title: 'Начало приёмки', dueDate: '2027-04-11', extensions: {startDate: '2027-04-10'},
  }), 201);
  const firstPath = '/issues/' + first.key;
  const change = {dueDate: '2027-04-09', extensions: {startDate: '2027-04-04'}};
  const link = await response<{id: string}>(await request(member, firstPath + '/links', 'POST', {
    type: 'blocks', targetKey: second.key,
  }), 201);
  const sessionSnapshot = () => request(viewer, timeline).then(result => response<TimelineSnapshot>(result, 200));
  assert.equal((await sessionSnapshot()).dependencies[0]?.conflict, true);
  await rejected(await request(viewer, firstPath, 'PATCH', change), 403, 'FORBIDDEN');
  await rejected(await request(viewer, firstPath + '/links/' + link.id, 'DELETE'), 403, 'FORBIDDEN');
  await rejected(await request(member, firstPath, 'PATCH', {extensions: {startDate: '2027-04-31'}}), 400, 'INVALID_INPUT');
  await response(await request(member, firstPath, 'PATCH', change), 200);
  const changed = await sessionSnapshot();
  assert.equal(changed.items.find(item => item.id === first.id)?.startDate, '2027-04-04');
  assert.equal(changed.items.find(item => item.id === first.id)?.dueDate, '2027-04-09');
  assert.equal(changed.dependencies[0]?.conflict, false);
  const q = 'startDate >= "2027-04-04" AND due != "2027-04-08" ORDER BY startDate';
  const search = await response<Page<{key:string}>>(await request(viewer, '/query/search?' + new URLSearchParams({q})), 200);
  assert.deepEqual(search.items.map(item => item.key), [first.key, second.key]);
  const history = await response<Page<IssueHistory>>(await request(viewer, firstPath + '/history'), 200);
  for (const [field, after] of [['startDate', '2027-04-04'], ['dueDate', '2027-04-09']])
    assert.ok(history.items.some(entry => entry.field === field && entry.after === after));
  await response(await request(member, firstPath + '/links/' + link.id, 'DELETE'), 204);
  assert.deepEqual((await sessionSnapshot()).dependencies, []);

  const sprintResult = await db.pool.query<{id: string; board_id: string}>(`INSERT INTO board_sprints(project_id,board_id,name,start_date,end_date)
    SELECT project_id,id,'Только участники доски','2027-04-04','2027-04-09' FROM boards WHERE project_id=$1 LIMIT 1 RETURNING id,board_id`, [main.id]);
  const sprint = sprintResult.rows[0]!;
  await db.pool.query('UPDATE issues SET board_sprint_id=$1 WHERE id=$2', [sprint.id, first.id]);
  assert.deepEqual((await sessionSnapshot()).sprints.map(item => item.id), [sprint.id]);
  const sprintPath = '/boards/' + sprint.board_id + '/sprints/' + sprint.id;
  await response(await request(admin, sprintPath + '/start', 'POST', {}), 200);
  await response(await request(admin, sprintPath + '/complete', 'POST', {nextSprintId: null}), 200);
  assert.equal((await sessionSnapshot()).items.find(item => item.id === first.id)?.sprintId, sprint.id);
  await db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='board.view'");
  const noBoard = await sessionSnapshot();
  assert.deepEqual(noBoard.sprints, []);
  assert.equal(noBoard.items.find(item => item.id === first.id)?.sprintId, null);
  assert.deepEqual((await response<TimelineSnapshot>(await request(admin, timeline), 200)).sprints.map(item => item.id), [sprint.id]);

  const issueToken = async (scope: 'read' | 'monitoring') => {
    const token = 'trk_' + randomBytes(32).toString('base64url');
    await db.transaction(({client}) => insertApiToken(client, viewer.id, 'Терминал склада', [scope], 1, token));
    return {authorization: 'Bearer ' + token};
  };
  const readHeaders = await issueToken('read');
  assert.deepEqual(await response(await fetch(base + timeline, {headers: readHeaders}), 200), noBoard);
  await rejected(await fetch(base + timeline, {headers: await issueToken('monitoring')}), 404, 'NOT_FOUND');
  const contract = await response<{paths: Record<string, {get: {'x-permission': string; 'x-token-scopes': string[]}}>}>(await fetch(base + '/openapi.json'), 200);
  const endpoint = contract.paths['/projects/{projectId}/timeline']?.get;
  assert.equal(endpoint?.['x-permission'], 'issue.view');
  assert.ok(endpoint?.['x-token-scopes'].includes('read'));
  assert.ok(!endpoint?.['x-token-scopes'].includes('monitoring'));
});

test('Timeline drops a dependency and child rollup when a concurrent permission change hides the endpoint', async (t) => {
  const {admin, member, viewer, main, request, list, options} = await issueFixture(t);
  const timeline = '/projects/' + main.id + '/timeline';
  const config = await response<IssueOptions>(await request(member, options), 200);
  const epic = await response<Issue>(await request(member, list, 'POST', {
    title: 'Новый маршрут ночной доставки', typeId: config.types.find(type => type.epic)!.id,
  }), 201);
  const child = await response<Issue>(await request(member, list, 'POST', {
    title: 'Поставить контейнеры под охрану', parentId: epic.id, dueDate: '2027-04-14', extensions: {startDate: '2027-04-03'},
  }), 201);
  const target = await response<Issue>(await request(member, list, 'POST', {
    title: 'Отправить уведомление', dueDate: '2027-04-20', extensions: {startDate: '2027-04-13'},
  }), 201);
  await response(await request(admin, '/issues/' + epic.key + '/links', 'POST', {
    type: 'blocks', targetKey: target.key,
  }), 201);
  const level = await response<{id:string}>(await request(admin, '/projects/' + main.id + '/permission-levels', 'POST', {
    name: 'План охраны', principals: ['role:admin'],
  }), 201);
  const get = (person = viewer) => request(person, timeline).then(result => response<TimelineSnapshot>(result, 200));
  assert.equal((await get()).dependencies[0]?.conflict, true);

  const pending = Promise.all([
    request(admin, '/issues/' + child.key, 'PATCH', {dueDate: '2027-04-15'}).then(result => response(result, 200)),
    request(admin, '/issues/' + epic.key + '/security', 'PUT', {levelId: level.id}).then(result => response(result, 204)),
  ]);
  const beforeOrAfter = await get();
  const epicVisible = beforeOrAfter.items.some(item => item.id === epic.id);
  assert.equal(beforeOrAfter.dependencies.length, epicVisible ? 1 : 0);
  assert.equal(beforeOrAfter.items.find(item => item.id === child.id)?.parentId, epicVisible ? epic.id : null);
  await pending;

  const hidden = await get();
  assert.equal(hidden.items.find(item => item.id === child.id)?.parentId, null);
  assert.deepEqual(hidden.dependencies, []);
  assert.equal(hidden.items.some(item => item.id === epic.id), false);
  const visible = await get(admin);
  assert.equal(visible.items.find(item => item.id === epic.id)?.rolledUpEnd, '2027-04-15');
  assert.equal(visible.dependencies[0]?.conflict, true);
});
