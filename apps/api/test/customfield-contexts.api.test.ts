import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldContext, CustomFieldDefinition, Issue, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('concurrent context updates cannot overlap, orphan a selected option, or expose another field’s context', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/custom-fields';
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find((type) => type.name === 'Баг')!;
  const normal = types.find((type) => type.isDefault)!;
  const createField = async (name: string) => response<CustomFieldDefinition>(
    await f.request(f.admin, path, 'POST', {name, kind: 'select', options: ['Пункт выдачи']}), 201,
  );
  const field = await createField('Место передачи документов');
  const other = await createField('Срок передачи документов');
  const contexts = path + '/' + field.id + '/contexts';
  const option = {id: randomUUID(), name: 'Контроль качества'};
  const createContext = (name: string, typeId: string) => f.request(f.admin, contexts, 'POST', {
    name, typeIds: [typeId], options: [option], defaultValue: option.id,
  });

  const first = await Promise.all([
    createContext('Проверка при дефекте', bug.id),
    createContext('Приёмка дефекта', bug.id),
  ]);
  first.sort((left, right) => left.status - right.status);
  const saved = await response<CustomFieldContext>(first[0]!, 201);
  await rejected(first[1]!, 409, 'CUSTOMFIELD_OVERLAPPING_CONTEXT');
  await rejected(await createContext('Обычная обработка с чужой опцией', normal.id), 400, 'INVALID_INPUT');
  const ownOption = {id: randomUUID(), name: 'Отдел приёмки'};
  const second = await response<CustomFieldContext>(await f.request(f.admin, contexts, 'POST', {
    name: 'Обычная обработка', typeIds: [normal.id], options: [ownOption],
  }), 201);
  const firstPage = await response<Page<CustomFieldContext>>(await f.request(f.admin, contexts + '?limit=1'), 200);
  assert.ok(firstPage.nextCursor);
  const secondPage = await response<Page<CustomFieldContext>>(
    await f.request(f.admin, contexts + '?limit=1&cursor=' + firstPage.nextCursor), 200,
  );
  assert.deepEqual(new Set([...firstPage.items, ...secondPage.items].map(({id}) => id)), new Set([saved.id, second.id]));
  await rejected(await f.request(f.viewer, contexts), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, contexts), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, path + '/' + other.id + '/contexts/' + saved.id, 'PATCH', {
    name: 'Доступ к контексту другого поля',
  }), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, contexts + '/мусор', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, contexts + '/' + second.id, 'PATCH', {typeIds: [bug.id]}), 409, 'CUSTOMFIELD_OVERLAPPING_CONTEXT');

  await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Передать акт сверки', typeId: bug.id}), 201);
  await rejected(await f.request(f.admin, contexts + '/' + saved.id, 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  await response(await f.request(f.admin, contexts + '/' + second.id, 'DELETE'), 204);
  const {items} = await response<Page<CustomFieldContext>>(await f.request(f.admin, contexts), 200);
  assert.deepEqual(items.map(({id}) => id), [saved.id]);
  const {rows} = await f.db.pool.query<{payload: object}>(
    "SELECT payload FROM outbox_events WHERE type='customfields.context.changed' AND payload->>'fieldId'=$1 ORDER BY position",
    [field.id],
  );
  assert.deepEqual(rows.map(({payload}) => payload), [
    {projectId: f.main.id, actorId: f.admin.id, fieldId: field.id, contextId: saved.id, operation: 'created'},
    {projectId: f.main.id, actorId: f.admin.id, fieldId: field.id, contextId: second.id, operation: 'created'},
    {projectId: f.main.id, actorId: f.admin.id, fieldId: field.id, contextId: second.id, operation: 'deleted'},
  ]);
});

test('historical choice names are searchable only in the context that issued them', async (t) => {
  const f = await issueFixture(t);
  const remote = await f.project('YARD');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const field = await response<CustomFieldDefinition>(await f.request(f.outsider, '/custom-fields', 'POST', {
    name: 'Вид отгрузки', kind: 'select', options: ['Обычная отгрузка'],
  }), 201);
  const path = '/custom-fields/' + field.id + '/contexts';
  const option = {id: randomUUID(), name: 'Контроль закрытого склада'};
  const context = await response<CustomFieldContext>(await f.request(f.outsider, path, 'POST', {
    name: 'Складской проект', projectIds: [remote.id], options: [option], defaultValue: option.id,
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, '/projects/' + remote.id + '/issues', 'POST', {
    title: 'Сверка внутренних документов',
  }), 201);
  await response(await f.request(f.outsider, path + '/' + context.id, 'PATCH', {
    options: [{...option, name: 'История обработки на складе'}],
  }), 200);
  const history = await response<Page<IssueHistory>>(await f.request(f.admin, '/issues/' + issue.key + '/history'), 200);
  assert.equal(history.items.find(row => row.field === 'customFields.' + field.id)?.display?.afterText, 'История обработки на складе');
  const search = '/query/search?' + new URLSearchParams({q: '"Вид отгрузки" WAS "' + option.name + '"'});
  const own = await response<{count: number}>(await f.request(f.admin, search), 200);
  assert.equal(own.count, 1);
  await rejected(await f.request(f.viewer, search), 400, 'TQL_INVALID');
  const {rows} = await f.db.pool.query<{project_ids: string[]; type_ids: string[]}>(
    'SELECT project_ids,type_ids FROM customfield_option_names WHERE field_id=$1 AND option_id=$2 AND name=$3',
    [field.id, option.id, option.name],
  );
  assert.deepEqual(rows, [{project_ids: [remote.id], type_ids: []}]);
});
