import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {supportedLocales} from '@taskcup/shared';
import type {
  Board, BoardIssue, DashboardData, Issue, IssueConfigPriority, IssueConfigResolution,
  IssueConfigType, IssueOptions, Page, WorkflowState,
} from '@taskcup/shared';
import {AccessService} from '../src/core';
import {IssueTransitions} from '../src/modules/issues';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
async function language(f: Fixture, user: IssueTestUser, locale: string) {
  await response(await f.request(user, '/profile', 'PATCH', {
    name: 'Леа Шмидт', language: locale, theme: 'dark',
  }), 200);
}
async function workflow(f: Fixture, edit: (scheme: WorkflowState['live']) => void) {
  const path = '/projects/' + f.main.id + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, path), 200);
  edit(live);
  const draft = await response<WorkflowState>(await f.request(f.admin, path + '/draft', 'PUT', {
    version, scheme: live,
  }), 200);
  await response(await f.request(f.admin, path + '/publish', 'POST', {version: draft.version}), 200);
  return draft.draft!;
}
function search(f: Fixture, user: IssueTestUser, q: string) {
  return f.request(user, '/query/search?' + new URLSearchParams({q}));
}

test('renaming stock types, priorities, resolutions and statuses replaces their inherited names in every locale', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Входной контроль груза по накладной',
  }), 201);
  const done = options.statuses.find(status => status.category === 'done')!;
  await workflow(f, live => {
    live.workflows[0]!.transitions.find(edge => edge.to === done.id)!.resolution = 'default';
  });
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {statusId: done.id}), 200);
  await language(f, f.admin, 'en');
  await language(f, f.viewer, 'de');
  for (const [kind, name, id] of [
    ['types', 'Service request', issue.type.catalogueId],
    ['priorities', 'Cargo inspection', issue.priorityId],
    ['resolutions', 'Accepted at dock', options.resolutions!.find(resolution => resolution.isDefault)!.id],
  ] as const) {
    const path = '/admin/issue-config/' + kind;
    const {items} = await response<Page<IssueConfigType | IssueConfigPriority | IssueConfigResolution>>(
      await f.request(f.admin, path), 200);
    const entry = items.find(row => row.id === id)!;
    const {id: _id, ...body} = entry;
    if ('legacyKey' in body) delete (body as Partial<IssueConfigResolution>).legacyKey;
    await response(await f.request(f.admin, path + '/' + id, 'PATCH', {...body, name}), 200);
  }
  const draft = await workflow(f, live => {live.statuses.find(status => status.id === done.id)!.name = 'Cleared for dispatch';});
  const drafted = draft.statuses.find(status => status.id === done.id);
  assert.equal(drafted?.displayName ?? drafted?.name, 'Cleared for dispatch');
  for (const reader of [f.admin, f.member, f.viewer]) {
    const current = await response<Issue>(await f.request(reader, '/issues/' + issue.key), 200);
    assert.deepEqual([current.type.name, current.priority.name, current.resolution?.name, current.status.name],
      ['Service request', 'Cargo inspection', 'Accepted at dock', 'Cleared for dispatch']);
    const result = await response<Page<Issue>>(await search(f, reader,
      'type = "Service request" AND priority = "Cargo inspection" AND resolution = "Accepted at dock" AND status = "Cleared for dispatch"'), 200);
    assert.deepEqual(result.items.map(item => item.id), [issue.id]);
  }
});

