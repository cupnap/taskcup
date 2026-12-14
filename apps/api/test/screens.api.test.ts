import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const catalog = '/admin/screens/';
const tabs = [{id: randomUUID(), name: 'Основные сведения', fields: ['title']},
  {id: randomUUID(), name: 'Планирование работ', fields: ['dueDate', 'description']}];

async function openFixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const owner = await f.user('Системный администратор');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [owner.id]);
  const {types} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const type = types.find(item => item.isDefault)!;
  return {...f, owner, type, types, base: '/projects/' + f.main.id + '/screens'};
}

type Entry = {id: string; version: number};
type Presentation = {view: {tabs: typeof tabs} | null; edit: {tabs: typeof tabs} | null;
  layout: {field: string; section: string}[]; pins: string[]; pinVersion: number; canConfigure: boolean};

test('screens and ordered tabs are assigned by operation and issue type with a default fallback', async t => {
  const f = await openFixture(t);
  const screen = await response<Entry>(await f.request(f.owner, catalog + 'screens', 'POST', {
    name: 'Регистрация поставки', description: 'Два раздела для заполнения', tabs, required: ['title', 'dueDate'],
  }), 201);
  const editTabs = [{...tabs[0]!, name: 'Редактирование', fields: ['title']}];
  const edit = await response<Entry>(await f.request(f.owner, catalog + 'screens', 'POST', {
    name: 'Корректировка поставки', description: '', tabs: editTabs, required: [],
  }), 201);
  const override = await response<Entry>(await f.request(f.owner, catalog + 'screen-schemes', 'POST', {
    name: 'Экран для ошибок', description: '', defaultScreenId: edit.id,
  }), 201);
  const bug = f.types.find(item => item.id !== f.type.id && !item.epic && !item.subtask)!;
  const operations = await response<Entry>(await f.request(f.owner, catalog + 'screen-schemes', 'POST', {
    name: 'Заявки склада', description: '', defaultScreenId: screen.id, createScreenId: null, editScreenId: edit.id, viewScreenId: null,
  }), 201);
  const types = await response<Entry>(await f.request(f.owner, catalog + 'type-screen-schemes', 'POST', {
    name: 'Типы заявок склада', description: '', defaultSchemeId: operations.id,
    mappings: [{typeId: bug.catalogueId, schemeId: override.id}],
  }), 201);
  const get = () => f.request(f.member, f.base + '/create?typeId=' + f.type.id);
  assert.equal(await response(await get(), 200), null);
  await response(await f.request(f.admin, f.base + '/scheme', 'PUT', {schemeId: types.id, version: 0}), 200);
  await rejected(await f.request(f.member, f.list, 'POST', {title: 'Согласовать новую дату'}), 422, 'SCREEN_FIELD_REQUIRED');
  await rejected(await f.request(f.member, f.list, 'POST', {title: 'Согласовать новую дату', dueDate: '2027-03-15', labels: ['снабжение']}), 400, 'SCREEN_FIELD_UNAVAILABLE');
  const creation = await response<{tabs: typeof tabs}>(await get(), 200);
  assert.deepEqual(creation.tabs, tabs);
  const overridden = await response<{tabs: typeof tabs}>(await f.request(f.member, f.base + '/create?typeId=' + bug.id), 200);
  assert.deepEqual(overridden.tabs, editTabs);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать новую дату', dueDate: '2027-03-15', description: 'Перенос по просьбе склада',
  }), 201);
  const path = '/issues/' + issue.key;
  const config = await response<Presentation>(await f.request(f.viewer, path + '/screens'), 200);
  assert.deepEqual(config.view?.tabs, tabs);
  assert.deepEqual(config.edit?.tabs, editTabs);
  await rejected(await f.request(f.member, path, 'PATCH', {dueDate: '2027-03-22'}), 400, 'SCREEN_FIELD_UNAVAILABLE');
  assert.equal((await response<Issue>(await f.request(f.member, path, 'PATCH', {title: 'Новая дата согласована'}), 200)).title,
    'Новая дата согласована');
  const removal = await f.request(f.owner, catalog + 'screens/' + screen.id + '?version=' + screen.version, 'DELETE');
  assert.equal(removal.status, 409);
});

test('layout is per type, hide-when-empty is explicit, and pins belong to a single viewer across issues', async t => {
  const f = await openFixture(t);
  const create = (title: string) => f.request(f.member, f.list, 'POST', {title});
  const [issue, next] = [await response<Issue>(await create('Доставка на Север'), 201),
    await response<Issue>(await create('Доставка на Юг'), 201)];
  const path = '/issues/' + issue.key + '/screens';
  const layoutPath = f.base + '/layout/' + f.type.id;
  const layout = [{field: 'description', section: 'description'}, {field: 'dueDate', section: 'empty'},
    {field: 'labels', section: 'hidden'}];
  await rejected(await f.request(f.viewer, layoutPath, 'PUT', {version: 0, fields: layout}), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, layoutPath, 'PUT', {version: 0, fields: layout}), 200);
  const stale = await f.request(f.admin, layoutPath, 'PUT', {version: 0, fields: []});
  assert.equal(stale.status, 409);
  const secondType = f.types.find(item => item.id !== f.type.id && !item.subtask)!;
  const anotherLayout = await response<{fields: unknown[]}>(await f.request(f.admin, f.base + '/layout/' + secondType.id), 200);
  assert.deepEqual(anotherLayout.fields, []);
  const own = await response<Presentation>(await f.request(f.admin, path), 200);
  assert.equal(own.canConfigure, true);
  assert.deepEqual(own.layout, layout);
  const viewer = await response<Presentation>(await f.request(f.viewer, path), 200);
  assert.equal(viewer.canConfigure, false);
  await response(await f.request(f.viewer, path + '/pins', 'PUT', {version: viewer.pinVersion, fields: ['dueDate']}), 200);
  const other = await response<Presentation>(await f.request(f.viewer, '/issues/' + next.key + '/screens'), 200);
  assert.deepEqual(other.pins, ['dueDate']);
  assert.deepEqual((await response<Presentation>(await f.request(f.member, path), 200)).pins, []);
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, '/issues/SHIP-999/screens'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, f.base + '/layout/no-uuid'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, path + '/pins', 'PUT', {version: 1, fields: ['dueDate', 'dueDate']}), 400, 'INVALID_INPUT');
  const updates = await Promise.all([
    f.request(f.viewer, path + '/pins', 'PUT', {version: 1, fields: ['dueDate', 'priorityId']}),
    f.request(f.viewer, '/issues/' + next.key + '/screens/pins', 'PUT', {version: 1, fields: ['authorId']}),
  ]);
  assert.deepEqual(updates.map(result => result.status).sort(), [200, 409]);
  const winner = await response<{fields: string[]}>(updates.find(result => result.status === 200)!, 200);
  const final = await response<Presentation>(await f.request(f.viewer, path), 200);
  assert.deepEqual(final.pins, winner.fields);
  assert.equal(final.pinVersion, 2);
});
