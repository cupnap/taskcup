import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test, type TestContext} from 'node:test';
import type {Board, BoardIssue, CustomFieldDefinition, Issue, Page, QueryIssue, VersionTransfer} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';
import {waitForVersionTransfer} from './fixtures/version-transfer';

type Version = {id: string; name: string};
const literal = (value: string) => JSON.stringify(value);
const fieldRef = ({id}: {id: string}) => 'cf[' + id + ']';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const version = async (name: string, actor = f.admin, projectId = f.main.id) => response<Version>(
    await f.request(actor, '/projects/' + projectId + '/versions', 'POST', {name}), 201,
  );
  const operation = async (id: string, action: string, body = {}) =>
    response(await f.request(f.admin, path + '/' + id + '/' + action, 'POST', body), 200);
  const retire = async (id: string, target?: string) => {
    const res = target ? await f.request(f.admin, path + '/' + id + '/merge', 'POST', {targetId: target})
      : await f.request(f.admin, path + '/' + id, 'DELETE');
    return response<VersionTransfer>(res, 202);
  };
  const create = async (title: string, extensions: Record<string, unknown> = {}) =>
    response<Issue>(await f.request(f.member, f.list, 'POST', {title, extensions}), 201);
  const search = (q: string, actor = f.viewer) =>
    f.request(actor, '/query/search?' + new URLSearchParams({q}));
  const keys = async (q: string, actor = f.viewer) => {
    const result = await response<{items: {key: string}[]; count: number}>(await search(q, actor), 200);
    assert.equal(result.count, result.items.length, q);
    return result.items.map(({key}) => key);
  };
  const suggest = async (field: string, prefix: string, actor: IssueTestUser = f.viewer) => response<{
    options: {value: string; label: string}[];
  }>(await f.request(actor, '/query/suggestions?' + new URLSearchParams({field, prefix})), 200);
  return {...f, path, version, operation, retire, create, search, keys, suggest};
}

test('version TQL compares manual order and resolves project-scoped release functions', async (t) => {
  const f = await fixture(t);
  const early = await f.version('Январская поставка');
  const later = await f.version('Аварийное обновление');
  const caveat = await f.version('Ограниченная серия');
  const hiddenProject = await f.project('HIDE', f.outsider);
  const hiddenVersion = await f.version('Секретный терминал', f.outsider, hiddenProject.id);
  const first = await f.create('Проверить журнал терминала', {fixVersions: [early.id], affectedVersions: [later.id]});
  const second = await f.create('Обновить сертификат терминала', {fixVersions: [later.id], affectedVersions: [early.id]});
  const third = await f.create('Исправить выгрузку ведомостей', {fixVersions: [caveat.id], affectedVersions: [early.id, later.id]});
  const empty = await f.create('Уточнить требования поставщика');
  const hidden = await f.create('Секретный пересчёт', {fixVersions: [later.id]});
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Служебные накладные', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);

  await f.operation(caveat.id, 'release');
  await f.operation(caveat.id, 'archive');
  assert.deepEqual(await f.keys('fixVersion IS EMPTY'), [empty.key]);
  assert.deepEqual(await f.keys('fixVersion < ' + literal(later.id)), [first.key]);
  assert.deepEqual(await f.keys('ORDER BY fixVersion'), [first.key, second.key, third.key, empty.key]);
  let cursor: string | undefined;
  for (const [issue, fixed, affected] of [
    [first, early.name, later.name], [second, later.name, early.name],
    [third, caveat.name, early.name + ', ' + later.name], [empty, null, null],
  ] as const) {
    const query = new URLSearchParams({
      q: 'ORDER BY fixVersion', limit: '1', columns: 'fixVersion,affectedVersion',
      ...(cursor && {cursor}),
    });
    const page = await response<Page<QueryIssue>>(await f.request(f.viewer, '/query/search?' + query), 200);
    assert.equal(page.items[0]?.key, issue.key);
    assert.deepEqual(page.items[0]?.values, {fixVersion: fixed, affectedVersion: affected});
    cursor = page.nextCursor ?? undefined;
  }
  assert.equal(cursor, undefined);
  assert.deepEqual(await f.keys('affectedVersion = ' + literal(later.name.toUpperCase()) + ' ORDER BY rank'), [first.key, third.key]);
  assert.deepEqual(await f.keys('affectsVersion NOT IN (' + literal(later.id) + ')'), [second.key]);
  assert.deepEqual(await f.keys('NOT affectedVersion = ' + literal(later.id)), [second.key]);
  assert.deepEqual(await f.keys('fixVersion IN unreleasedVersions() ORDER BY rank'), [first.key, second.key]);
  assert.deepEqual(await f.keys('fixVersion IN releasedVersions(SHIP)'), []);
  assert.deepEqual(await f.keys('fixVersion = earliestUnreleasedVersion(SHIP)'), [first.key]);
  await response(await f.request(f.admin, f.path + '/' + later.id + '/position', 'PUT', {beforeId: null}), 200);
  assert.deepEqual(await f.keys('fixVersion = earliestUnreleasedVersion(SHIP)'), [second.key]);
  assert.deepEqual(await f.keys('fixVersion > ' + literal(later.id) + ' ORDER BY fixVersion'), [first.key, third.key]);
  await f.operation(early.id, 'release', {releaseDate: '2026-11-10'});
  await f.operation(later.id, 'release', {releaseDate: '2026-11-28'});
  assert.deepEqual(await f.keys('fixVersion = latestReleasedVersion(SHIP)'), [first.key]);
  assert.deepEqual(await f.keys('fixVersion IN releasedVersions(' + literal(f.main.id) + ') ORDER BY rank'), [first.key, second.key]);
  assert.deepEqual((await f.suggest('fixVersion', 'авар')).options, [{value: later.id, label: later.name}]);
  assert.deepEqual((await f.suggest('affectedVersion', 'секрет')).options, []);
  for (const q of [
    'fixVersion = releasedVersions()', 'fixVersion IN earliestUnreleasedVersion(SHIP)',
    'fixVersion = latestReleasedVersion()', 'fixVersion IN unreleasedVersions(HIDE)', 'fixVersion ~ "Аварийное"',
    'fixVersion = ' + literal(hiddenVersion.id), 'affectedVersion >= ' + literal(randomUUID()),
  ]) await rejected(await f.search(q), 400, 'TQL_INVALID');
  await rejected(await f.search('fixVersion = ' + literal(later.id), f.outsider), 400, 'TQL_INVALID');
  await response(await f.request(f.member, '/issues/' + first.key, 'PATCH', {
    extensions: {fixVersions: [later.id]},
  }), 200);
  await response(await f.request(f.admin, f.path + '/' + early.id, 'PATCH', {name: 'Закрытая январская поставка'}), 200);
  assert.deepEqual(await f.keys('fixVersion WAS ' + literal(early.name)), [first.key]);
  assert.deepEqual(await f.keys('fixVersion CHANGED FROM ' + literal(early.name) + ' TO ' + literal(later.name)), [first.key]);
});

