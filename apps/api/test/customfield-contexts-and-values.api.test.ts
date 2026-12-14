import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {CustomFieldDefinition, Issue, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('context defaults and disabled options stay local to a type and preserve stored values', async (t) => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/custom-fields';
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find((type) => type.name === 'Баг')!;
  const choice = {id: randomUUID(), name: 'Экспедиция'};
  const other = {id: randomUUID(), name: 'Склад'};
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, path, 'POST', {
    name: 'Место приёмки', kind: 'select', options: ['Пункт выдачи'], defaultValue: 'Пункт выдачи',
    description: 'Куда доставить груз', helpText: 'Уточните адрес по договору',
  }), 201);
  assert.equal(field.defaultValue, field.options[0]!.id);
  const url = path + '/' + field.id + '/contexts';
  const context = {name: 'Отдельная обработка дефектов', typeIds: [bug.id], options: [choice, other], defaultValue: choice.id};
  await rejected(await f.request(f.member, url, 'POST', context), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, url, 'POST', context), 404, 'NOT_FOUND');
  const {id} = await response<{id: string}>(await f.request(f.admin, url, 'POST', context), 201);
  assert.equal((await response<Page<CustomFieldDefinition>>(await f.request(f.viewer, path + '?typeId=' + bug.id), 200)).items
    .find((item) => item.id === field.id)?.defaultValue, choice.id);
  const create = (body: object) => f.request(f.member, f.list, 'POST', {title: 'Груз на осмотре', ...body});
  const old = await response<Issue>(await create({typeId: bug.id}), 201);
  assert.deepEqual(old.extensions?.customFields, {[field.id]: choice.id});
  const updated = {options: [other, {...choice, disabled: true}], defaultValue: other.id};
  await response(await f.request(f.admin, url + '/' + id, 'PATCH', updated), 200);
  const found = await response<Issue>(await f.request(f.viewer, '/issues/' + old.key), 200);
  assert.deepEqual(found.extensions?.customFields, {[field.id]: choice.id});
  await rejected(await create({typeId: bug.id, extensions: {customFields: {[field.id]: choice.id}}}), 400, 'INVALID_INPUT');
  assert.deepEqual((await response<Issue>(await create({typeId: bug.id}), 201)).extensions?.customFields, {[field.id]: other.id});
  assert.deepEqual((await response<Issue>(await create({}), 201)).extensions?.customFields, {[field.id]: field.defaultValue});
});

test('new field types validate ordered choices, references and read-only values', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const root = {id: randomUUID(), name: 'Испания'};
  const child = {id: randomUUID(), name: 'Севилья', parentId: root.id};
  for (const [kind, extra, good, bad] of [
    ['cascade', {options: [root, child]}, [root.id, child.id], [child.id, root.id]],
    ['radio', {options: [root]}, root.id, randomUUID()],
    ['checkboxes', {options: [root]}, [root.id], [root.id, root.id]],
    ['project', {}, f.main.id, randomUUID()],
    ['readonly', {defaultValue: 'Указано бухгалтерией'}, undefined, 'Ручная правка'],
  ] as const) {
    const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
      name: 'Проверка ' + kind, kind, ...extra,
    }), 201);
    const create = (value: unknown) => f.request(f.member, f.list, 'POST', {
      title: 'Обработка документов', ...(value === undefined ? {} : {extensions: {customFields: {[field.id]: value}}}),
    });
    const issue = await response<Issue>(await create(good), 201);
    assert.deepEqual((issue.extensions?.customFields as Record<string, unknown>)[field.id], good ?? field.defaultValue);
    await rejected(await create(bad), kind === 'project' ? 404 : 400, kind === 'project' ? 'NOT_FOUND' : 'INVALID_INPUT');
  }
  const flag = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Служебная отметка', kind: 'hidden-switch', defaultValue: false,
  }), 201);
  const protectedIssue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить служебную отметку'}), 201);
  const route = '/issues/' + protectedIssue.key;
  const value = {extensions: {customFields: {[flag.id]: true}}};
  await rejected(await f.request(f.member, route, 'PATCH', value), 400, 'CUSTOMFIELD_CONTEXT');
  const updated = await response<Issue>(await f.request(f.admin, route, 'PATCH', value), 200);
  assert.ok(!(flag.id in (updated.extensions?.customFields as Record<string, unknown>)));
  const {rows: [stored]} = await f.db.pool.query<{value: unknown}>(
    'SELECT value FROM customfield_values WHERE issue_id=$1 AND field_id=$2', [protectedIssue.id, flag.id],
  );
  assert.equal(stored?.value, true);
  assert.ok(!(await (await f.request(f.member, route + '/history')).text()).includes(flag.id));
});

