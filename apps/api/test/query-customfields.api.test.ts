import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, CustomFieldKind, Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const fields = (projectId: string) => '/projects/' + projectId + '/custom-fields';
const cf = (field: CustomFieldDefinition) => 'cf[' + field.id + ']';
const changes = (values: Record<string, unknown>) => ({extensions: {customFields: values}});
async function field(f: Fixture, name: string, kind: CustomFieldKind, extra = {}) {
  return response<CustomFieldDefinition>(
    await f.request(f.admin, fields(f.main.id), 'POST', {name, kind, ...extra}), 201,
  );
}
async function issue(f: Fixture, title: string, values: Record<string, unknown>, typeId?: string) {
  return response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title, typeId, ...changes(values)}), 201,
  );
}
const search = (f: Fixture, actor: IssueTestUser, q: string) =>
  f.request(actor, '/query/search?' + new URLSearchParams({q}));
async function keys(f: Fixture, q: string, actor = f.viewer) {
  const {items, count} = await response<{items: {key: string}[]; count: number}>(await search(f, actor, q), 200);
  assert.equal(count, items.length, q);
  return items.map(({key}) => key);
}
const suggestions = (f: Fixture, actor: IssueTestUser, field: string, prefix = '') =>
  f.request(actor, '/query/suggestions?' + new URLSearchParams({field, prefix}));

test('custom sort names are unique within the TQL project and issue type context', async (t) => {
  const f = await issueFixture(t);
  const name = 'Акт приёмки';
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const task = await field(f, name, 'text', {typeIds: [types.find(({isDefault}) => isDefault)!.id]});
  const bugType = types.find(({name}) => name === 'Баг')!;
  const bug = await field(f, name.toUpperCase(), 'text', {typeIds: [bugType.id]});
  const other = await f.project('YARD', f.outsider);
  const outside = await response<CustomFieldDefinition>(
    await f.request(f.outsider, fields(other.id), 'POST', {name, kind: 'text'}), 201,
  );
  const note = await field(f, 'Грузополучатель', 'text');
  await issue(f, 'Открытая накладная', {[bug.id]: 'Подписано'}, bugType.id);
  const metadata = (q: string) => f.request(f.viewer, '/query/suggestions?' + new URLSearchParams({q}));
  const names = async (q: string) => (await response<{columnSortNames: Record<string, string>}>(await metadata(q), 200)).columnSortNames;
  assert.deepEqual(await names(''), {[cf(note)]: 'Грузополучатель'});
  assert.deepEqual(await names('project = SHIP AND type = "' + bugType.id + '"'), {
    [cf(bug)]: bug.name, [cf(note)]: note.name,
  });
  assert.deepEqual(await names('project = SHIP AND type != "Баг"'), {
    [cf(task)]: task.name, [cf(note)]: note.name,
  });
  assert.deepEqual(await names('project = MISSING OR (project = YARD AND type = "Баг")'), {[cf(note)]: note.name});
  await rejected(await metadata('project = ('), 400, 'TQL_INVALID');
  await rejected(await metadata('type = "Несуществующий тип"'), 400, 'TQL_INVALID');
  await rejected(await metadata(cf(outside) + ' IS EMPTY'), 400, 'TQL_INVALID');
});

test('custom text substring searches match rich projections and keep LIKE metacharacters literal for both renderers', async t => {
  const f = await issueFixture(t);
  const rich = await field(f, 'Текст акта', 'textarea');
  const plain = await field(f, 'Архивный текст акта', 'textarea', {renderer: 'plain'});
  const marked = '100% _Ёлка_ склад_7';
  const subject = await issue(f, 'Приёмка партии', {[rich.id]: marked, [plain.id]: marked});
  const literal = await issue(f, 'Повторный осмотр', {[plain.id]: '100% Ёлка склад_7'});
  await issue(f, 'Похожая маркировка', {[rich.id]: '1000 _Ёлка_ складX7', [plain.id]: '1000 _Ёлка_ складX7'});
  const secret = await issue(f, 'Закрытая приёмка', {[rich.id]: marked, [plain.id]: marked});
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Частные поставки', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);
  for (const value of [rich, plain]) {
    assert.deepEqual(await keys(f, cf(value) + ' ~ "100% _ЁЛКА_ СКЛАД_7"'), [subject.key]);
    assert.deepEqual(await keys(f, cf(value) + ' ~ "100_ _Ёлка_ склад_7"'), []);
    assert.deepEqual(await keys(f, cf(value) + ' ~ "100% _Ёлка_ склад__"'), []);
  }
  assert.deepEqual(await keys(f, cf(rich) + ' ~ "100% ёлка склад_7"'), [subject.key]);
  assert.deepEqual(await keys(f, cf(plain) + ' ~ "100% ёлка склад_7"'), [literal.key]);
});