test('version IDs stay distinct from identical names in TQL, history, custom fields and board filters', async (t) => {
  const f = await fixture(t);
  const selected = await f.version('Поставка складских терминалов');
  const collision = await f.version(selected.id);
  const comparison = await f.version('Следующая поставка');
  const project = '/projects/' + f.main.id;
  const picker = await response<CustomFieldDefinition>(await f.request(f.admin, project + '/custom-fields', 'POST', {
    kind: 'version', name: 'Версия прошивки',
  }), 201);
  const issue = async (title: string, versionId: string) => {
    const created = await f.create(title);
    await response(await f.request(f.member, '/issues/' + created.key, 'PATCH', {
      extensions: {fixVersions: [versionId], affectedVersions: [versionId], customFields: {[picker.id]: versionId}},
    }), 200);
    await response(await f.request(f.member, '/issues/' + created.key + '/flag', 'PUT', {}), 200);
    return created;
  };
  const actual = await issue('Настроить печать накладных для отправки', selected.id);
  const named = await issue('Сверить схему адресации резервной партии', collision.id);
  const next = await issue('Обновить складской журнал', comparison.id);
  const byId = literal(selected.id.toUpperCase());
  const byName = 'versionName(' + literal(collision.name) + ')';

  for (const field of ['fixVersion', 'affectsVersion', fieldRef(picker)]) {
    assert.deepEqual(await f.keys(field + ' = ' + byId), [actual.key], field);
    assert.deepEqual(await f.keys(field + ' = ' + byName), [named.key], field);
    assert.deepEqual(await f.keys(field + ' = ' + literal(selected.name.toUpperCase())), [actual.key], field);
  }
  assert.deepEqual(await f.keys('fixVersion > ' + byId + ' ORDER BY fixVersion'), [named.key, next.key]);
  assert.deepEqual(await f.keys('fixVersion > ' + byName), [next.key]);
  assert.deepEqual(await f.keys('fixVersion WAS ' + byId), [actual.key]);
  assert.deepEqual(await f.keys('fixVersion CHANGED TO ' + byName), [named.key]);
  assert.deepEqual(await f.keys(fieldRef(picker) + ' WAS ' + byName), [named.key]);
  await rejected(await f.search('fixVersion = versionName()'), 400, 'TQL_INVALID');
  await rejected(await f.search('fixVersion = ' + literal(randomUUID())), 400, 'TQL_INVALID');

  const board = await response<Board>(await f.request(f.admin, project + '/boards', 'POST', {
    name: 'Поставки терминалов', kind: 'kanban',
  }), 201);
  const path = '/boards/' + board.id;
  const configured = await response<Board>(await f.request(f.admin, path, 'PATCH', {
    name: board.name, version: board.version, columns: board.columns, swimlanes: board.swimlanes,
    quickFilters: [{name: 'Заблокировано в поставке', q: 'fixVersion = ' + byId + ' AND flagged = Impediment'}],
  }), 200);
  const cards = async (query: Record<string, string>) => (await response<Page<BoardIssue>>(
    await f.request(f.viewer, path + '/cards?' + new URLSearchParams(query)), 200,
  )).items.map(({key, flagged}) => ({key, flagged}));
  const expected = [{key: actual.key, flagged: true}];
  assert.deepEqual(await cards({versionId: selected.id}), expected);
  assert.deepEqual(await cards({quickFilterId: configured.quickFilters[0]!.id}), expected);
});

