import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, NotificationPreferences, Worklog} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const helpers = '/admin/helpers/';

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const owner = await f.user('Администратор экземпляра');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [f.main.id, owner.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить заявку на доставку оборудования', assigneeId: f.member.id,
  }), 201);
  return {...f, owner, issue};
}

test('notification helper explains current scheme matches, own changes, disabled mail and issue visibility', async t => {
  const f = await setup(t);
  const query = (userId: string, options: Record<string, string> = {}) => helpers + 'notifications?' + new URLSearchParams({
    issueKey: f.issue.key, userId, event: 'updated', ...options,
  });
  const check = async (userId: string, options?: Record<string, string>) =>
    response<{matched: string[]; inApp: string; email: string}>(await f.request(f.owner, query(userId, options)), 200);

  const answer = await check(f.member.id);
  assert.deepEqual(answer.matched, ['assignee', 'watchers']);
  assert.equal(answer.inApp, 'eligible');
  assert.equal(answer.email, 'mailDisabled');
  assert.equal((await check(f.member.id, {actorId: f.member.id})).inApp, 'ownActionMuted');
  assert.equal((await check(f.viewer.id)).inApp, 'notInScheme');
  assert.equal((await check(f.outsider.id)).inApp, 'cannotView');
  const prefs = '/notifications/preferences';
  const current = await response<NotificationPreferences>(await f.request(f.member, prefs), 200);
  await response(await f.request(f.member, prefs, 'PUT', {...current, events: {...current.events, updated: false}}), 200);
  assert.equal((await check(f.member.id)).inApp, 'eventDisabled');
  await f.db.pool.query("INSERT INTO mail_preferences(user_id,enabled,events) VALUES($1,true,'{}')", [f.member.id]);
  assert.equal((await check(f.member.id)).email, 'smtpUnavailable');
  await f.db.pool.query(`INSERT INTO mail_smtp(host,port,security,username,sender,retry_after)
    VALUES('127.0.0.1',1,'tls','','taskcup@example.test',statement_timestamp()+interval '1 day')`);
  const paused = await check(f.member.id);
  assert.equal(paused.inApp, 'eventDisabled');
  assert.equal(paused.email, 'smtpPaused');
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.member.id]);
  assert.equal((await check(f.member.id)).inApp, 'inactive');

  await rejected(await f.request(f.admin, query(f.member.id)), 403, 'FORBIDDEN');
  await rejected(await f.request(f.owner, query('не UUID')), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.owner, query(f.member.id, {event: 'unknown'})), 400, 'INVALID_INPUT');
  const absent = await response(await f.request(f.owner, query(f.member.id, {issueKey: 'SHIP-2147483647'})), 404);
  const hidden = await f.project('PRIVATE');
  const privateIssue = await response<Issue>(await f.request(f.admin, '/projects/' + hidden.id + '/issues', 'POST', {
    title: 'Данные внутреннего разбирательства',
  }), 201);
  assert.deepEqual(await response(await f.request(f.owner, query(f.member.id, {issueKey: privateIssue.key})), 404), absent);
});

test('notification helper evaluates restricted worklog audiences with the current membership', async t => {
  const f = await setup(t);
  const worklogs = '/issues/' + f.issue.key + '/worklogs';
  const entry = await response<Worklog>(await f.request(f.admin, worklogs, 'POST', {
    seconds: '45m', startedAt: '2026-11-21T07:30:00Z', comment: 'Проверка актов приёмки', visibility: {kind: 'role', id: 'admin'},
  }), 201);
  const query = (userId: string, worklogId?: string) => helpers + 'notifications?' + new URLSearchParams({
    issueKey: f.issue.key, userId, event: 'worklogUpdated', ...(worklogId && {worklogId}),
  });
  const check = (id: string, worklogId?: string) => f.request(f.owner, query(id, worklogId)).then(r => response<{inApp: string}>(r, 200));
  assert.equal((await check(f.member.id)).inApp, 'contextNeeded');
  const publicEntry = await response<{inApp: string}>(await f.request(f.owner, query(f.member.id) + '&publicWorklog=true'), 200);
  assert.equal(publicEntry.inApp, 'eligible');
  assert.equal((await check(f.member.id, entry.id)).inApp, 'cannotView');
  assert.equal((await check(f.admin.id, entry.id)).inApp, 'eligible');
  await response(await f.request(f.admin, worklogs + '/' + entry.id, 'PATCH', {visibility: null}), 200);
  assert.equal((await check(f.member.id, entry.id)).inApp, 'eligible');
  await response(await f.request(f.admin, worklogs + '/' + entry.id, 'DELETE'), 204);
  assert.deepEqual(
    await response(await f.request(f.owner, query(f.member.id, entry.id)), 404),
    await response(await f.request(f.owner, query(f.member.id, randomUUID())), 404),
  );
});

