import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, Issue, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const patch = (id: string, value: unknown) => ({extensions: {customFields: {[id]: value}}});
const path = (id: string) => '/projects/' + id + '/custom-fields';

test('stale global and project user defaults never prevent issue creation, even when required', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const input = {name: 'Куратор поставки', kind: 'user', required: true, defaultValue: f.outsider.id};
  await rejected(await f.request(f.admin, path(f.main.id), 'POST', input), 400, 'INVALID_INPUT');
  const global = await response<CustomFieldDefinition>(await f.request(f.admin, '/custom-fields', 'POST', input), 201);
  const project = await response<CustomFieldDefinition>(await f.request(f.admin, path(f.main.id), 'POST', {
    ...input, name: 'Рецензенты', kind: 'users', defaultValue: [f.viewer.id, f.member.id],
  }), 201);
  const create = (body = {}) => f.request(f.member, f.list, 'POST', {title: 'Сборка спецификации', ...body});
  const issue = await response<Issue>(await create(), 201);
  assert.deepEqual(issue.extensions?.customFields, {[project.id]: [f.viewer.id, f.member.id]});
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.viewer.id]);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.outsider.id]);
  assert.equal((await response<Issue>(await create(), 201)).extensions?.customFields, undefined);
  for (const unavailable of [f.outsider.id, randomUUID()]) {
    await rejected(await create(patch(global.id, unavailable)), 404, 'NOT_FOUND');
    await rejected(await f.request(f.admin, '/custom-fields/' + global.id, 'PATCH', {defaultValue: unavailable}), 404, 'NOT_FOUND');
  }
  await rejected(await f.request(f.admin, path(f.main.id) + '/' + project.id, 'PATCH', {defaultValue: [f.viewer.id]}), 400, 'INVALID_INPUT');
});

test('narrowed required fields are hidden and can be cleared explicitly outside their context', async (t) => {
  const f = await issueFixture(t);
  const catalog = path(f.main.id);
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, catalog, 'POST',
    {name: 'Лист согласования', kind: 'text', required: true}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Согласовать план', ...patch(field.id, 'Подписано')}), 201);
  const route = '/issues/' + issue.key;
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  await response(await f.request(f.admin, catalog + '/' + field.id, 'PATCH',
    {typeIds: [options.types.find((type) => type.id !== issue.typeId)!.id]}), 200);
  assert.equal((await response<Issue>(await f.request(f.member, route), 200)).extensions?.customFields, undefined);
  await response(await f.request(f.member, route, 'PATCH', {title: 'Согласовать новый план'}), 200);
  await rejected(await f.request(f.member, route, 'PATCH', patch(field.id, 'Подмена')), 400, 'CUSTOMFIELD_CONTEXT');
  await response(await f.request(f.member, route, 'PATCH', patch(field.id, null)), 200);
  assert.equal((await f.db.pool.query('SELECT 1 FROM customfield_values WHERE field_id=$1', [field.id])).rowCount, 0);
});

test('confirmed field removal cascades values and preserves named history; deleted issues need no confirmation', async (t) => {
  const f = await issueFixture(t);
  const catalog = path(f.main.id);
  const create = async (name: string) => response<CustomFieldDefinition>(await f.request(f.admin, catalog, 'POST', {name, kind: 'text'}), 201);
  const live = await create('Условия разгрузки');
  const archived = await create('Архивный код');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Разгрузить', ...patch(live.id, 'До обеда')}), 201);
  const removed = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Списать', ...patch(archived.id, 'Ш-77')}), 201);
  const route = catalog + '/' + live.id;
  await rejected(await f.request(f.admin, route, 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  await rejected(await f.request(f.admin, route + '?confirm=maybe', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, route + '?confirm=true', 'DELETE'), 403, 'FORBIDDEN');
  await response(await f.request(f.admin, route + '?confirm=true', 'DELETE'), 204);
  const history = await response<Page<IssueHistory>>(await f.request(f.member, '/issues/' + issue.key + '/history'), 200);
  assert.ok(history.items.some(({display}) => display?.fieldName === 'Условия разгрузки' && display.afterText === 'До обеда'));
  await response(await f.request(f.admin, '/issues/' + removed.key, 'DELETE'), 204);
  await response(await f.request(f.admin, catalog + '/' + archived.id, 'DELETE'), 204);
  const deadline = performance.now() + 10_000;
  const pending = () => f.db.pool.query("SELECT 1 FROM customfield_transfers WHERE field_id=ANY($1::uuid[]) AND state<>'completed'", [[live.id, archived.id]]);
  while ((await pending()).rowCount && performance.now() < deadline) await delay(40);
  assert.equal((await pending()).rowCount, 0);
  assert.equal((await f.db.pool.query('SELECT 1 FROM customfield_values WHERE field_id=ANY($1::uuid[])', [[live.id, archived.id]])).rowCount, 0);
});

test('field names ignore case only across overlapping project and issue type contexts, including simultaneous writes', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const catalog = path(f.main.id);
  const other = await f.project('FAR');
  const input = {name: 'Город доставки', kind: 'text', typeIds: [types[0]!.id]};
  await response(await f.request(f.admin, catalog, 'POST', input), 201);
  await response(await f.request(f.admin, catalog, 'POST', {...input, typeIds: [types[1]!.id]}), 201);
  await response(await f.request(f.admin, path(other.id), 'POST', {...input, typeIds: []}), 201);
  const duplicate = {...input, name: 'ГОРОД ДОСТАВКИ', typeIds: []};
  await rejected(await f.request(f.admin, '/custom-fields', 'POST', duplicate), 409, 'CUSTOMFIELD_DUPLICATE_NAME');
  await rejected(await f.request(f.admin, catalog, 'POST', duplicate), 409, 'CUSTOMFIELD_DUPLICATE_NAME');
  const insert = (route: string) => f.request(f.admin, route, 'POST', {name: 'Точка принятия решения', kind: 'text'});
  const responses = await Promise.all([insert('/custom-fields'), insert(catalog)]);
  assert.deepEqual(responses.map((res) => res.status).sort(), [201, 409]);
});

test('list choices retain IDs when renamed, including values and defaults of single and multiple selections', async (t) => {
  const f = await issueFixture(t);
  for (const kind of ['select', 'multiselect']) {
    const route = path(f.main.id);
    const choice = {id: randomUUID(), name: 'Северный склад'};
    const later = {...choice, name: 'Центральный терминал'};
    const value = kind === 'select' ? choice.id : [choice.id];
    const field = await response<CustomFieldDefinition>(await f.request(f.admin, route, 'POST', {
      name: 'Пункт погрузки ' + kind, kind, options: [choice], defaultValue: value,
    }), 201);
    const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Отгрузить партию'}), 201);
    const update = await response<CustomFieldDefinition>(await f.request(f.admin, route + '/' + field.id, 'PATCH', {options: [later]}), 200);
    assert.deepEqual(update.options, [later]);
    const saved = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
    assert.deepEqual((saved.extensions!.customFields as Record<string, unknown>)[field.id], value);
    const {rows} = await f.db.pool.query('SELECT value,text_value,list_value FROM customfield_values WHERE issue_id=$1 AND field_id=$2', [issue.id, field.id]);
    assert.deepEqual(rows[0]!.value, value);
    assert.deepEqual(rows[0]![kind === 'select' ? 'text_value' : 'list_value'], value);
  }
});
