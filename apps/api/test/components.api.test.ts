import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test, {type TestContext} from 'node:test';
import type {ComponentTransfer} from '@taskcup/shared';
import {waitForComponentTransfer} from './fixtures/component-transfer';
import {issueFixture, rejected, response} from './issues-fixture';

type Component = {id: string; name: string; description: string; leadId: string | null; archived: boolean; issueCount: number};
type Issue = {id: string; key: string; assigneeId: string | null; extensions?: {components?: {id: string; name: string; archived: boolean}[]}};

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/components';
  const add = async (name: string, fields: Record<string, unknown> = {}) =>
    response<Component>(await f.request(f.admin, path, 'POST', {name, ...fields}), 201);
  const create = async (componentIds: string[], fields: Record<string, unknown> = {}) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Обновить маршрут курьеров', extensions: {components: componentIds}, ...fields,
    }), 201);
  const search = async (q: string, actor = f.viewer) =>
    response<{items: Issue[]}>(await f.request(actor, '/query/search?' + new URLSearchParams({q})), 200);
  return {...f, path, add, create, search};
}

test('component catalogue validates names, leads, project boundaries and admin permissions', async t => {
  const f = await fixture(t);
  const component = await f.add('Доставка курьером', {description: 'Окна доставки на следующий день', leadId: f.member.id});
  assert.equal(component.leadId, f.member.id);
  assert.equal(component.description, 'Окна доставки на следующий день');
  await f.add('Возвраты');
  const page = await response<{items: Component[]; nextCursor: string}>(await f.request(f.viewer, f.path + '?limit=1'), 200);
  assert.deepEqual(page.items.map(item => item.name), ['Возвраты']);
  assert.ok(page.nextCursor);
  const next = await response<{items: Component[]}>(await f.request(f.viewer, f.path + '?limit=1&cursor=' + page.nextCursor), 200);
  assert.deepEqual(next.items.map(item => item.id), [component.id]);
  const found = await response<{items: Component[]}>(await f.request(f.viewer, f.path + '?' + new URLSearchParams({q: 'КУРЬЕРОМ'})), 200);
  assert.deepEqual(found.items.map(item => item.id), [component.id]);
  await rejected(await f.request(f.outsider, f.path), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, f.path, 'POST', {name: 'Инкассация'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, f.path, 'POST', {name: 'доставка курьером'}), 409, 'CONFLICT');
  for (const name of ['', '  ', 'а'.repeat(121), '\0'])
    await rejected(await f.request(f.admin, f.path, 'POST', {name}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.path + '/bad'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, f.path + '/' + randomUUID()), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, f.path, 'POST', {name: 'Инкассация', leadId: f.outsider.id}), 404, 'NOT_FOUND');
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='project.view'");
  await rejected(await f.request(f.viewer, '/projects/' + f.main.id), 404, 'NOT_FOUND');
  const context = await response<{id: string; actions: string[]}>(await f.request(f.viewer, f.path + '/context'), 200);
  assert.equal(context.id, f.main.id);
  assert.ok(context.actions.includes('components.view'));
  await rejected(await f.request(f.outsider, f.path + '/context'), 404, 'NOT_FOUND');
  await f.db.pool.query('UPDATE projects SET archived=true WHERE id=$1', [f.main.id]);
  await response(await f.request(f.viewer, f.path), 200);
  await rejected(await f.request(f.admin, f.path, 'POST', {name: 'Распределение'}), 409, 'PROJECT_ARCHIVED');
});

test('multiselect persists, records history and rejects malformed, foreign and unauthorized edits', async t => {
  const f = await fixture(t);
  const first = await f.add('Первичная доставка');
  const second = await f.add('Обмены и возвраты');
  const issue = await f.create([first.id, second.id, first.id]);
  assert.deepEqual(issue.extensions?.components?.map(item => item.name), [second.name, first.name]);
  const detail = '/issues/' + issue.key;
  await rejected(await f.request(f.viewer, detail, 'PATCH', {extensions: {components: []}}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, detail, 'PATCH', {extensions: {components: ['garbage']}}), 400, 'INVALID_INPUT');
  const other = await f.project('FOREIGN');
  const remote = await response<Component>(await f.request(f.admin, '/projects/' + other.id + '/components', 'POST', {name: 'Склад'}), 201);
  await rejected(await f.request(f.member, detail, 'PATCH', {extensions: {components: [remote.id]}}), 404, 'NOT_FOUND');
  const updated = await response<Issue>(await f.request(f.member, detail, 'PATCH', {extensions: {components: [first.id]}}), 200);
  assert.deepEqual(updated.extensions?.components?.map(item => item.id), [first.id]);
  const {rows} = await f.db.pool.query<{field: string}>('SELECT field FROM issue_history WHERE issue_id=$1', [issue.id]);
  assert.ok(rows.some(row => row.field === 'components'));
});

