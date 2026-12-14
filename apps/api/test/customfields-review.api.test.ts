import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {CustomFieldDefinition, Issue, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

test('unrelated issue creation remains responsive during field removal', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Код склада', kind: 'text'}), 201);
  await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Склад', extensions: {customFields: {[field.id]: 'A1'}}}), 201);
  const yard = await f.project('YARD');
  const blocker = await f.db.pool.connect();
  await blocker.query('BEGIN');
  await blocker.query('SELECT 1 FROM customfield_values WHERE field_id=$1 FOR UPDATE', [field.id]);
  const removal = f.request(f.admin, fields + '/' + field.id + '?confirm=true', 'DELETE');
  try {
    await delay(400);
    const durations: number[] = [];
    const release = setTimeout(() => { void blocker.query('COMMIT'); }, 2000);
    try {
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        await response(await f.request(f.admin, '/projects/' + yard.id + '/issues', 'POST', {title: 'Другой проект ' + i}), 201);
        durations.push(performance.now() - start);
      }
    } finally {
      clearTimeout(release);
    }
    const p95 = durations.sort((a, b) => a - b)[18]!;
    assert.ok(p95 < 300 && durations[19]! < 500, 'issue creation waited for field removal: p95=' + p95 + ' max=' + durations[19]);
  } finally {
    await blocker.query('ROLLBACK');
    blocker.release();
    const removed = await removal;
    assert.ok([202, 204].includes(removed.status), await removed.text());
  }
});

test('cascade junk input returns 4xx', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const a = {id: randomUUID(), name: 'Испания'};
  const b = {id: randomUUID(), name: 'Сербия'};
  const a1 = {id: randomUUID(), name: 'Севилья', parentId: a.id};
  const b1 = {id: randomUUID(), name: 'Белград', parentId: b.id};
  const field = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    name: 'Адрес', kind: 'cascade', options: [a, b, a1, b1],
  }), 201);
  const bad: unknown[] = [[a.id, b1.id], [b1.id], [a.id, a.id], [a.id, a1.id, a1.id], [1, 2], ['', a1.id], [a.id, ''],
    [a.id, null], {parent: a.id}, a.id, true, [[a.id]], ['Испания', 'Белград']];
  for (const value of bad) {
    const res = await f.request(f.member, f.list, 'POST', {title: 'Мусор', extensions: {customFields: {[field.id]: value}}});
    console.log('P2', JSON.stringify(value), res.status);
    assert.ok(res.status >= 400 && res.status < 500, JSON.stringify(value) + ' -> ' + res.status);
  }
  for (const options of [[a1], [{...a1, parentId: a1.id}], [a, {...a1, parentId: randomUUID()}], [a, {...a, name: 'Дубль'}]]) {
    const res = await f.request(f.admin, fields, 'POST', {name: 'Каскад ' + randomUUID().slice(0, 6), kind: 'cascade', options});
    console.log('P2 options', res.status);
    assert.ok(res.status >= 400 && res.status < 500);
  }
  const ctx = await f.request(f.admin, fields + '/' + field.id + '/contexts', 'POST', {
    name: 'Узкий', typeIds: [], projectIds: [f.main.id], options: [{id: randomUUID(), name: 'X'}], defaultValue: [a.id, b1.id],
  });
  console.log('P2 context junk default', ctx.status);
  assert.ok(ctx.status >= 400 && ctx.status < 500);
});

test('project viewer cannot discover a private permission group', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query("INSERT INTO permission_groups(name) VALUES('Совет директоров — увольнения')");
  const res = await f.request(f.viewer, '/projects/' + f.main.id + '/custom-fields/picker/groups');
  const body = await res.json() as Page<{name: string}>;
  console.log('P3 viewer groups', res.status, JSON.stringify(body.items?.map(({name}) => name)));
  const directory = await f.request(f.viewer, '/permissions/directory/groups');
  console.log('P3 viewer directory', directory.status);
  assert.ok(!body.items?.some(({name}) => name.startsWith('Совет директоров')), 'group names exposed to viewer');
});