test('custom TQL fields filter by type and stable ID, sort, and read typed history', async (t) => {
  const f = await issueFixture(t);
  const note = await field(f, 'Заметка склада', 'textarea');
  const volume = await field(f, 'Объём груза', 'number');
  const arrival = await field(f, 'Дата приёмки', 'date');
  const deadline = await field(f, 'Время приёмки', 'datetime');
  const region = await field(f, 'Регион', 'multiselect', {options: ['Север', 'Юго-Восток']});
  const shift = await field(f, 'Смена', 'select', {options: ['Утренняя', 'Ночная']});
  const owner = await field(f, 'Ответственный за накладную', 'user');
  const crew = await field(f, 'Команда приёмки', 'users');
  const marks = await field(f, 'Маркировка', 'labels');
  const link = await field(f, 'Акт', 'url');
  const draft = await issue(f, 'Накладная без оценки', {});
  const truck = await issue(f, 'Фура с комплектующими', {
    [note.id]: 'Проверка завершена\n' + 'Утверждённый комплект. '.repeat(350) + '100% _упаковка_',
    [volume.id]: 12.75,
    [arrival.id]: '2027-03-15',
    [deadline.id]: '2027-03-15T11:15:00+03:00',
    [region.id]: region.options.map(({id}) => id),
    [shift.id]: shift.options[0]!.id,
    [owner.id]: f.member.id,
    [crew.id]: [f.member.id, f.admin.id],
    [marks.id]: ['пломба № 42', 'досмотр'],
    [link.id]: 'https://example.test/acts/224',
  });
  const van = await issue(f, 'Фургон с актами', {[volume.id]: -4.5, [arrival.id]: '2027-04-13'});
  await response(await f.request(f.admin, '/issues/' + truck.key, 'PATCH', changes({
    [volume.id]: 24.5, [arrival.id]: '2027-03-18', [region.id]: [region.options[1]!.id],
    [deadline.id]: '2027-03-16T11:15:00+03:00', [shift.id]: shift.options[1]!.id,
  })), 200);
  for (const [q, expected] of [
    ['"Заметка склада" ~ "100% _УПАКОВКА_"', [truck.key]],
    ['"Заметка склада" ~ "100_ _упаковка_"', []],
    [cf(volume) + ' >= 2.45e1 AND "Дата приёмки" < 2027-04-01', [truck.key]],
    [cf(volume) + ' WAS 12.75 AND ' + cf(volume) + ' CHANGED AFTER 2020-01-01', [truck.key]],
    [cf(arrival) + ' WAS 2027-03-15', [truck.key]],
    [cf(deadline) + ' WAS "2027-03-15T08:15:00Z"', [truck.key]],
    [cf(region) + ' WAS "Север" AND ' + cf(shift) + ' WAS "' + shift.options[0]!.id + '"', [truck.key]],
    [cf(region) + ' IN ("' + region.options[1]!.id + '") AND ' + cf(shift) + ' = "Ночная"', [truck.key]],
    [cf(owner) + ' = "Ведущий Карандашей" AND ' + cf(crew) + ' IN ("' + f.admin.id + '")', [truck.key]],
    [cf(marks) + ' = "пломба № 42" AND ' + cf(link) + ' ~ "/acts/"', [truck.key]],
    ['"Объём груза" IS EMPTY', [draft.key]],
    ['ORDER BY "Объём груза"', [van.key, truck.key, draft.key]],
  ] as const) assert.deepEqual(await keys(f, q), expected, q);

  const options = await response<{values: string[]; options: {value: string; label: string}[]}>(
    await suggestions(f, f.viewer, cf(region), 'Юго'), 200,
  );
  assert.deepEqual(options.values, ['Юго-Восток']);
  assert.deepEqual(options.options, [{value: region.options[1]!.id, label: 'Юго-Восток'}]);
  for (const q of [
    'cf[' + randomUUID() + ']' + ' IS EMPTY', 'cf[не-id] = 2', cf(volume) + ' = 1e9999',
    cf(region) + ' = "' + randomUUID() + '"', cf(region) + ' > "Север"',
    cf(arrival) + ' = 2027-02-31', cf(volume) + ' ~ "24"',
  ]) await rejected(await search(f, f.viewer, q), 400, 'TQL_INVALID');
});


