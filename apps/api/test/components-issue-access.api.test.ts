import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, IssueActivityItem, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {IssueActivity} from '../src/modules/issues';
import {allowViewerAssignment, issueFixture, rejected, response} from './issues-fixture';

test('component read permission hides issue fields and their history and rejects unknown and hidden links alike', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/components';
  const component = await response<{id:string}>(
    await f.request(f.admin, path, 'POST', {name: 'Внутренняя складская маршрутизация'}), 201,
  );
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Проверить задание склада'}), 201);
  const issuePath = '/issues/' + issue.key;
  await response(await f.request(f.admin, issuePath, 'PATCH', {extensions: {components: [component.id]}}), 200);
  await response(await f.request(f.admin, issuePath + '/comments', 'POST', {body: 'Накладная приложена.'}), 201);
  const history = async (actor: typeof f.member) =>
    response<Page<IssueHistory>>(await f.request(actor, issuePath + '/history'), 200);
  const visible = (await history(f.member)).items.find(item => item.field === 'components');
  assert.equal(visible?.display?.afterText, 'Внутренняя складская маршрутизация');
  const {rows: [change]} = await f.db.pool.query<{writerXid:string}>(
    "SELECT writer_xid::text AS \"writerXid\" FROM issue_history WHERE issue_id=$1 AND field='components'", [issue.id],
  );
  const changes = [{issueId: issue.id, writerXid: change!.writerXid, actorId: f.admin.id, fields: ['components']}];
  const actor = {id: f.member.id, sysadmin: false, sessionId: ''};
  const activity = f.app.get(IssueActivity);
  assert.equal((await activity.notificationHistory(actor, changes)).length, 1);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:member') WHERE action='components.view'");

  assert.equal((await response<Issue>(await f.request(f.member, issuePath), 200)).extensions?.components, undefined);
  assert.equal((await response<Page<Issue>>(await f.request(f.member, f.list), 200)).items[0]?.extensions?.components, undefined);
  assert.ok(!(await history(f.member)).items.some(item => item.field === 'components'));
  const feed = await response<Page<IssueActivityItem>>(await f.request(f.member, issuePath + '/activity?limit=1'), 200);
  assert.deepEqual(feed.items.map(item => item.kind), ['comment']);
  assert.equal(feed.nextCursor, null);
  assert.deepEqual(await activity.notificationHistory(actor, changes), []);
  const visibleComponent = await response(await f.request(f.member, issuePath, 'PATCH', {extensions: {components: [component.id]}}), 404);
  const absentComponent = await response(await f.request(f.member, issuePath, 'PATCH', {extensions: {components: [randomUUID()]}}), 404);
  assert.deepEqual(visibleComponent, absentComponent);
  assert.deepEqual((await history(f.admin)).items.find(item => item.field === 'components'), visible);
});

test('automatic component assignment skips unreadable leads and keeps explicit assignment permissions', async t => {
  const f = await issueFixture(t);
  await allowViewerAssignment(f.db);
  const path = '/projects/' + f.main.id + '/components';
  const component = async (name: string, leadId: string) =>
    response<{id:string}>(await f.request(f.admin, path, 'POST', {name, leadId, defaultAssignee: 'componentLead'}), 201);
  const preferred = await component('Акты подрядчика', f.viewer.id);
  const fallback = await component('Управление складом', f.admin.id);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Ограниченные акты приёмки'}), 201);
  const {rows: [level]} = await f.db.pool.query<{id:string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Оперативная проверка',ARRAY['role:admin','role:member']) RETURNING id",
    [f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [parent.id, level!.id]);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:member') WHERE action='issue.assign'");

  const input = {
    title: 'Сверить акты приёмки с реестром', parentId: parent.id, typeId: types.find(type => type.subtask)!.id,
    extensions: {components: [preferred.id, fallback.id]},
  };
  const assigned = await response<Issue>(await f.request(f.member, f.list, 'POST', input), 201);
  assert.equal(assigned.assigneeId, f.admin.id);
  const {rows} = await f.db.pool.query<{user_id:string}>(
    'SELECT user_id FROM issue_watchers WHERE issue_id=$1', [assigned.id],
  );
  assert.deepEqual(new Set(rows.map(row => row.user_id)), new Set([f.admin.id, f.member.id]));
  for (const assigneeId of [f.admin.id, null])
    await rejected(await f.request(f.member, f.list, 'POST', {...input, assigneeId}), 403, 'FORBIDDEN');

  const noFallback = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    ...input, extensions: {components: [preferred.id]},
  }), 201);
  assert.equal(noFallback.assigneeId, null);

  await f.db.pool.query(`UPDATE permission_rules SET principals=ARRAY['role:admin','role:member','assignee']
    WHERE action='issue.view'`);
  const assignedReader = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить комплект актов', extensions: {components: [preferred.id]},
  }), 201);
  assert.equal(assignedReader.assigneeId, f.viewer.id);
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + assignedReader.key), 200)).id, assignedReader.id);
});
