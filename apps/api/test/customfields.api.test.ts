import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {
  CustomFieldDefinition,
  CustomFieldKind,
  Issue,
  IssueHistory,
  IssueOptions,
  Page,
} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const path = (id: string) => '/projects/' + id + '/custom-fields';
const patch = (values: Record<string, unknown>) => ({extensions: {customFields: values}});
async function definition(
  f: Fixture,
  name: string,
  kind: CustomFieldKind,
  extra: Record<string, unknown> = {},
) {
  const {
    rows: [row],
  } = await f.db.pool.query<{id: string}>(
    `INSERT INTO customfield_definitions(name,kind,owner_project_id,type_ids,options,default_value,required)
     VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [
      name,
      kind,
      f.main.id,
      extra.typeIds ?? [],
      JSON.stringify(extra.options ?? []),
      JSON.stringify(extra.defaultValue ?? null),
      extra.required ?? false,
    ],
  );
  return row!.id;
}

test('project and global field managers have distinct write scopes, strict inputs and stable pages', async (t) => {
  const f = await issueFixture(t);
  const projectPath = path(f.main.id);
  const body = {
    name: 'Приоритет договора',
    kind: 'select',
    options: ['Обычный', 'Срочный'],
    defaultValue: 'Обычный',
  };
  await rejected(await f.request(f.member, projectPath, 'POST', body), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, projectPath), 404, 'NOT_FOUND');
  const own = await response<CustomFieldDefinition>(await f.request(f.admin, projectPath, 'POST', body), 201);
  assert.equal(own.ownerProjectId, f.main.id);
  assert.deepEqual(own.options.map((option) => option.name), body.options);
  assert.ok(own.options.every((option) => typeof option.id === 'string'));
  const other = await f.project('FAR', f.member);
  await rejected(
    await f.request(f.member, path(other.id) + '/' + own.id, 'PATCH', {name: 'Подмена поля'}),
    404,
    'NOT_FOUND',
  );
  await rejected(
    await f.request(f.admin, projectPath, 'POST', {...body, projectIds: [other.id]}),
    400,
    'INVALID_INPUT',
  );
  await rejected(await f.request(f.admin, '/custom-fields', 'POST', body), 403, 'FORBIDDEN');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const global = await response<CustomFieldDefinition>(
    await f.request(f.outsider, '/custom-fields', 'POST', {...body, name: 'Регион', projectIds: [f.main.id]}),
    201,
  );
  assert.equal(global.ownerProjectId, null);
  const first = await response<Page<CustomFieldDefinition>>(
    await f.request(f.viewer, projectPath + '?limit=1'),
    200,
  );
  assert.ok(first.nextCursor);
  const second = await response<Page<CustomFieldDefinition>>(
    await f.request(f.viewer, projectPath + '?limit=1&cursor=' + first.nextCursor),
    200,
  );
  assert.deepEqual(new Set([first.items[0]?.id, second.items[0]?.id]), new Set([global.id, own.id]));
  await rejected(await f.request(f.admin, projectPath + '/' + global.id, 'DELETE'), 404, 'NOT_FOUND');
  const updated = await response<CustomFieldDefinition>(
    await f.request(f.admin, projectPath + '/' + own.id, 'PATCH', {name: 'Срочность договора'}),
    200,
  );
  assert.equal(updated.name, 'Срочность договора');
  assert.equal(updated.defaultValue, own.options[0]!.id);
  for (const input of [
    {...body, kind: 'bad'},
    {...body, options: ['Обычный', 'Обычный']},
    {...body, defaultValue: 'Другой'},
    {...body, extra: 1},
  ])
    await rejected(await f.request(f.admin, projectPath, 'POST', input), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, projectPath + '?typeId=плохой'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, projectPath + '?typeId=' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(
    await f.request(f.admin, projectPath + '/' + randomUUID(), 'PATCH', {name: 'Нет'}),
    404,
    'NOT_FOUND',
  );
  await rejected(await f.request(f.admin, projectPath + '/мусор', 'DELETE'), 400, 'INVALID_INPUT');
  await response(await f.request(f.admin, projectPath + '/' + own.id, 'DELETE'), 204);
  assert.deepEqual(
    (await response<Page<CustomFieldDefinition>>(await f.request(f.member, path(other.id)), 200)).items,
    [],
  );
  await response(await f.request(f.outsider, '/custom-fields/' + global.id, 'DELETE'), 204);
});

test('all eleven field kinds validate and round-trip through issue creation, card, list, history and outbox', async (t) => {
  const f = await issueFixture(t);
  const choices = ['Москва', 'Санкт-Петербург', 'Воронеж'].map((name) => ({id: randomUUID(), name}));
  const examples: [CustomFieldKind, unknown, unknown][] = [
    ['text', 'Расчёт по договору', 'строка\nперенос'],
    ['textarea', 'Отчёт\n' + 'Проверено. '.repeat(1100), {}],
    ['number', 0, '0'],
    ['date', '2028-02-29', '2027-02-29'],
    ['datetime', '2027-01-19T09:42:00.000Z', '2027-01-19'],
    ['select', choices[0]!.id, 'Неизвестно'],
    ['multiselect', choices.slice(1).map((option) => option.id), ['Неизвестно']],
    ['user', f.admin.id, randomUUID()],
    ['users', [f.admin.id, f.member.id], [f.outsider.id]],
    ['labels', ['первый этап', 'доставка'], ['\0']],
    ['url', 'https://example.test/report?id=42', 'javascript:alert(1)'],
  ];
  const values: Record<string, unknown> = {};
  const bad: [string, unknown, number][] = [];
  for (const [kind, good, invalid] of examples) {
    const id = await definition(f, 'Поле ' + kind, kind, {options: kind.includes('select') ? choices : []});
    values[id] = good;
    bad.push([id, invalid, kind === 'user' ? 404 : 400]);
  }
  const issue = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {title: 'Сверить сроки и смету', ...patch(values)}),
    201,
  );
  const route = '/issues/' + issue.key;
  assert.deepEqual(issue.extensions?.customFields, values);
  assert.deepEqual(
    (await response<Issue>(await f.request(f.viewer, route), 200)).extensions?.customFields,
    values,
  );
  assert.deepEqual(
    (await response<Page<Issue>>(await f.request(f.viewer, f.list), 200)).items[0]?.extensions?.customFields,
    values,
  );
  for (const [id, invalid, status] of bad)
    await rejected(await f.request(f.member, route, 'PATCH', patch({[id]: invalid})), status, status === 404 ? 'NOT_FOUND' : 'INVALID_INPUT');
  const textId = bad[0]![0];
  await rejected(await f.request(f.viewer, route, 'PATCH', patch({[textId]: 'Замена'})), 403, 'FORBIDDEN');
  const updated = await response<Issue>(
    await f.request(f.member, route, 'PATCH', patch({[textId]: 'Оплачено'})),
    200,
  );
  assert.deepEqual(updated.extensions?.customFields, {...values, [textId]: 'Оплачено'});
  const unchanged = await response<Issue>(
    await f.request(f.member, route, 'PATCH', patch({[textId]: 'Оплачено'})),
    200,
  );
  assert.equal(unchanged.updatedAt, updated.updatedAt);
  const history = await response<Page<IssueHistory>>(await f.request(f.member, route + '/history'), 200);
  assert.ok(
    history.items.some(
      (entry) =>
        entry.display?.fieldName === 'Поле text' &&
        entry.display.beforeText === 'Расчёт по договору' &&
        entry.display.afterText === 'Оплачено',
    ),
  );
  const events = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1",
    [issue.id],
  );
  assert.ok(events.rows.some((event) => event.payload.fields.includes('customFields.' + textId)));
  const changes = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='customfields.values.changed' AND payload->>'issueId'=$1 ORDER BY position",
    [issue.id],
  );
  assert.deepEqual(
    changes.rows.map((event) => event.payload.fieldIds),
    [Object.keys(values).sort(), [textId]],
  );
});

test('required/default fields apply without an extensions payload and reject foreign types and projects', async (t) => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const type = types.find((s) => s.isDefault)!;
  const bug = types.find((s) => s.name === 'Баг')!;
  const required = await definition(f, 'Номер договора', 'text', {typeIds: [type.id], required: true});
  const number = await definition(f, 'Оценка в часах', 'number', {
    typeIds: [type.id],
    defaultValue: 0,
    required: true,
  });
  const create = (body: unknown) => f.request(f.member, f.list, 'POST', body);
  const title = 'Согласовать приёмку';
  await rejected(await create({title}), 422, 'CUSTOMFIELD_REQUIRED');
  await rejected(await create({title, ...patch({[required]: '  '})}), 422, 'CUSTOMFIELD_REQUIRED');
  const issue = await response<Issue>(await create({title, ...patch({[required]: 'К-15/04'})}), 201);
  assert.deepEqual(issue.extensions?.customFields, {[required]: 'К-15/04', [number]: 0});
  await rejected(
    await f.request(f.member, '/issues/' + issue.key, 'PATCH', patch({[required]: null})),
    422,
    'CUSTOMFIELD_REQUIRED',
  );
  await rejected(
    await create({title, typeId: bug.id, ...patch({[required]: 'К-15/05'})}),
    400,
    'CUSTOMFIELD_CONTEXT',
  );
  const other = await f.project('AUX');
  await rejected(
    await f.request(f.admin, '/projects/' + other.id + '/issues', 'POST', {
      title,
      ...patch({[required]: 'Чужой'}),
    }),
    400,
    'CUSTOMFIELD_CONTEXT',
  );
  await rejected(
    await create({title, ...patch({[randomUUID()]: 'Неверное поле'})}),
    400,
    'CUSTOMFIELD_CONTEXT',
  );
  const plain = await response<Issue>(await create({title, typeId: bug.id}), 201);
  assert.equal(plain.extensions?.customFields, undefined);
});

test('a transition and its custom patch commit together and preserve a required screen value', async (t) => {
  const f = await issueFixture(t);
  const fieldId = await definition(f, 'Ссылка на акт приёмки', 'url');
  const {statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const done = statuses.find((s) => s.category === 'done')!;
  const {
    rows: [row],
  } = await f.db.pool.query<{live: import('@taskcup/shared').WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1',
    [f.main.id],
  );
  const edge = row!.live.workflows[0]!.transitions.find((e) => e.to === done.id)!;
  edge.requiredFields = [fieldId];
  edge.screenFields = [fieldId];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  const value = 'https://example.test/acts/001';
  const issue = await response<Issue>(
    await f.request(f.member, f.list, 'POST', {title: 'Закрыть поставку', ...patch({[fieldId]: value})}),
    201,
  );
  const route = '/issues/' + issue.key;
  await rejected(
    await f.request(f.member, route, 'PATCH', {statusId: done.id, ...patch({[fieldId]: null})}),
    422,
    'WORKFLOW_REQUIRED_FIELD',
  );
  const unchanged = await response<Issue>(await f.request(f.viewer, route), 200);
  assert.equal(unchanged.statusId, issue.statusId);
  assert.deepEqual(unchanged.extensions?.customFields, {[fieldId]: value});
  const changed = await response<Issue>(
    await f.request(f.member, route, 'PATCH', {statusId: done.id, ...patch({[fieldId]: value + '-signed'})}),
    200,
  );
  assert.equal(changed.statusId, done.id);
  assert.deepEqual(changed.extensions?.customFields, {[fieldId]: value + '-signed'});
});

test('published transition screens survive field removal and context edits', async (t) => {
  const f = await issueFixture(t);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const field = await response<CustomFieldDefinition>(
    await f.request(f.admin, path(f.main.id), 'POST', {name: 'Причина задержки', kind: 'textarea'}),
    201,
  );
  const fieldPath = path(f.main.id) + '/' + field.id;
  const {
    rows: [row],
  } = await f.db.pool.query<{live: import('@taskcup/shared').WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1',
    [f.main.id],
  );
  row!.live.workflows[0]!.transitions[0]!.screenFields = [field.id];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  await rejected(
    await f.request(f.admin, fieldPath, 'PATCH', {typeIds: [types[0]!.id]}),
    409,
    'CUSTOMFIELD_IN_USE',
  );
  await rejected(await f.request(f.admin, fieldPath, 'DELETE'), 409, 'CUSTOMFIELD_IN_USE');
  const updated = await response<CustomFieldDefinition>(
    await f.request(f.admin, fieldPath, 'PATCH', {typeIds: types.map(({id}) => id)}),
    200,
  );
  assert.deepEqual(
    updated.typeIds,
    types.map(({id}) => id),
  );
});

test('custom date-time rejects valid local years that normalize outside database input range', async (t) => {
  const f = await issueFixture(t);
  const fieldId = await definition(f, 'Время выезда', 'datetime');
  for (const value of ['9999-12-31T23:59:59-12:00', '0001-01-01T00:00:00+14:00'])
    await rejected(
      await f.request(f.member, f.list, 'POST', {title: 'Проверить время', ...patch({[fieldId]: value})}),
      400,
      'INVALID_INPUT',
    );
});

test('transition screen fills empty required fields with one history row per field and one event per event type', async (t) => {
  const f = await issueFixture(t);
  const act = await definition(f, 'Акт приёмки', 'text');
  const hours = await definition(f, 'Часы сверки', 'number');
  const {rows: [row]} = await f.db.pool.query<{live: import('@taskcup/shared').WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id],
  );
  const scheme = row!.live;
  const edge = scheme.workflows[0]!.transitions.find((e) => e.to === scheme.statuses[1]!.id)!;
  Object.assign(edge, {name: 'Принять партию', screenFields: [act, hours, 'description'], requiredFields: [act], assignment: 'current'});
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, scheme]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить партию накладных'}), 201);
  const url = '/issues/' + issue.key;
  const move = (values: Record<string, unknown>, who = f.member) => f.request(who, url, 'PATCH', {
    statusId: edge.to, description: 'Подпись сверена', descriptionVersion: 1, ...patch(values),
  });
  const missing = await response<{error: {code: string; details: {field: string}}}>(await move({}), 422);
  assert.equal(missing.error.code, 'WORKFLOW_REQUIRED_FIELD');
  assert.equal(missing.error.details.field, act);
  await rejected(await move({[act]: 'А-17'}, f.viewer), 403, 'FORBIDDEN');
  await rejected(await move({[act]: 'А-17', [hours]: 'полтора'}), 400, 'INVALID_INPUT');
  const unchanged = await response<Issue>(await f.request(f.viewer, url), 200);
  assert.equal(unchanged.descriptionVersion, 1);
  assert.equal(unchanged.assigneeId, null);
  assert.equal(unchanged.statusId, issue.statusId);
  const changed = await response<Issue>(await move({[act]: 'А-17', [hours]: 0}), 200);
  assert.equal(changed.statusId, edge.to);
  assert.equal(changed.description, 'Подпись сверена');
  assert.equal(changed.assigneeId, f.member.id);
  assert.deepEqual(changed.extensions?.customFields, {[act]: 'А-17', [hours]: 0});
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, url + '/history'), 200);
  assert.equal(history.items.length, 5);
  for (const [name, value] of [['Акт приёмки', 'А-17'], ['Часы сверки', '0']]) {
    const rows = history.items.filter(({display}) => display?.fieldName === name);
    assert.deepEqual(rows.map(({display}) => display?.afterText), [value]);
  }
  const {rows: events} = await f.db.pool.query("SELECT type,payload FROM outbox_events WHERE payload->>'issueId'=$1 AND type<>'issue.created' ORDER BY position", [issue.id]);
  assert.deepEqual(events.map((e) => e.type), ['customfields.values.changed', 'issue.updated']);
  assert.deepEqual(events[0]!.payload.fieldIds.sort(), [act, hours].sort());
  assert.deepEqual(events[1]!.payload.fields.sort(), ['statusId','description','assigneeId', 'customFields.' + act, 'customFields.' + hours].sort());
});

test('changing type validates the destination context and moves unsupported status with history', async (t) => {
  const f = await issueFixture(t);
  const {types, statuses} = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const bug = types.find((type) => type.name === 'Баг')!;
  const field = await definition(f, 'Шаги воспроизведения', 'textarea', {typeIds: [bug.id], required: true});
  const old = await definition(f, 'Договор работ', 'text', {typeIds: [types.find((type) => type.isDefault)!.id]});
  const done = statuses.find((s) => s.category === 'done')!;
  const {rows: [row]} = await f.db.pool.query<{live: import('@taskcup/shared').WorkflowScheme}>(
    'SELECT live FROM workflow_schemes WHERE project_id=$1', [f.main.id],
  );
  row!.live.workflows.push({id: randomUUID(), name: 'Разбор дефекта', typeIds: [bug.id], statusIds: [done.id], initialStatusId: done.id, transitions: []});
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, row!.live]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Исправить печать накладной'}), 201);
  const path = '/issues/' + issue.key;
  const change = (body: object) => f.request(f.member, path, 'PATCH', {typeId: bug.id, ...body});
  await rejected(await change({}), 422, 'CUSTOMFIELD_REQUIRED');
  await rejected(await change(patch({[old]: 'Старый договор', [field]: 'Печать'})), 400, 'CUSTOMFIELD_CONTEXT');
  const changed = await response<Issue>(await change(patch({[field]: 'Открыть форму и нажать «Печать»'})), 200);
  assert.equal(changed.type.id, bug.id);
  assert.equal(changed.statusId, done.id);
  assert.ok(changed.resolvedAt);
  assert.deepEqual(changed.extensions?.customFields, {[field]: 'Открыть форму и нажать «Печать»'});
  const back = await response<Issue>(await f.request(f.member, path, 'PATCH', {typeId: issue.typeId}), 200);
  assert.equal(back.statusId, done.id);
  assert.equal(back.resolvedAt, changed.resolvedAt);
  const history = await response<Page<IssueHistory>>(await f.request(f.viewer, path + '/history'), 200);
  assert.deepEqual(history.items.filter((h) => h.field === 'statusId').map((h) => [h.before, h.after]), [[issue.status.name, done.name]]);
});