test('custom TQL WAS resolves renamed and removed selection labels by option ID', async (t) => {
  const f = await issueFixture(t);
  const shift = await field(f, 'Тип смены', 'select', {options: ['Старая ночная смена', 'Дежурная смена']});
  const regions = await field(f, 'Районы снабжения', 'multiselect', {options: ['Пристань № 4', 'Северный склад']});
  const [night, duty] = shift.options;
  const [dock, warehouse] = regions.options;
  const worked = await issue(f, 'Сверить последние накладные ночной смены', {[shift.id]: night!.id, [regions.id]: [dock!.id]});
  const rename = async (definition: CustomFieldDefinition, options: CustomFieldDefinition['options']) =>
    response(await f.request(f.admin, fields(f.main.id) + '/' + definition.id, 'PATCH', {options}), 200);

  await rename(shift, [{...night!, name: 'Ночная смена терминала'}, duty!]);
  await rename(regions, [{...dock!, name: 'Южный причал'}, warehouse!]);
  assert.deepEqual(await keys(f, cf(shift) + ' WAS "Старая ночная смена"'), [worked.key]);
  assert.deepEqual(await keys(f, cf(regions) + ' WAS "Пристань № 4"'), [worked.key]);
  await rejected(await search(f, f.viewer, cf(shift) + ' = "Старая ночная смена"'), 400, 'TQL_INVALID');
  await rejected(await search(f, f.viewer, cf(shift) + ' WAS "Несуществующая смена"'), 400, 'TQL_INVALID');
  await response(await f.request(f.admin, '/issues/' + worked.key, 'PATCH', changes({
    [shift.id]: duty!.id, [regions.id]: [warehouse!.id],
  })), 200);
  await rename(shift, [duty!]);
  await rename(regions, [warehouse!]);
  assert.deepEqual(await keys(f, cf(shift) + ' WAS "Ночная смена терминала" AND ' + cf(regions) + ' WAS "Пристань № 4"'), [worked.key]);
});

test('custom TQL sorts same-name numbers, timestamps and text by native type across pages', async (t) => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const task = types.find(({isDefault}) => isDefault)!;
  const bug = types.find(({name}) => name === 'Баг')!;
  const epic = types.find(({epic}) => epic)!;
  const name = 'Контрольная отметка';
  const count = await field(f, name, 'number', {typeIds: [task.id]});
  const time = await field(f, name, 'datetime', {typeIds: [bug.id]});
  const marker = await field(f, name, 'text', {typeIds: [epic.id]});
  const dozen = await issue(f, 'Приёмка двенадцати палет', {[count.id]: 12});
  const two = await issue(f, 'Приёмка двух палет', {[count.id]: 2});
  const late = await issue(f, 'Замер после полуночи', {[time.id]: '2027-01-01T00:00:00.000Z'}, bug.id);
  const early = await issue(f, 'Замер перед полуночью', {[time.id]: '2026-12-31T23:59:59.999Z'}, bug.id);
  const tagged = await issue(f, 'Запуск нового терминала', {[marker.id]: 'Проверка принята'}, epic.id);
  const empty = await issue(f, 'Поставка без контрольной отметки', {});
  const q = 'ORDER BY "' + name + '"';
  const ascending = await keys(f, q);
  assert.equal(ascending.at(-1), empty.key);
  assert.equal(ascending.indexOf(two.key) + 1, ascending.indexOf(dozen.key));
  assert.equal(ascending.indexOf(early.key) + 1, ascending.indexOf(late.key));
  assert.ok(ascending.includes(tagged.key));
  const descending = q + ' DESC NULLS FIRST';
  const paginated: string[] = [];
  let cursor: string | null = null;
  do {
    const page: {items: {key: string}[]; nextCursor: string | null} = await response(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({q: descending, limit: '2', ...(cursor ? {cursor} : {})})), 200,
    );
    paginated.push(...page.items.map(({key}) => key));
    cursor = page.nextCursor;
  } while (cursor && paginated.length < 7);
  assert.equal(cursor, null);
  assert.deepEqual(paginated, [...ascending].reverse());

  await response(await f.request(f.admin, fields(f.main.id) + '/' + marker.id, 'PATCH', {name: 'Метка терминала'}), 200);
  const numeric = await response<{values: string[]}>(
    await suggestions(f, f.viewer, name, '12'), 200,
  );
  assert.deepEqual(numeric.values, ['12']);
});