test('localized TQL names remain usable in searches, a shared dashboard, saved and board filters across profile languages', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить накладную перед разгрузкой',
  }), 201);
  await language(f, f.admin, 'en');
  await language(f, f.viewer, 'de');
  const q = 'status = "To Do" AND priority = "Mittel" AND type = "Aufgabe"';
  const {id: filter} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Отгрузки на проверку', q, share: {kind: 'project', id: f.main.id},
  }), 201);
  const created = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
    name: 'Приёмка', kind: 'kanban',
  }), 201);
  const board = await response<Board>(await f.request(f.admin, '/boards/' + created.id, 'PATCH', {
    name: created.name, version: created.version, columns: created.columns, swimlanes: created.swimlanes,
    quickFilters: [{name: 'Открытые отгрузки', q}],
  }), 200);
  const {id: dash} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Приёмка за смену', share: {kind: 'project', id: f.main.id}, widgets: [
      {kind: 'distribution', id: randomUUID(), column: 0, source: {kind: 'tql', q}, field: 'status', chart: 'bar'},
    ],
  }), 201);
  for (const reader of [f.admin, f.member, f.viewer]) {
    for (const query of [q, 'filter = "' + filter + '"',
      'status WAS "Zu erledigen" AND type = "Task" AND priority = "Medium"']) {
      const result = await response<Page<Issue>>(await search(f, reader, query), 200);
      assert.deepEqual(result.items.map(item => item.id), [issue.id]);
    }
    const cards = await response<Page<BoardIssue>>(await f.request(reader,
      '/boards/' + board.id + '/cards?quickFilterId=' + board.quickFilters[0]!.id), 200);
    assert.deepEqual(cards.items.map(item => item.id), [issue.id]);
    const {widgets} = await response<DashboardData>(await f.request(reader, '/dashboards/' + dash + '/data'), 200);
    assert.deepEqual(widgets[0]?.rows.map(row => 'count' in row ? row.count : null), [1]);
  }
  await language(f, f.admin, 'fr');
  const result = await response<Page<Issue>>(await search(f, f.admin, 'filter = "' + filter + '"'), 200);
  assert.deepEqual(result.items.map(item => item.id), [issue.id]);
  await rejected(await search(f, f.viewer, 'status = "несуществующий статус"'), 400, 'TQL_INVALID');
});

test('ordered localized priority predicates use the same positions and IDs in searches and shared filter widgets', async t => {
  const f = await issueFixture(t);
  const {priorities, statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const medium = priorities.find(item => item.name === 'Средний')!;
  const before = priorities.find(item => item.position < medium.position)!;
  const after = priorities.find(item => item.position > medium.position)!;
  const [higher, boundary, lower] = await Promise.all([before, medium, after].map(priority =>
    f.request(f.member, f.list, 'POST', {title: 'Приёмка — ' + priority.name, priorityId: priority.id})
      .then(result => response<Issue>(result, 201))));
  const ordered = ' ORDER BY priority ASC';
  const q = 'priority <= "Medium"' + ordered;
  await language(f, f.admin, 'en');
  const {id: filter} = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Порог срочности', q, share: {kind: 'project', id: f.main.id},
  }), 201);
  const {id: dash} = await response<{id: string}>(await f.request(f.admin, '/dashboards', 'POST', {
    name: 'Смена терминала', share: {kind: 'project', id: f.main.id}, widgets: [
      {kind: 'distribution', id: randomUUID(), column: 0, source: {kind: 'filter', id: filter}, field: 'status', chart: 'bar'},
    ],
  }), 201);
  for (const locale of supportedLocales) {
    await language(f, f.member, locale);
    for (const [query, expected] of [
      [q, [higher!.id, boundary!.id]],
      ['priority < "' + medium.id + '"' + ordered, [higher!.id]],
      ['priority >= "Mittel"' + ordered, [boundary!.id, lower!.id]],
      ['priority > "中"' + ordered, [lower!.id]],
      ['filter = "' + filter + '"' + ordered, [higher!.id, boundary!.id]],
    ] as const) {
      const {items} = await response<Page<Issue>>(await search(f, f.member, query), 200);
      assert.deepEqual(items.map(item => item.id), expected, locale + ' ' + query);
    }
    const {widgets} = await response<DashboardData>(await f.request(f.member, '/dashboards/' + dash + '/data'), 200);
    assert.deepEqual(widgets[0]?.rows.map(row => 'count' in row ? row.count : null), [2], locale);
  }
  await language(f, f.admin, 'ja');
  const {items} = await response<Page<Issue>>(await search(f, f.admin, 'filter = "' + filter + '"' + ordered), 200);
  assert.deepEqual(items.map(item => item.id), [higher!.id, boundary!.id]);
  await rejected(await search(f, f.member, 'priority <= "Несуществующий приоритет"'), 400, 'TQL_INVALID');

  const active = statuses.find(status => status.category === 'in_progress')!;
  await response(await f.request(f.member, '/issues/' + lower!.key, 'PATCH', {statusId: active.id}), 200);
  for (const locale of ['en', 'ru', 'de', 'ja']) {
    await language(f, f.member, locale);
    const query = 'project = SHIP AND status >= "In Bearbeitung" AND type <= "' + lower!.type.catalogueId + '"';
    const result = await response<Page<Issue>>(await search(f, f.member, query), 200);
    assert.deepEqual(result.items.map(item => item.id), [lower!.id], locale + ' ' + query);
  }
});

