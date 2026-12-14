import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Team = {id: string; name: string; description: string; members: {id: string; name: string}[]};
type Levels = {version: number; levels: {level: number; name: string; typeIds: string[]}[]};
const hierarchy = '/admin/issue-hierarchy';

test('site administrators configure hierarchy and link an epic under an initiative across projects', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await rejected(await f.request(f.viewer, hierarchy), 403, 'FORBIDDEN');
  const settings = await response<Levels>(await f.request(f.admin, hierarchy), 200);
  const remote = await f.project('PILOT');
  const remoteOptions = await response<IssueOptions>(await f.request(f.admin, '/projects/' + remote.id + '/issue-options'), 200);
  const initiativeType = remoteOptions.types.find(type => !type.isDefault && !type.subtask && !type.epic)!;
  const levels = [
    ...settings.levels.map(level => ({...level, typeIds: level.typeIds.filter(id => id !== initiativeType.catalogueId)})),
    {level: 2, name: 'Инициатива', typeIds: [initiativeType.catalogueId!]},
  ];
  await rejected(await f.request(f.admin, hierarchy, 'PATCH', {version: settings.version, levels: [{level: -3}]}), 400, 'INVALID_INPUT');
  const configured = await response<Levels>(await f.request(f.admin, hierarchy, 'PATCH', {version: settings.version, levels}), 200);
  assert.equal(configured.version, settings.version + 1);
  await rejected(await f.request(f.admin, hierarchy, 'PATCH', {version: settings.version, levels}), 409, 'CONFLICT');
  const parent = await response<Issue>(await f.request(f.admin, '/projects/' + remote.id + '/issues', 'POST', {
    typeId: initiativeType.id, title: 'Упростить работу пунктов выдачи',
  }), 201);
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const epic = options.types.find(type => type.epic)!;
  const create = (parentId: string) => f.request(f.member, f.list, 'POST', {title: 'Обновить возвраты', typeId: epic.id, parentId});
  for (const id of [parent.id, randomUUID()]) await rejected(await create(id), 404, 'NOT_FOUND');
  const child = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Обновить возвраты', typeId: epic.id, parentId: parent.id,
  }), 201);
  assert.equal(child.parentId, parent.id);
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + child.key), 200)).parentId, null);
  assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + child.key + '/parent'), 200)).id, parent.id);
  const candidates = '/issues/search?' + new URLSearchParams({q:parent.key,hierarchyLevel:'2'});
  for (const [actor, expected] of [[f.admin,[parent.id]],[f.viewer,[]]] as const) {
    const page = await response<{items: Issue[]}>(await f.request(actor,candidates),200);
    assert.deepEqual(page.items.map(item => item.id),expected);
  }
  const children = await response<{items: Issue[]}>(await f.request(f.admin,'/issues/' + parent.key + '/children'),200);
  assert.deepEqual(children.items.map(item => item.id),[child.id]);
  await rejected(await f.request(f.admin, f.list, 'POST', {title: 'Пропущенный уровень', parentId: parent.id}), 400, 'INVALID_INPUT');
  const found = await response<{items: Issue[]}>(await f.request(f.admin, '/query/search?' + new URLSearchParams({
    q: 'hierarchyLevel >= 1 ORDER BY hierarchyLevel DESC',
  })), 200);
  assert.deepEqual(found.items.map(issue => issue.id), [parent.id, child.id]);
});

test('team profiles, employee directory, and issue Team field preserve permissions and history', async t => {
  const f = await issueFixture(t);
  const team = await response<Team>(await f.request(f.member, '/teams', 'POST', {
    name: 'Команда последней мили', description: 'Пункты выдачи и курьеры',
  }), 201);
  assert.deepEqual(team.members, [{id: f.member.id, name: 'Ведущий Карандашей'}]);
  const path = '/teams/' + team.id;
  await rejected(await f.request(f.viewer, path, 'PATCH', {name: 'Другая команда'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, '/teams/invalid'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, '/teams/' + randomUUID()), 404, 'NOT_FOUND');
  await response(await f.request(f.member, path + '/members/' + f.viewer.id, 'PUT'), 200);
  const profile = await response<Team>(await f.request(f.outsider, path), 200);
  assert.deepEqual(profile.members.map(member => member.id).sort(), [f.member.id, f.viewer.id].sort());
  const people = await response<{items: Record<string, unknown>[]}>(await f.request(f.outsider, '/teams/people?q=Переплётчик'), 200);
  assert.deepEqual(people.items, [{id: f.viewer.id, name: 'Единый Переплётчик'}]);

  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сократить время выдачи'}), 201);
  const issuePath = '/issues/' + issue.key;
  const set = (actor: typeof f.member, id: string | null) => f.request(actor, issuePath, 'PATCH', {extensions: {team: id}});
  await rejected(await set(f.viewer, team.id), 403, 'FORBIDDEN');
  await rejected(await set(f.member, 'wrong'), 400, 'INVALID_INPUT');
  await rejected(await set(f.member, randomUUID()), 404, 'NOT_FOUND');
  const updated = await response<Issue>(await set(f.member, team.id), 200);
  assert.deepEqual(updated.extensions?.team, {id: team.id, name: team.name, archived: false});
  const result = await response<{items: Issue[]}>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({
    q: 'team = "' + team.name + '" ORDER BY team ASC',
  })), 200);
  assert.deepEqual(result.items.map(item => item.id), [issue.id]);
  await response(await set(f.member, null), 200);
  const history = await f.db.pool.query<{field: string}>('SELECT field FROM issue_history WHERE issue_id=$1 AND field=\'team\'', [issue.id]);
  assert.equal(history.rowCount, 2);
});