test('a scheme hides a previously stored value from card, history and TQL and explains why', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Условия поставки', kind: 'text',
  }), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить график', extensions: {customFields: {[field.id]: 'Секретное условие'}},
  }), 201);
  const global = '/custom-fields/configurations';
  await rejected(await f.request(f.admin, global, 'POST', {name: 'Закупки', rules: []}), 403, 'FORBIDDEN');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const config = await response<{id: string}>(await f.request(f.outsider, global, 'POST', {
    name: 'Закупки', rules: [{fieldId: field.id, hidden: true}],
  }), 201);
  const scheme = await response<{id: string}>(await f.request(f.outsider, '/custom-fields/schemes', 'POST', {
    name: 'Документооборот', defaultConfigurationId: config.id,
  }), 201);
  const attachment = fields + '/scheme';
  await rejected(await f.request(f.member, attachment, 'PUT', {schemeId: scheme.id}), 403, 'FORBIDDEN');
  await response(await f.request(f.outsider, attachment, 'PUT', {schemeId: scheme.id}), 200);
  const card = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(card.extensions?.customFields, undefined);
  const history = await response<unknown>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.ok(!JSON.stringify(history).includes('Секретное условие'));
  const search = await response<{count: number}>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({
    q: '"Условия поставки" = "Секретное условие"',
  })), 200);
  assert.equal(search.count, 0);
  const why = await response<{reason: string}>(await f.request(f.admin, fields + '/' + field.id + '/visibility?typeId=' + issue.typeId), 200);
  assert.equal(why.reason, 'hidden');
  await rejected(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {
    extensions: {customFields: {[field.id]: null}},
  }), 400, 'CUSTOMFIELD_CONTEXT');
  await response(await f.request(f.outsider, attachment, 'PUT', {schemeId: null}), 200);
  const restored = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.deepEqual(restored.extensions?.customFields, {[field.id]: 'Секретное условие'});
});

test('cascadeOption and choiceOption search parent, child, empty and stored option IDs', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const parent = {id: randomUUID(), name: 'Испания'};
  const child = {id: randomUUID(), name: 'Севилья', parentId: parent.id};
  const cascade = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Адрес приёмки', kind: 'cascade', options: [parent, child],
  }), 201);
  const choice = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Тип поставки', kind: 'checkboxes', options: ['Хрупкий груз', 'Сухой груз'],
  }), 201);
  const create = async (customFields: Record<string, unknown>) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Поставка на склад', extensions: {customFields}}), 201);
  const city = await create({[cascade.id]: [parent.id, child.id], [choice.id]: [choice.options[0]!.id]});
  const country = await create({[cascade.id]: [parent.id], [choice.id]: [choice.options[1]!.id]});
  const empty = await create({});
  const query = (q: string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({q}));
  for (const [q, expected] of [
    ['"Адрес приёмки" IN cascadeOption("Испания", "Севилья")', [city.key]],
    ['"Адрес приёмки" IN cascadeOption("Испания", none)', [country.key]],
    ['"Адрес приёмки" IN cascadeOption(none)', [empty.key]],
    ['"Адрес приёмки" IN cascadeOption("Испания")', [city.key, country.key]],
    ['"Адрес приёмки" NOT IN cascadeOption(none)', [city.key, country.key]],
    ['"Тип поставки" IN choiceOption("Хрупкий груз", "' + choice.options[1]!.id + '")', [city.key, country.key]],
  ] as const) {
    const result = await response<{items: {key: string}[]}>(await query(q), 200);
    assert.deepEqual(new Set(result.items.map(({key}) => key)), new Set(expected), q);
  }
  const column = 'cf[' + cascade.id + ']';
  const sorted = await response<{items: {key: string}[]}>(await query(
    'project = SHIP AND ' + column + ' = "Испания" ORDER BY ' + column,
  ), 200);
  assert.deepEqual(sorted.items.map(({key}) => key), [country.key, city.key]);
  for (const q of ['"Адрес приёмки" IN cascadeOption(none, "Севилья")', '"Тип поставки" IN choiceOption()'])
    await rejected(await query(q), 400, 'TQL_INVALID');
});