test('automatic assignee follows precedence and alphabet, respects explicit null and handles a disabled lead', async t => {
  const f = await fixture(t);
  const projectLead = await f.add('Авансы', {defaultAssignee: 'projectLead'});
  const later = await f.add('Маршруты', {leadId: f.admin.id, defaultAssignee: 'componentLead'});
  const early = await f.add('Бронирование', {leadId: f.member.id, defaultAssignee: 'componentLead'});
  assert.equal((await f.create([projectLead.id, later.id, early.id])).assigneeId, f.member.id);
  assert.equal((await f.create([early.id], {assigneeId: f.admin.id})).assigneeId, f.admin.id);
  assert.equal((await f.create([early.id], {assigneeId: null})).assigneeId, null);
  assert.equal((await f.create([projectLead.id])).assigneeId, f.admin.id);
  await f.db.pool.query("UPDATE users SET active=false WHERE id=$1", [f.member.id]);
  const after = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Новый маршрут', extensions: {components: [early.id, later.id]},
  }), 201);
  assert.equal(after.assigneeId, f.admin.id);
});

test('archive keeps existing links and background merge deduplicates links and records history', async t => {
  const f = await fixture(t);
  const source = await f.add('Старый маршрут');
  const target = await f.add('Междугородняя доставка');
  const issue = await f.create([source.id, target.id]);
  const sourceUrl = f.path + '/' + source.id;
  await response(await f.request(f.admin, sourceUrl, 'PATCH', {archived: true}), 200);
  const view = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.equal(view.extensions?.components?.find(item => item.id === source.id)?.archived, true);
  await rejected(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {components: [target.id]}}), 409, 'CONFLICT');
  await rejected(await f.request(f.member, f.list, 'POST', {
    title: 'Попытка новой связи', extensions: {components: [source.id]},
  }), 409, 'CONFLICT');
  await rejected(await f.request(f.admin, sourceUrl + '/merge', 'POST', {targetId: source.id}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, sourceUrl + '/merge', 'POST', {targetId: randomUUID()}), 404, 'NOT_FOUND');
  const merge = () => f.request(f.admin, sourceUrl + '/merge', 'POST', {targetId: target.id});
  const runs = await Promise.all([merge(), merge()]);
  const accepted = runs.find(run => run.status === 202);
  const duplicate = runs.find(run => run !== accepted);
  assert.ok(accepted);
  assert.ok(duplicate?.status === 409 || duplicate?.status === 404);
  const job = await response<ComponentTransfer>(accepted, 202);
  await waitForComponentTransfer(f, f.path, job.transferId);
  const merged = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.deepEqual(merged.extensions?.components?.map(item => item.id), [target.id]);
  const {rows} = await f.db.pool.query<{field: string}>('SELECT field FROM issue_history WHERE issue_id=$1', [issue.id]);
  assert.deepEqual(rows.filter(row => row.field === 'components'), [{field: 'components'}]);
});

test('overlapping component edits and merges commit a consistent link set and delete records removal', async t => {
  const f = await fixture(t);
  const target = await f.add('Центральный терминал');
  const other = await f.add('Документы курьеров');
  for (const title of ['Рейс в Потсдам', 'Рейс в Бремен', 'Рейс в Вену']) {
    const source = await f.add(title);
    const issue = await f.create([other.id], {title});
    const detail = '/issues/' + issue.key;
    const [edit, merge] = await Promise.all([
      f.request(f.member, detail, 'PATCH', {extensions: {components: [other.id, source.id]}}),
      f.request(f.admin, f.path + '/' + source.id + '/merge', 'POST', {targetId: target.id}),
    ]);
    const job = await response<ComponentTransfer>(merge, 202);
    await waitForComponentTransfer(f, f.path, job.transferId);
    const expected = [other.id];
    if (edit.status === 200) {
      await response(edit, 200);
      expected.push(target.id);
    } else if (edit.status === 409) await rejected(edit, 409, 'CONFLICT');
    else await rejected(edit, 404, 'NOT_FOUND');
    const latest = await response<Issue>(await f.request(f.member, detail), 200);
    assert.deepEqual(latest.extensions?.components?.map(item => item.id), expected);
  }

  const issue = await f.create([target.id]);
  const job = await response<ComponentTransfer>(await f.request(f.admin, f.path + '/' + target.id, 'DELETE'), 202);
  await waitForComponentTransfer(f, f.path, job.transferId);
  const latest = await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200);
  assert.deepEqual(latest.extensions?.components ?? [], []);
  const {rows} = await f.db.pool.query(
    "SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='components'", [issue.id],
  );
  assert.deepEqual(rows, [{old_value: [target.name], new_value: []}]);
});