test('confirmed hierarchy change detaches incompatible links once and preserves unrelated edits', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const initial = await response<Levels>(await f.request(f.admin, hierarchy), 200);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const type = options.types.find(item => !item.isDefault && !item.epic && !item.subtask)!;
  const epicType = options.types.find(item => item.epic)!;
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Объединить службы доставки', typeId: epicType.id,
  }), 201);
  const child = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Согласовать маршруты', typeId: type.id, parentId: parent.id,
  }), 201);
  const body = {version: initial.version, levels: [
    ...initial.levels.map(level => ({...level, typeIds: level.typeIds.filter(id => id !== type.catalogueId)})),
    {level: 2, name: 'Инициатива', typeIds: [type.catalogueId!]},
  ]};
  const conflict = await response<{error: {code: string; details: {total: number}}}>(
    await f.request(f.admin, hierarchy, 'PATCH', body), 409);
  assert.deepEqual({code: conflict.error.code, details: conflict.error.details},
    {code: 'HIERARCHY_LINKS_IN_USE', details: {total: 1}});

  const held = await f.db.pool.connect();
  await held.query('BEGIN');
  try {
    await held.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [child.id]);
    const confirm = () => f.request(f.admin, hierarchy, 'PATCH', {...body,confirm: true});
    const queued = await response<Levels & {transfer: {id: string; total: number}}>(await confirm(), 200);
    assert.equal(queued.version, initial.version);
    assert.equal(queued.transfer.total, 1);
    await rejected(await confirm(), 409, 'HIERARCHY_TRANSFER_RUNNING');
    await rejected(await f.request(f.admin, f.list, 'POST', {
      title: 'Новая связь во время переноса', typeId: type.id, parentId: parent.id,
    }), 409, 'HIERARCHY_TRANSFER_RUNNING');
    await response(await f.request(f.admin, f.list, 'POST', {title: 'Обычное редактирование остаётся доступным'}), 201);
    const retry = hierarchy + '/transfers/' + queued.transfer.id + '/retry';
    await rejected(await f.request(f.viewer,retry,'POST'),403,'FORBIDDEN');
    await f.db.pool.query(
      "UPDATE issue_hierarchy_transfers SET state='failed',error_code='HIERARCHY_TRANSFER_BATCH_FAILED' WHERE id=$1",
      [queued.transfer.id],
    );
    await response(await f.request(f.admin,retry,'POST'),200);
  } finally {
    await held.query('ROLLBACK');
    held.release();
  }
  for (let attempt = 0; attempt < 75; attempt++) {
    const settings = await response<Levels & {transfer?: {state: string; processed: number}}>(
      await f.request(f.admin, hierarchy), 200);
    if (settings.transfer?.state === 'completed') {
      assert.equal(settings.transfer.processed, 1);
      assert.equal(settings.version, initial.version + 1);
      break;
    }
    assert.ok(attempt < 74, JSON.stringify(settings));
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const after = await response<Issue>(await f.request(f.admin, '/issues/' + child.key), 200);
  assert.equal(after.parentId, null);
  assert.equal(after.type.hierarchyLevel, 2);
  const {rows} = await f.db.pool.query(
    "SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='parentId'", [child.id]);
  assert.deepEqual(rows, [{old_value: parent.id, new_value: null}]);
});

test('assigning a team while it is deleted keeps historical references and blocks new links', async t => {
  const f = await issueFixture(t);
  const team = await response<Team>(await f.request(f.member, '/teams', 'POST', {name: 'Сводка склада'}), 201);
  const teamPath = '/teams/' + team.id;
  const assign = (issue: Issue) => f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {team: team.id}});
  const create = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const a = await create('Утвердить первую сводку');
  const b = await create('Утвердить вторую сводку');
  await response(await assign(a), 200);
  const [writing, deleting] = await Promise.all([assign(b), f.request(f.member, teamPath, 'DELETE')]);
  await response(deleting, 204);
  assert.ok([200,404].includes(writing.status));
  await rejected(await f.request(f.member, teamPath), 404, 'NOT_FOUND');
  await rejected(await assign(await create('Утвердить третью сводку')), 404, 'NOT_FOUND');
  const retained = await response<Issue>(await f.request(f.member, '/issues/' + a.key), 200);
  assert.deepEqual(retained.extensions?.team, {id: team.id, name: '', archived: true});
  const teams = await response<{items: Team[]}>(await f.request(f.member, '/teams?q=Сводка'), 200);
  assert.deepEqual(teams.items, []);
});