test('repeated catalogue renames retain translated descriptions and explicit names while inheriting the latest name', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/issue-config/types';
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Входной контроль груза'}), 201);
  const {items} = await response<Page<IssueConfigType>>(await f.request(f.admin, path), 200);
  const {id, translations, ...original} = items.find(row => row.id === issue.type.catalogueId)!;
  const describe = await response<IssueConfigType>(await f.request(f.admin, path + '/' + id, 'PATCH', {
    ...original, translations: {...translations,
      de: {name: 'Aufgabe', description: 'Prüfung anhand des Frachtbriefs'},
      ja: {name: '入荷確認'},
    },
  }), 200);
  await language(f, f.viewer, 'de');
  const issuePath = '/issues/' + issue.key;
  const saved = await response<IssueConfigType>(await f.request(f.admin, path + '/' + id, 'PATCH', {
    ...original, name: 'Наряд на перевозку', version: describe.version,
  }), 200);
  assert.equal((await response<Issue>(await f.request(f.viewer, issuePath), 200)).type.name, 'Наряд на перевозку');
  const {id: _id, ...savedInput} = saved;
  const renamed = await response<IssueConfigType>(await f.request(f.admin, path + '/' + id, 'PATCH', {
    ...savedInput, name: 'Проверка рейса',
  }), 200);
  assert.equal((await response<Issue>(await f.request(f.viewer, issuePath), 200)).type.name, 'Проверка рейса');
  assert.equal(renamed.translations?.de?.description, 'Prüfung anhand des Frachtbriefs');
  await language(f, f.viewer, 'ja');
  assert.equal((await response<Issue>(await f.request(f.viewer, issuePath), 200)).type.name, '入荷確認');
});

test('named transitions accept stock status aliases in any language and honor permissions and renames', async t => {
  const f = await issueFixture(t);
  const transitions = f.app.get(IssueTransitions);
  const access = f.app.get(AccessService);
  for (const [locale, name] of [
    ['de', 'In Bearbeitung'], ['ru', 'In Progress'], ['en', 'in-progress'], ['de', 'В работе'],
  ] as const) {
    await language(f, f.member, locale);
    const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Проверить пломбы до выгрузки',
    }), 201);
    assert.equal(await transitions.transitionNamed(issue, name, (await access.authenticate(f.viewer.cookie))!), 'unavailable');
    const actor = (await access.authenticate(f.member.cookie))!;
    assert.equal(await transitions.transitionNamed(issue, name, actor), 'applied', locale + ' ' + name);
    const current = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
    assert.equal(current.status.category, 'in_progress');
  }
  await workflow(f, live => {
    live.statuses.find(status => status.category === 'in_progress')!.name = 'Cargo being scanned';
  });
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Пересчитать палеты'}), 201);
  const actor = (await access.authenticate(f.member.cookie))!;
  for (const pastName of ['In Bearbeitung', 'В работе'])
    assert.equal(await transitions.transitionNamed(issue, pastName, actor), 'unavailable');
  assert.equal(await transitions.transitionNamed(issue, 'Cargo being scanned', actor), 'applied');
});

test('the REST transition endpoint accepts status names across locales and applies normal issue protections', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Зарегистрировать накладную'}), 201);
  const path = '/issues/' + issue.key + '/transitions';
  const post = (who: IssueTestUser, name: unknown) => f.request(who, path, 'POST', {name});
  await rejected(await post(f.member, {unexpected: true}), 400, 'INVALID_INPUT');
  await rejected(await post(f.viewer, 'In Bearbeitung'), 403, 'FORBIDDEN');
  const hidden = await response(await post(f.outsider, 'In Bearbeitung'), 404);
  const absent = await response(await f.request(f.outsider, '/issues/SHIP-99999/transitions', 'POST', {name: 'In Bearbeitung'}), 404);
  assert.deepEqual(hidden, absent);
  await rejected(await post(f.member, 'Несуществующий статус'), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
  await response(await post(f.member, 'In Bearbeitung'), 204);
  const current = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(current.status.category, 'in_progress');
});