test('single and multiple version picker fields validate context and follow merged versions', async (t) => {
  const f = await fixture(t);
  const source = await f.version('Версия мобильного терминала');
  const target = await f.version('Прошивка сканера');
  const third = await f.version('Новая контрольная метка');
  const closed = await f.project('HIDE', f.outsider);
  const foreign = await f.version('Чужая версия', f.outsider, closed.id);
  const fields = '/projects/' + f.main.id + '/custom-fields';
  const single = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    kind: 'version', name: 'Целевая версия', defaultValue: source.id,
  }), 201);
  const multi = await response<CustomFieldDefinition>(await f.request(f.admin, fields, 'POST', {
    kind: 'versions', name: 'Применимые версии',
  }), 201);
  await rejected(await f.request(f.viewer, fields, 'POST', {kind: 'version', name: 'Закрытое поле'}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, fields, 'POST', {kind: 'version', name: 'Чужое поле', defaultValue: foreign.id}), 404, 'NOT_FOUND');
  const issue = await f.create('Уточнить совместимость с прошивкой', {
    customFields: {[multi.id]: [source.id, target.id]},
  });
  const second = await f.create('Согласовать замену контроллера', {
    customFields: {[single.id]: third.id, [multi.id]: [third.id]},
  });
  assert.deepEqual(issue.extensions?.customFields, {[single.id]: source.id, [multi.id]: [source.id, target.id]});
  const path = '/issues/' + issue.key;
  const edit = (values: Record<string, unknown>, actor = f.member) =>
    f.request(actor, path, 'PATCH', {extensions: {customFields: values}});
  await rejected(await edit({[single.id]: [source.id]}), 400, 'INVALID_INPUT');
  await rejected(await edit({[multi.id]: [source.id, source.id.toUpperCase()]}), 400, 'INVALID_INPUT');
  await rejected(await edit({[single.id]: foreign.id}), 404, 'NOT_FOUND');
  await rejected(await edit({[single.id]: third.id}, f.viewer), 403, 'FORBIDDEN');
  assert.deepEqual(await f.keys(fieldRef(single) + ' = ' + literal(source.name)), [issue.key]);
  assert.deepEqual(await f.keys('"Применимые версии" = ' + literal(target.id)), [issue.key]);
  assert.deepEqual(await f.keys('ORDER BY ' + fieldRef(single)), [issue.key, second.key]);
  assert.deepEqual(await f.keys(fieldRef(multi) + ' IN earliestUnreleasedVersion(SHIP)'), [issue.key]);
  assert.deepEqual((await f.suggest(fieldRef(single), 'контроль')).options, []);

  await waitForVersionTransfer(f, f.path, (await f.retire(source.id, target.id)).transferId);
  const changed = await response<Issue>(await f.request(f.viewer, path), 200);
  assert.deepEqual(changed.extensions?.customFields, {[single.id]: target.id, [multi.id]: [target.id]});
  assert.deepEqual(await f.keys(fieldRef(single) + ' WAS ' + literal(source.name)), [issue.key]);
  const after = await f.create('Настроить новую партию терминалов', {});
  assert.deepEqual(after.extensions?.customFields, {[single.id]: target.id});
  await f.operation(target.id, 'archive');
  const afterArchive = await f.create('Сверить список доступных прошивок');
  assert.equal(afterArchive.extensions?.customFields, undefined);
  await rejected(await f.request(f.member, f.list, 'POST', {
    title: 'Попытка выбрать архивную версию', extensions: {customFields: {[single.id]: target.id}},
  }), 404, 'NOT_FOUND');
  await response(await edit({[single.id]: target.id, [multi.id]: [target.id, third.id]}), 200);
  await waitForVersionTransfer(f, f.path, (await f.retire(target.id)).transferId);
  const cleaned = await response<Issue>(await f.request(f.viewer, path), 200);
  assert.deepEqual(cleaned.extensions?.customFields, {[multi.id]: [third.id]});
});