test('field helper separates field context, screen assignment, and issue layout', async t => {
  const f = await setup(t);
  const lookup = (fieldId: string) => helpers + 'fields?' + new URLSearchParams({issueKey: f.issue.key, fieldId});
  const {id: fieldId} = await response<{id: string}>(await f.request(f.owner, '/custom-fields', 'POST', {
    name: 'Инвентарная отметка', kind: 'text',
  }), 201);
  const {id: otherField} = await response<{id: string}>(await f.request(f.owner, '/custom-fields', 'POST', {
    name: 'Отметка другой площадки', kind: 'text', projectIds: [(await f.project('DOCK')).id],
  }), 201);
  type Result = {field: {id: string; name: string}; configuration: {reason: string};
    screens: {operation: string; reason: string; screen: {name: string} | null; tab: string | null}[]; layout: {reason: string}};
  const check = (id: string) => f.request(f.owner, lookup(id)).then(r => response<Result>(r, 200));

  const initial = await check(fieldId);
  assert.deepEqual(initial.field, {id: fieldId, name: 'Инвентарная отметка'});
  assert.equal(initial.configuration.reason, 'visible');
  assert.deepEqual(initial.screens.map(({reason}) => reason), ['builtIn', 'builtIn', 'builtIn']);
  assert.equal((await check(otherField)).configuration.reason, 'context');

  const {id: screenId} = await response<{id: string}>(await f.request(f.owner, '/admin/screens/screens', 'POST', {
    name: 'Проверка маркировки', description: '', tabs: [{id: randomUUID(), name: 'Карточка груза', fields: ['title', fieldId]}],
  }), 201);
  const {id: operationId} = await response<{id: string}>(await f.request(f.owner, '/admin/screens/screen-schemes', 'POST', {
    name: 'Операции с маркировкой', description: '', defaultScreenId: screenId,
  }), 201);
  const {id: schemeId} = await response<{id: string}>(await f.request(f.owner, '/admin/screens/type-screen-schemes', 'POST', {
    name: 'Разделы склада', description: '', defaultSchemeId: operationId, mappings: [],
  }), 201);
  const screens = '/projects/' + f.main.id + '/screens';
  await response(await f.request(f.admin, screens + '/scheme', 'PUT', {schemeId, version: 0}), 200);
  await response(await f.request(f.admin, screens + '/layout/' + f.issue.typeId, 'PUT', {
    version: 0, fields: [{field: fieldId, section: 'hidden'}],
  }), 200);
  const configured = await check(fieldId);
  assert.deepEqual(configured.screens.map(({operation, reason, screen, tab}) => [operation, reason, screen?.name, tab]), [
    ['create', 'listed', 'Проверка маркировки', 'Карточка груза'],
    ['edit', 'listed', 'Проверка маркировки', 'Карточка груза'],
    ['view', 'listed', 'Проверка маркировки', 'Карточка груза'],
  ]);
  assert.equal(configured.layout.reason, 'hidden');
  assert.deepEqual((await check('dueDate')).screens.map(({reason}) => reason), ['notListed', 'notListed', 'notListed']);
  const options = helpers + 'fields/options/' + f.issue.key + '?q=' + encodeURIComponent('отметка');
  const optionsPage = await response<{items: {id: string}[]}>(await f.request(f.owner, options), 200);
  assert.ok(optionsPage.items.some(({id}) => id === fieldId));
  const {id: configurationId} = await response<{id: string}>(await f.request(f.owner, '/custom-fields/configurations', 'POST', {
    name: 'Скрытые отметки склада', rules: [{fieldId, hidden: true}],
  }), 201);
  const {id: fieldSchemeId} = await response<{id: string}>(await f.request(f.owner, '/custom-fields/schemes', 'POST', {
    name: 'Поля складских задач', defaultConfigurationId: configurationId,
  }), 201);
  const assignmentPath = '/projects/' + f.main.id + '/custom-fields/scheme';
  await response(await f.request(f.owner, assignmentPath, 'PUT', {schemeId: fieldSchemeId}), 200);
  assert.equal((await check(fieldId)).configuration.reason, 'hidden');
  assert.equal((await check(fieldId)).layout.reason, 'notAvailable');
  await rejected(await f.request(f.member, lookup(fieldId)), 403, 'FORBIDDEN');
  await rejected(await f.request(f.owner, lookup('мусор')), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.owner, lookup(randomUUID())), 404, 'NOT_FOUND');
});