test('a session supplies the locale for bad JSON and unknown routes', async t => {
  const f = await issueFixture(t);
  await language(f, f.member, 'de');
  const unknown = await response<{error: {message: string}}>(await f.request(f.member, '/no-such-route'), 404);
  assert.doesNotMatch(unknown.error.message, /Not Found/i);
  const bad = await fetch(f.base + '/profile', {method: 'PATCH', headers: {
    cookie: f.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1', 'content-type': 'application/json',
  }, body: '{"name":'});
  const invalid = await response<{error: {message: string}}>(bad, 400);
  assert.doesNotMatch(invalid.error.message, /Bad Request/i);
});

test('custom field validation uses the localized API error catalog', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await language(f, f.admin, 'de');
  const error = await response<{error: {code: string; message: string}}>(await f.request(f.admin,
    '/custom-fields?typeId=' + randomUUID()), 400);
  assert.equal(error.error.code, 'INVALID_INPUT');
  assert.match(error.error.message, /Projekt/);
  const field = await response<{id: string}>(await f.request(f.admin, '/custom-fields', 'POST', {
    name: 'Вес тары', kind: 'number',
  }), 201);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Взвесить контейнер'}), 201);
  const invalid = await response<{error: {message: string}}>(await f.request(f.admin,
    '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[field.id]: 'десять'}}}), 400);
  assert.match(invalid.error.message, /benutzerdefiniertes Feld.*number/);
  assert.doesNotMatch(invalid.error.message, /\{value\}/u);

});

test('release issue lists and notes use localized status and type names', async t => {
  const f = await issueFixture(t);
  await language(f, f.viewer, 'de');
  const path = '/projects/' + f.main.id + '/versions';
  const version = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Отгрузка 24.12'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить новую маркировку', extensions: {fixVersions: [version.id]},
  }), 201);
  const base = path + '/' + version.id;
  const {items} = await response<Page<{key: string; status: {name: string}; type: {name: string}}>>(
    await f.request(f.viewer, base + '/issues'), 200);
  assert.deepEqual(items.map(item => [item.key, item.status.name, item.type.name]),
    [[issue.key, 'Zu erledigen', 'Aufgabe']]);
  const {content} = await response<{content: string}>(await f.request(f.viewer, base + '/notes'), 200);
  assert.match(content, /Aufgabe/);
});

test('administration and the default board show the viewer’s catalogue labels', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  await language(f, f.admin, 'de');
  const root = '/projects/' + f.main.id;
  const {live} = await response<WorkflowState>(await f.request(f.admin, root + '/workflow'), 200);
  assert.equal(live.statuses[0]?.displayName, 'Zu erledigen');
  assert.equal(live.workflows[0]?.displayName, 'Standardworkflow');
  for (const path of [root + '/workflow/issue-options', root + '/issue-config',
    '/admin/workflow-schemes/types', root + '/mail/handlers/options']) {
    const {types} = await response<{types: {name: string}[]}>(await f.request(f.admin, path), 200);
    assert.ok(types.some(type => type.name === 'Aufgabe'), path);
  }
  const screenTypes = await response<{name: string}[]>(await f.request(f.admin, root + '/screens/types'), 200);
  assert.ok(screenTypes.some(type => type.name === 'Aufgabe'));
  const {items: [defaultBoard]} = await response<Page<Board>>(await f.request(f.admin, root + '/boards'), 200);
  assert.equal(defaultBoard?.name, 'Standardboard');
  const path = '/boards/' + defaultBoard!.id;
  const board = await response<Board>(await f.request(f.admin, path), 200);
  const rename = async (board: Board, name: string) => response<Board>(await f.request(f.admin, path, 'PATCH', {
    name, version: board.version, columns: board.columns, swimlanes: board.swimlanes,
  }), 200);
  const saved = await rename(board, board.name);
  const russian = await response<Board>(await f.request(f.member, path), 200);
  assert.equal(russian.name, 'Основная доска');
  await rename(saved, 'Abfertigung am Nordtor');
  const renamed = await response<Board>(await f.request(f.member, path), 200);
  assert.equal(renamed.name, 'Abfertigung am Nordtor');
});