test('version pickers serialize assignment with version merge and deletion', async (t) => {
  const f = await fixture(t);
  const target = await f.version('Выпуск считывателя кодов');
  const multi = await response<CustomFieldDefinition>(await f.request(f.admin, '/projects/' + f.main.id + '/custom-fields', 'POST', {
    kind: 'versions', name: 'Сборки контрольной партии',
  }), 201);
  for (const action of ['merge', 'delete'] as const) {
    const source = await f.version('Предварительная прошивка ' + (action === 'merge' ? 'Север' : 'Восток'));
    const assigned = await f.create('Проверить считывание длинных идентификаторов', {customFields: {[multi.id]: [source.id]}});
    const draft = await f.create('Сверить журнал событий после перезапуска');
    const endpoint = '/issues/' + draft.key;
    const outputs = await Promise.all([
      f.retire(source.id, action === 'merge' ? target.id : undefined),
      f.request(f.member, endpoint, 'PATCH', {extensions: {customFields: {[multi.id]: [source.id]}}}),
    ]);
    const [job, edit] = outputs;
    if (edit.status === 409) await rejected(edit, 409, 'VERSION_BUSY');
    else if (edit.status !== 200) await rejected(edit, 404, 'NOT_FOUND');
    await waitForVersionTransfer(f, f.path, job.transferId);
    const existing = await response<Issue>(await f.request(f.viewer, '/issues/' + assigned.key), 200);
    const updated = await response<Issue>(await f.request(f.viewer, endpoint), 200);
    assert.deepEqual(existing.extensions?.customFields, action === 'merge' ? {[multi.id]: [target.id]} : undefined);
    assert.deepEqual(updated.extensions?.customFields, action === 'merge' && edit.status === 200 ? {[multi.id]: [target.id]} : undefined);
  }
});

test('version filters keep count, order and cursor visibility through security levels and deletion', async (t) => {
  const f = await fixture(t);
  const winter = await f.version('Зимняя отгрузка');
  const spring = await f.version('Весенняя отгрузка');
  const summer = await f.version('Летняя отгрузка');
  const first = await f.create('Сверить пломбы контейнера', {fixVersions: [winter.id]});
  const second = await f.create('Пересчитать остатки по накладной', {fixVersions: [spring.id], affectedVersions: [winter.id]});
  const moving = await f.create('Передать рейс на закрытый терминал', {fixVersions: [summer.id]});
  const q = 'fixVersion IN (' + [winter, spring, summer].map(({name}) => literal(name)).join(', ') + ') ORDER BY fixVersion';
  const read = async (who: IssueTestUser, cursor?: string, query = q) => response<Page<QueryIssue> & {count: number}>(
    await f.request(who, '/query/search?' + new URLSearchParams({q: query, limit: '1', ...(cursor && {cursor})})), 200,
  );
  const walk = async (who: IssueTestUser, query = q): Promise<string[]> => {
    const keys: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await read(who, cursor, query);
      keys.push(...page.items.map(({key}) => key));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    // The status predicate keeps the same filter on the full issue heap.
    if (!query.startsWith('status ')) assert.deepEqual(await walk(who, 'status IS NOT EMPTY AND ' + query), keys, query);
    return keys;
  };
  const opening = await read(f.viewer);
  assert.equal(opening.count, 3);
  assert.deepEqual(await walk(f.viewer), [first.key, second.key, moving.key]);
  assert.deepEqual(await walk(f.viewer, 'affectedVersion = ' + literal(winter.name) + ' ORDER BY affectedVersion'), [second.key]);

  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Таможенные документы', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + second.key + '/security', 'PUT', {levelId: level.id}), 204);
  assert.equal((await read(f.viewer)).count, 2);
  assert.deepEqual(await walk(f.viewer), [first.key, moving.key]);
  assert.deepEqual(await walk(f.admin), [first.key, second.key, moving.key]);
  assert.equal((await read(f.viewer, opening.nextCursor!)).items[0]?.key, moving.key);

  await f.db.transaction(async ({client}) => {
    await client.query('UPDATE issues SET security_level_id=$2 WHERE id=$1', [moving.id, level.id]);
    assert.equal((await read(f.viewer)).count, 2, 'uncommitted protection is invisible');
  });
  assert.deepEqual(await walk(f.viewer), [first.key]);
  assert.deepEqual(await walk(f.admin), [first.key, second.key, moving.key]);
  await response(await f.request(f.admin, '/issues/' + first.key, 'DELETE'), 204);
  assert.equal((await read(f.viewer)).count, 0);
  assert.deepEqual(await walk(f.admin), [second.key, moving.key]);
});
