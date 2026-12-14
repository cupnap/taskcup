import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('tabbed edit changes an issue and cascades security atomically with the existing level permissions', async t => {
  const f = await issueFixture(t);
  const owner = await f.user('Системный администратор');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const parent = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Личная информация по отгрузке'}), 201);
  const child = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать договор', parentId: parent.id, typeId: types.find(type => type.subtask)!.id,
  }), 201);
  const project = '/projects/' + f.main.id;
  const path = '/issues/' + parent.key;
  const level = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST', {
    name: 'Только участники доставки', principals: ['role:admin', 'role:member'],
  }), 201);
  await rejected(await f.request(f.admin, path, 'PATCH', {securityLevelId: level.id}), 400, 'INVALID_INPUT');
  const named = (name: string, fields: string[]) => ({
    name, description: '', tabs: [{id: randomUUID(), name: 'Информация о заявке', fields}],
  });
  const screen = async (name: string, fields: string[]) => response<{id: string}>(
    await f.request(owner, '/admin/screens/screens', 'POST', named(name, fields)), 201,
  );
  const edit = await screen('Защищённое редактирование', ['title', 'securityLevelId']);
  const view = await screen('Просмотр заявки', ['title']);
  const ops = await response<{id: string}>(await f.request(owner, '/admin/screens/screen-schemes', 'POST', {
    name: 'Операции склада', description: '', defaultScreenId: view.id, editScreenId: edit.id,
  }), 201);
  const scheme = await response<{id: string}>(await f.request(owner, '/admin/screens/type-screen-schemes', 'POST', {
    name: 'Заявки склада', description: '', defaultSchemeId: ops.id, mappings: [],
  }), 201);
  await response(await f.request(f.admin, project + '/screens/scheme', 'PUT', {schemeId: scheme.id, version: 0}), 200);
  const modify = (actor: typeof f.admin, securityLevelId: string) =>
    f.request(actor, path, 'PATCH', {title: 'Договор согласован', securityLevelId});
  await rejected(await modify(f.member, level.id), 403, 'FORBIDDEN');
  await rejected(await modify(f.admin, randomUUID()), 404, 'NOT_FOUND');
  assert.equal((await response<Issue>(await f.request(f.member, path), 200)).title, parent.title);
  const updated = await response<Issue>(await modify(f.admin, level.id), 200);
  assert.equal(updated.title, 'Договор согласован');
  assert.equal(updated.extensions?.securityLevelId, level.id);
  const childPath = '/issues/' + child.key;
  const inherited = await response<Issue>(await f.request(f.member, childPath), 200);
  assert.equal(inherited.extensions?.securityLevelId, level.id);
  await rejected(await f.request(f.viewer, path), 404, 'NOT_FOUND');
  const missingScreen = await response(await f.request(f.viewer, '/issues/SHIP-999/screens'), 404);
  const hiddenScreen = await response(await f.request(f.viewer, path + '/screens'), 404);
  assert.deepEqual(hiddenScreen, missingScreen);
  await rejected(await f.request(f.viewer, path + '/screens/pins', 'PUT', {version: 0, fields: ['dueDate']}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, childPath, 'PATCH', {securityLevelId: null}), 409, 'SUBTASK_INHERITS_SECURITY');
  await response(await f.request(f.admin, path + '/security', 'PUT', {levelId: null}), 204);
  assert.equal((await response<Issue>(await f.request(f.viewer, path), 200)).extensions?.securityLevelId, undefined);
});