test('TQL equality and history resolve an ambiguous type to the same visible catalogue ID', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/admin/issue-config/types';
  const alias = await response<IssueConfigType>(await f.request(f.admin, path, 'POST', {
    name: 'Проверка таможенной декларации', level: 'standard', translations: {de: {name: 'Aufgabe'}, ja: {name: 'タスク'}},
  }), 201);
  const a = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Ночная поставка'}), 201);
  const b = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверка документов дневной смены', typeId: alias.id,
  }), 201);
  const searchIds = async (q: string) => (await response<Page<Issue>>(await search(f, f.member, q), 200)).items.map(item => item.id);
  const chosen = a.type.catalogueId! < alias.id ? a : b;
  for (const locale of ['ru', 'en', 'de', 'ja']) {
    await language(f, f.member, locale);
    for (const operator of ['=', 'WAS', 'WAS IN']) {
      const operand = (value: string) => operator === 'WAS IN' ? '("' + value + '")' : '"' + value + '"';
      assert.deepEqual(await searchIds('type ' + operator + ' ' + operand('タスク')), [chosen.id], locale + ' ' + operator);
      for (const issue of [a, b]) {
        assert.deepEqual(await searchIds('type ' + operator + ' ' + operand(issue.type.catalogueId!)), [issue.id]);
      }
    }
  }
  await language(f, f.member, 'de');
  const suggestions = await response<{results: {value: string; displayName: string}[]}>(
    await f.request(f.member, '/query/jql/autocompletedata/suggestions?' + new URLSearchParams({fieldName: 'type', fieldValue: 'Aufgabe'})), 200);
  assert.deepEqual(suggestions.results.filter(choice => choice.displayName === 'Aufgabe').map(choice => choice.value).sort(),
    [a.type.catalogueId, alias.id].sort());
  const {types} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = types.find(type => type.name === 'Баг')!;
  await response(await f.request(f.admin, '/issues/' + chosen.key, 'PATCH', {typeId: bug.id}), 200);
  assert.deepEqual(await searchIds('type = "タスク"'), []);
  assert.deepEqual(await searchIds('type WAS "タスク"'), [chosen.id]);
  assert.deepEqual(await searchIds('project = SHIP AND type CHANGED FROM "タスク"'), [chosen.id]);
});

test('board move preserves localized custom-field templates and destination details', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Разрешить приём контейнера'}), 201);
  const field = await response<{id: string}>(await f.request(f.admin, '/custom-fields', 'POST', {
    name: 'Номер накладной $& {value}', kind: 'text', required: true,
  }), 201);
  const {items: [board]} = await response<Page<Board>>(await f.request(f.admin, '/projects/' + f.main.id + '/boards'), 200);
  const path = '/boards/' + board!.id;
  const detail = await response<Board>(await f.request(f.member, path), 200);
  const target = detail.statuses.find(status => status.category === 'in_progress')!;
  const column = detail.columns.find(column => column.statusIds.includes(target.id))!;
  const move = async (value: string | null) => f.request(f.member, path + '/move', 'POST', {
    version: detail.version, issueIds: [issue.id], columnId: column.id, statusId: target.id,
    fields: {extensions: {customFields: {[field.id]: value}}},
  });
  const result = await response<{error: {code: string; message: string; details: unknown}}>(await move(null), 422);
  assert.equal(result.error.code, 'CUSTOMFIELD_REQUIRED');
  assert.match(result.error.message, /^Заполните обязательное поле «Номер накладной \$& \{value\}»\.$/u);
  assert.deepEqual(result.error.details, {field: field.id, statusId: target.id});
  const unchanged = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(unchanged.statusId, issue.statusId);
  const moved = await response<{kind: string}>(await move('RO-5759'), 200);
  assert.equal(moved.kind, 'moved');
});