test('group pickers search by name and project references become private after access is revoked', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const peer = await f.project('PEER', f.admin);
  const {rows: [group]} = await f.db.pool.query<{id: string; name: string}>(
    'INSERT INTO permission_groups(name) VALUES($1) RETURNING id,name', ['Дежурная смена'],
  );
  const directory = fields + '/picker/groups';
  await rejected(await f.request(f.viewer, directory), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, '/custom-fields/picker/groups'), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, directory + '?limit=0'), 400, 'INVALID_INPUT');
  const groups = await response<Page<{id: string; name: string}>>(await f.request(f.admin, directory), 200);
  assert.ok(groups.items.some(({id, name}) => id === group!.id && name === group!.name));
  await rejected(await f.request(f.outsider, fields + '/picker/groups'), 404, 'NOT_FOUND');
  const single = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Дежурная группа', kind: 'group'}), 201);
  const multiple = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Участники смены', kind: 'groups'}), 201);
  const ref = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Связанный проект', kind: 'project'}), 201);
  const create = (actor: typeof f.admin, customFields: Record<string, unknown>) =>
    f.request(actor, f.list, 'POST', {title: 'Дежурство по поставкам', extensions: {customFields}});
  await rejected(await create(f.member, {[ref.id]: peer.id}), 404, 'NOT_FOUND');
  await rejected(await create(f.member, {[single.id]: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await create(f.member, {[single.id]: group!.id}), 404, 'NOT_FOUND');
  const issue = await response<Issue>(await create(f.admin, {
    [ref.id]: peer.id, [single.id]: group!.id, [multiple.id]: [group!.id],
  }), 201);
  const route = '/issues/' + issue.key;
  const controls = await response<Issue>(await f.request(f.member, route), 200);
  assert.deepEqual(controls.extensions?.customFields, {[single.id]: group!.id, [multiple.id]: [group!.id]});
  assert.deepEqual(controls.extensions?.customFieldGroups, {[group!.id]: group!.name});
  assert.ok((await (await f.request(f.member, route + '/history')).text()).includes(group!.name));
  assert.ok(!(await (await f.request(f.member, route + '/history')).text()).includes(peer.id));
  const search = async (actor: typeof f.admin, q: string) =>
    response<{count: number}>(await f.request(actor, '/query/search?' + new URLSearchParams({q})), 200);
  assert.equal((await search(f.member, '"Участники смены" = "Дежурная смена"')).count, 1);
  assert.equal((await search(f.admin, '"Связанный проект" = PEER')).count, 1);
  assert.equal((await search(f.member, '"Связанный проект" = PEER')).count, 0);
  assert.equal((await search(f.member, '"Связанный проект" IS EMPTY')).count, 1);
  await response(await f.request(f.admin, fields + '/' + single.id, 'PATCH', {defaultValue: group!.id}), 200);
  const defaulted = await response<Issue>(await create(f.member, {[single.id]: group!.id}), 201);
  assert.deepEqual(defaulted.extensions?.customFieldGroups, {[group!.id]: group!.name});
});