test('TQL component filters, sorts and resolves componentsLeadByUser under issue visibility', async t => {
  const f = await fixture(t);
  const a = await f.add('Акты приёмки', {leadId: f.member.id});
  const b = await f.add('Внутренние маршруты', {leadId: f.admin.id});
  const first = await f.create([a.id]);
  const second = await f.create([b.id]);
  await f.create([]);
  assert.deepEqual((await f.search('component = "Акты приёмки"')).items.map(item => item.key), [first.key]);
  assert.deepEqual((await f.search('component IN componentsLeadByUser()', f.member)).items.map(item => item.key), [first.key]);
  assert.deepEqual((await f.search('component IN componentsLeadByUser("' + f.admin.id + '")')).items.map(item => item.key), [second.key]);
  assert.deepEqual((await f.search('component NOT IN componentsLeadByUser()', f.member)).items.map(item => item.key), [second.key]);
  assert.deepEqual((await f.search('component IS NOT EMPTY ORDER BY component ASC')).items.map(item => item.key), [first.key, second.key]);
  assert.deepEqual((await f.search('component IN componentsLeadByUser()', f.outsider)).items, []);
});

test('component scopes and audit intersect project and issue visibility', async t => {
  const f = await fixture(t);
  const makeToken = async (scope: string) => {
    const {secret} = await response<{secret: string}>(await f.request(f.admin, '/profile/tokens', 'POST', {
      name: 'Интеграция отгрузок', scopes: [scope],
    }), 201);
    return secret;
  };
  const read = await makeToken('read');
  const manage = await makeToken('project:admin');
  const bearer = (secret: string, method: string, path: string, body?: unknown) => fetch(f.base + path, {
    method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  await response(await bearer(read, 'GET', f.path), 200);
  await rejected(await bearer(read, 'POST', f.path, {name: 'Скрытые перевозки'}), 403, 'FORBIDDEN');
  const {id} = await response<Component>(await bearer(manage, 'POST', f.path, {name: 'Скрытые перевозки'}), 201);
  const issue = await f.create([id]);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Конфиденциально',ARRAY['role:admin']) RETURNING id",
    [f.main.id],
  );
  await f.db.pool.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [issue.id, level!.id]);
  const get = (person: typeof f.viewer) => f.request(person, f.path + '/' + id);
  assert.equal((await response<Component>(await get(f.viewer), 200)).issueCount, 0);
  assert.equal((await response<Component>(await get(f.admin), 200)).issueCount, 1);
  const detail = '/issues/' + issue.key;
  const denied = await response(await f.request(f.viewer, detail), 404);
  assert.deepEqual(await response(await f.request(f.viewer, '/issues/SHIP-9999'), 404), denied);
  const {rows} = await f.db.pool.query(
    "SELECT action,project_id,object_id,via FROM audit_entries WHERE action='components.manage' AND project_id=$1", [f.main.id],
  );
  assert.deepEqual(rows, [{action: 'components.manage', project_id: f.main.id, object_id: id, via: 'token'}]);
});

test('component settings supply project fallback and settings changes leave existing issues untouched', async t => {
  const f = await fixture(t);
  const settings = f.path + '/settings';
  const before = await f.create([]);
  assert.equal(before.assigneeId, null);
  await rejected(await f.request(f.viewer, settings, 'PATCH', {projectDefaultAssignee: 'projectLead'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, settings, 'PATCH', {projectDefaultAssignee: 'invalid'}), 400, 'INVALID_INPUT');
  const update = await response(await f.request(f.admin, settings, 'PATCH', {projectDefaultAssignee: 'projectLead'}), 200);
  assert.deepEqual(update, {projectDefaultAssignee: 'projectLead'});
  const fallback = await f.add('Сопровождение');
  const unassigned = await f.add('Общий резерв', {defaultAssignee: 'unassigned'});
  assert.equal((await f.create([fallback.id])).assigneeId, f.admin.id);
  assert.equal((await f.create([])).assigneeId, f.admin.id);
  assert.equal((await f.create([unassigned.id, fallback.id])).assigneeId, null);
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + before.key), 200)).assigneeId, null);
});