test('custom TQL values respect field contexts and security levels in search, history and suggestions', async (t) => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const task = types.find(({isDefault}) => isDefault)!;
  const bug = types.find(({name}) => name === 'Баг')!;
  const contact = await field(f, 'Получатель', 'users', {typeIds: [task.id]});
  const otherContact = await field(f, 'Получатель', 'text', {typeIds: [bug.id]});
  const marker = await field(f, 'Отметка склада', 'text', {typeIds: [task.id]});
  const visible = await issue(f, 'Открытая поставка', {[contact.id]: [f.member.id]});
  const secret = await issue(f, 'Закрытая поставка', {
    [contact.id]: [f.admin.id], [marker.id]: 'Акт служебного расследования',
  });
  const outside = await issue(f, 'Простой баг', {[otherContact.id]: 'Оператор смены'}, bug.id);
  // Stored data may survive a context change.
  await f.db.pool.query(
    'INSERT INTO customfield_values(issue_id,field_id,value,text_value) VALUES($1,$2,to_jsonb($3::text),$3)',
    [outside.id, marker.id, 'Архивная отметка'],
  );
  const levels = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id: string}>(await f.request(f.admin, levels, 'POST', {
    name: 'Расследование', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await keys(f, '"Получатель" = "Ведущий Карандашей"'), [visible.key]);
  assert.deepEqual(await keys(f, '"Получатель" = "Оператор смены"'), [outside.key]);
  assert.deepEqual(await keys(f, cf(marker) + ' IS EMPTY ORDER BY rank'), [visible.key, outside.key]);
  assert.deepEqual(await keys(f, cf(marker) + ' ~ "расследования"'), []);
  assert.deepEqual(await keys(f, cf(marker) + ' CHANGED'), []);
  assert.deepEqual(await keys(f, cf(marker) + ' ~ "расследования"', f.admin), [secret.key]);
  assert.deepEqual(await keys(f, cf(marker) + ' CHANGED', f.admin), [secret.key]);
  assert.deepEqual(await keys(f, cf(marker) + ' ~ "Архивная"', f.admin), []);
  const users = async (actor: IssueTestUser) =>
    (await response<{values: string[]}>(await suggestions(f, actor, cf(contact)), 200)).values;
  assert.deepEqual(await users(f.viewer), ['Ведущий Карандашей']);
  assert.deepEqual(await users(f.admin), ['Архивариус Декораций', 'Ведущий Карандашей']);
  assert.deepEqual(await keys(f, cf(contact) + ' = currentUser()', f.member), [visible.key]);
  await rejected(await suggestions(f, f.viewer, 'cf[' + randomUUID() + ']'), 400, 'TQL_INVALID');
});

test('custom TQL catalog refreshes names, protects private definitions and handles built-in name collisions', async (t) => {
  const f = await issueFixture(t);
  const status = await field(f, 'status', 'text');
  const other = await f.project('YARD', f.outsider);
  const secret = await response<CustomFieldDefinition>(
    await f.request(f.outsider, fields(other.id), 'POST', {name: 'Тариф двора', kind: 'number'}), 201,
  );
  const first = await issue(f, 'Оформить возврат', {[status.id]: 'запрошен'});
  assert.deepEqual(await keys(f, '"status" = "запрошен"'), [first.key]);
  assert.deepEqual(await keys(f, 'statusCategory = todo AND status != "Готово"'), [first.key]);
  await rejected(await search(f, f.viewer, cf(secret) + ' > 0'), 400, 'TQL_INVALID');
  const metadata = await response<{fields: {name: string}[]}>(
    await f.request(f.viewer, '/query/suggestions'), 200,
  );
  assert.ok(!metadata.fields.some(({name}) => name === 'Тариф двора' || name === cf(secret)));
  await response(await f.request(f.admin, fields(f.main.id) + '/' + status.id, 'PATCH', {
    name: 'Состояние накладной',
  }), 200);
  const q = '"Состояние накладной" = "запрошен"';
  const deadline = Date.now() + 3500;
  let result = await search(f, f.viewer, q);
  while (result.status === 400 && Date.now() < deadline) {
    await result.json();
    await delay(25);
    result = await search(f, f.viewer, q);
  }
  const {items} = await response<{items: {key: string}[]}>(result, 200);
  assert.deepEqual(items.map(({key}) => key), [first.key]);
  assert.deepEqual(await keys(f, cf(status) + ' = "запрошен"'), [first.key]);
  await rejected(await search(f, f.viewer, cf(status) + ' = ' + String.fromCharCode(0)), 400, 'TQL_INVALID');
});