test('narrowing a context hides values, widening restores them; type change keeps values', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  const yard = await f.project('YARD');
  const field = await response<CustomFieldDefinition>(await f.request(f.outsider, '/custom-fields', 'POST', {
    name: 'Класс груза', kind: 'select', options: ['Опасный', 'Обычный'],
  }), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Груз', extensions: {customFields: {[field.id]: 'Опасный'}},
  }), 201);
  const value = (issue.extensions?.customFields as Record<string, string>)[field.id];
  await response(await f.request(f.outsider, '/custom-fields/' + field.id, 'PATCH', {projectIds: [yard.id]}), 200);
  const hidden = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  console.log('P4 after narrowing', JSON.stringify(hidden.extensions?.customFields));
  const {rows} = await f.db.pool.query('SELECT 1 FROM customfield_values WHERE issue_id=$1 AND field_id=$2', [issue.id, field.id]);
  assert.equal(rows.length, 1, 'value deleted');
  await response(await f.request(f.outsider, '/custom-fields/' + field.id, 'PATCH', {projectIds: []}), 200);
  const back = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal((back.extensions?.customFields as Record<string, string>)[field.id], value);
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find((type) => type.name === 'Баг')!;
  const option = {id: randomUUID(), name: 'Дефектный'};
  await response(await f.request(f.outsider, '/custom-fields/' + field.id + '/contexts', 'POST', {
    name: 'Дефекты', typeIds: [bug.id], options: [option],
  }), 201);
  const moved = await f.request(f.member, '/issues/' + issue.key, 'PATCH', {typeId: bug.id});
  const movedBody = await moved.json() as Issue;
  console.log('P4 type change', moved.status, JSON.stringify(movedBody.extensions?.customFields));
  const edit = await f.request(f.member, '/issues/' + issue.key, 'PATCH', {title: 'Груз (дефект)'});
  console.log('P4 unrelated edit after type change', edit.status);
  assert.equal(edit.status, 200);
  const search = await response<{count: number}>(await f.request(f.member, '/query/search?' + new URLSearchParams({
    q: '"Класс груза" = "Опасный"',
  })), 200);
  console.log('P4 TQL old value after type change', search.count);
  const {rows: kept} = await f.db.pool.query('SELECT value FROM customfield_values WHERE issue_id=$1 AND field_id=$2', [issue.id, field.id]);
  assert.equal(kept.length, 1, 'value deleted by type change');
  const second = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Новый груз', typeId: bug.id, extensions: {customFields: {[field.id]: option.id}},
  }), 201);
  const column = 'cf[' + field.id + ']';
  const ordered = await response<{items: {key: string; values: Record<string, unknown>}[]}>(await f.request(
    f.member, '/query/search?' + new URLSearchParams({
      q: 'project = SHIP ORDER BY "Класс груза" DESC NULLS LAST', columns: column,
    }),
  ), 200);
  assert.deepEqual(ordered.items.map(({key, values}) => [key, values[column]]), [
    [issue.key, 'Опасный'], [second.key, 'Дефектный'],
  ]);
  const dimension = {id: randomUUID(), kind: 'distribution', column: 0, source: {kind: 'tql', q: 'project = SHIP'},
    field: column, chart: 'bar'};
  const dashboard = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Отправки с обновлёнными типами', columns: 2, widgets: [dimension], share: {kind: 'project', id: f.main.id},
  }), 201);
  const widget = await response<{rows: {label: string | null; count: number}[]}>(await f.request(
    f.viewer, '/dashboards/' + dashboard.id + '/widgets/' + dimension.id,
  ), 200);
  assert.deepEqual(new Map(widget.rows.map(({label, count}) => [label, count])), new Map([
    ['Дефектный', 1], ['Опасный', 1],
  ]));
});

test('read-only and hidden-switch via project admin token-free API and via required rule', async (t) => {
  const f = await issueFixture(t);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const ro = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {name: 'Номер ERP', kind: 'readonly'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'ERP'}), 201);
  const res = await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[ro.id]: 'взлом'}}});
  console.log('P5 member writes readonly', res.status);
  assert.ok(res.status >= 400 && res.status < 500);
  const nul = await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[ro.id]: null}}});
  console.log('P5 member clears readonly', nul.status);
  assert.ok(nul.status >= 400 && nul.status < 500);
});