test('custom people field rejects references to nonexistent users', async (t) => {
  const f = await issueFixture(t);
  const owner = await field(f, 'Координатор', 'user');
  const recipients = await field(f, 'Получатели', 'users');
  const task = await issue(f, 'Проверка накладной', {[owner.id]: f.member.id, [recipients.id]: [f.member.id]});
  assert.deepEqual(await keys(f, cf(owner) + ' = "Ведущий Карандашей" AND ' + cf(recipients) +
    ' IN ("' + f.member.id + '")'), [task.key]);
  for (const q of [
    cf(owner) + ' = "' + randomUUID() + '"',
    cf(recipients) + ' WAS "Несуществующий оператор"',
  ]) await rejected(await search(f, f.viewer, q), 400, 'TQL_INVALID');
});

test('custom field filters keep count, order and cursor visibility through type changes, security levels and deletion', async (t) => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const task = types.find(({isDefault}) => isDefault)!;
  const bug = types.find(({name}) => name === 'Баг')!;
  const seal = await field(f, 'Тип пломбы', 'select', {typeIds: [task.id], options: ['Номерная', 'Силовая', 'Тросовая']});
  const [numbered, power, cable] = seal.options;
  const first = await issue(f, 'Опломбировать секцию рефрижератора', {[seal.id]: numbered!.id}, task.id);
  const second = await issue(f, 'Заменить пломбу после досмотра', {[seal.id]: power!.id}, task.id);
  const retyped = await issue(f, 'Проверить пломбу на прицепе', {[seal.id]: cable!.id}, task.id);
  const q = cf(seal) + ' IN ("Номерная", "Силовая", "Тросовая") ORDER BY ' + cf(seal);
  const read = async (who: IssueTestUser, cursor?: string, query = q) => response<{
    items: {key: string}[]; count: number; nextCursor: string | null;
  }>(await f.request(who, '/query/search?' + new URLSearchParams({q: query, limit: '1', ...(cursor && {cursor})})), 200);
  const walk = async (who: IssueTestUser, query = q): Promise<string[]> => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(who, cursor, query);
      found.push(...page.items.map(({key}) => key));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // The status predicate keeps the same filter on the full issue heap.
    if (!query.startsWith('status ')) assert.deepEqual(await walk(who, 'status IS NOT EMPTY AND ' + query), found, query);
    return found;
  };
  const opening = await read(f.viewer);
  assert.equal(opening.count, 3);
  assert.deepEqual(await walk(f.viewer), [first.key, second.key, retyped.key]);
  assert.deepEqual(await walk(f.viewer, '"Тип пломбы" = "Силовая" ORDER BY "Тип пломбы"'), [second.key]);

  await f.db.transaction(async ({client}) => {
    await client.query('UPDATE issues SET type_id=$2 WHERE id=$1', [retyped.id, bug.id]);
    assert.equal((await read(f.viewer)).count, 3, 'uncommitted type change is invisible');
  });
  assert.deepEqual(await walk(f.viewer), [first.key, second.key]);
  await walk(f.viewer, cf(seal) + ' IS EMPTY');
  await response(await f.request(f.admin, '/issues/' + retyped.key, 'PATCH', {typeId: task.id}), 200);
  assert.deepEqual(await walk(f.viewer), [first.key, second.key, retyped.key]);

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Досмотровые акты', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + second.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await walk(f.viewer), [first.key, retyped.key]);
  assert.deepEqual(await walk(f.admin), [first.key, second.key, retyped.key]);
  assert.equal((await read(f.viewer, opening.nextCursor!)).items[0]?.key, retyped.key);
  await response(await f.request(f.admin, '/issues/' + first.key, 'DELETE'), 204);
  assert.equal((await read(f.viewer)).count, 1);
  assert.deepEqual(await walk(f.admin), [second.key, retyped.key]);
});
