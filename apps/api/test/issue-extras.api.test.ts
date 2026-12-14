import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {BoardEpic, BoardIssue, BoardSummary, Issue, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, rejected, response} from './issues-fixture';

test('issue extras preserve creator, validate system fields and track edits', async (t) => {
  const {request, member, viewer, outsider, list, options} = await issueFixture(t);
  const config = await response<IssueOptions>(await request(member, options), 200);
  const typeId = config.types.find(({epic}) => epic)!.id;
  const extensions = {
    startDate: '2027-02-19', environment: 'Fedora 43, Firefox ESR. Стенд «Южный склад»',
    epicName: 'Приёмка поставок', epicColor: '#6554c0', epicStatus: 'in_progress',
  };
  const issue = await response<Issue>(
    await request(member, list, 'POST', {title: 'Согласовать приёмку поставок', typeId, extensions}), 201,
  );
  const path = '/issues/' + issue.key;
  assert.deepEqual(issue.extensions, {
    ...extensions, attachments: 0, creator: {id: member.id, name: 'Ведущий Карандашей'}, team: null,
  });
  assert.deepEqual((await response<Issue>(await request(viewer, path), 200)).extensions, issue.extensions);
  await rejected(await request(viewer, path, 'PATCH', {extensions: {environment: 'Тестовый контур'}}), 403, 'FORBIDDEN');
  await rejected(await request(outsider, path), 404, 'NOT_FOUND');
  for (const patch of [{creator: viewer.id}, {startDate: '2027-02-30'}, {environment: '\u0000'}, {epicColor: 'red'}]) {
    await rejected(await request(member, path, 'PATCH', {extensions: patch}), 400, 'INVALID_INPUT');
  }
  await rejected(await request(member, list, 'POST', {
    title: 'Проверить накладную', extensions: {epicName: 'Недопустимо для задачи'},
  }), 400, 'INVALID_INPUT');
  const edited = await response<Issue>(await request(member, path, 'PATCH', {
    extensions: {environment: '', startDate: null, epicStatus: 'done'},
  }), 200);
  assert.equal(edited.extensions?.startDate ?? null, null);
  assert.equal(edited.extensions?.environment ?? '', '');
  assert.equal(edited.extensions?.epicStatus, 'done');
  const {items} = await response<Page<IssueHistory>>(await request(viewer, path + '/history'), 200);
  assert.deepEqual(items.map(({field}) => field).sort(), ['environment', 'epicStatus', 'startDate']);
});

test('parent progress counts only visible live children regardless of epic status', async (t) => {
  const {request, member, admin, viewer, options, list, main} = await issueFixture(t);
  const config = await response<IssueOptions>(await request(member, options), 200);
  const typeId = config.types.find(({epic}) => epic)!.id;
  const done = config.statuses.find(({category}) => category === 'done')!.id;
  const epic = await response<Issue>(await request(member, list, 'POST', {
    title: 'Комплект документов на отгрузку', typeId, extensions: {epicStatus: 'done'},
  }), 201);
  const path = '/issues/' + epic.key;
  const child = await response<Issue>(await request(member, list, 'POST', {
    title: 'Проверить транспортную накладную', parentId: epic.id,
  }), 201);
  const childPath = '/issues/' + child.key;
  const progress = async () => (await response<Issue>(await request(viewer, path), 200)).extensions?.childProgress;
  assert.deepEqual(await progress(), {done: 0, total: 1});
  await response(await request(member, childPath, 'PATCH', {statusId: done}), 200);
  assert.deepEqual(await progress(), {done: 1, total: 1});
  const level = await response<{id: string}>(await request(admin, '/projects/' + main.id + '/permission-levels', 'POST', {
    name: 'Внутренняя проверка поставщика', principals: ['role:admin'],
  }), 201);
  await response(await request(admin, childPath + '/security', 'PUT', {levelId: level.id}), 204);
  assert.equal(await progress(), undefined);
  assert.deepEqual((await response<Issue>(await request(admin, path), 200)).extensions?.childProgress, {done: 1, total: 1});
  await response(await request(admin, childPath, 'DELETE'), 204);
  assert.equal(await progress(), undefined);
});

test('votes and managed watchers are idempotent and respect issue access', async (t) => {
  const {db, request, admin, member, viewer, outsider, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Упростить оформление накладных'}), 201);
  const path = '/issues/' + issue.key;
  const votes = path + '/votes';
  await rejected(await request(outsider, votes), 404, 'NOT_FOUND');
  await rejected(await request(member, votes, 'PUT'), 403, 'FORBIDDEN');
  for (const res of await Promise.all([request(viewer, votes, 'PUT'), request(viewer, votes, 'PUT')])) {
    await response(res, 200);
  }
  assert.deepEqual(await response(await request(viewer, votes), 200), {
    count: 1, voted: true, voters: [{id: viewer.id, name: 'Единый Переплётчик'}],
  });
  await db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='issue-extras.watchers.view'");
  assert.deepEqual(await response(await request(viewer, votes), 200), {count: 1, voted: true, voters: []});
  await rejected(await request(viewer, path + '/watchers/members'), 403, 'FORBIDDEN');
  await response(await request(viewer, votes, 'DELETE'), 200);
  assert.deepEqual(await response(await request(member, votes), 200), {count: 0, voted: false, voters: []});
  const watchers = path + '/watchers/' + viewer.id;
  await rejected(await request(member, watchers, 'PUT'), 403, 'FORBIDDEN');
  await rejected(await request(admin, path + '/watchers/' + outsider.id, 'PUT'), 404, 'NOT_FOUND');
  await rejected(await request(admin, path + '/watchers/invalid', 'PUT'), 400, 'INVALID_INPUT');
  await response(await request(admin, watchers, 'PUT'), 200);
  assert.deepEqual(await response(await request(viewer, path + '/watchers'), 200), {count: 2, watching: true});
  const eligible = await response<Page<{id: string}>>(await request(admin, path + '/watchers/members?limit=1'), 200);
  assert.equal(eligible.items[0]?.id, member.id);
  assert.ok(eligible.nextCursor);
  const next = await response<Page<{id: string}>>(await request(admin, path + '/watchers/members?limit=1&cursor=' +
    encodeURIComponent(eligible.nextCursor)), 200);
  assert.equal(next.items[0]?.id, viewer.id);
  await response(await request(admin, watchers, 'DELETE'), 200);
  assert.deepEqual(await response(await request(viewer, path + '/watchers'), 200), {count: 1, watching: false});
});

test('flag creation and optional comment are atomic and retry safely together', async (t) => {
  const {db, request, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить пропуска водителей'}), 201);
  const path = '/issues/' + issue.key;
  const flag = path + '/flag';
  await rejected(await request(viewer, flag, 'PUT', {comment: 'Не хватает списка водителей'}), 403, 'FORBIDDEN');
  await rejected(await request(member, flag, 'PUT', {comment: '\u0000'}), 400, 'INVALID_INPUT');
  const body = {comment: 'Не хватает списка водителей'};
  await db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:member') WHERE action='issue.comment'");
  await rejected(await request(member, flag, 'PUT', body), 403, 'FORBIDDEN');
  assert.equal((await response<Issue>(await request(member, path), 200)).extensions?.flagged ?? false, false);
  await db.pool.query("UPDATE permission_rules SET principals=array_append(principals,'role:member') WHERE action='issue.comment'");
  for (const res of await Promise.all([request(member, flag, 'PUT', body), request(member, flag, 'PUT', body)])) {
    await response(res, 200);
  }
  assert.equal((await response<Issue>(await request(member, path), 200)).extensions?.flagged, true);
  assert.deepEqual((await response<Page<{body: string}>>(await request(member, path + '/comments'), 200))
    .items.map(({body}) => body), [body.comment]);
  await response(await request(member, flag, 'DELETE'), 200);
  assert.equal((await response<Issue>(await request(member, path), 200)).extensions?.flagged ?? false, false);
});

test('issue properties round-trip JSON and remote links upsert per issue by global ID', async (t) => {
  const {request, member, viewer, outsider, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Сверить реестр подрядчика'}), 201);
  const path = '/issues/' + issue.key;
  const properties = path + '/properties/receiving';
  const value = {dock: {name: 'Северный терминал', gates: 17, verified: true}, previous: null};
  await rejected(await request(outsider, properties), 404, 'NOT_FOUND');
  await rejected(await request(viewer, properties, 'PUT', value), 403, 'FORBIDDEN');
  await response(await request(member, properties, 'PUT', value), 201);
  assert.deepEqual(await response(await request(viewer, properties), 200), {key: 'receiving', value});
  await response(await request(member, properties, 'DELETE'), 204);
  await rejected(await request(viewer, properties), 404, 'NOT_FOUND');

  const remote = path + '/remote-links';
  const globalId = 'system=https://warehouse.example.test&id=391';
  const link = {globalId, object: {url: 'https://warehouse.example.test/manifest/391', title: 'Ведомость №391'}};
  await rejected(await request(viewer, remote, 'POST', link), 403, 'FORBIDDEN');
  await rejected(await request(member, remote, 'POST', {object: {url: 'javascript:alert(1)', title: 'Ведомость'}}), 400, 'INVALID_INPUT');
  const first = await response<{id: string}>(await request(member, remote, 'POST', link), 201);
  const changed = {...link, object: {...link.object, title: 'Обновлённая ведомость №391'}};
  assert.deepEqual(await response(await request(member, remote, 'POST', changed), 200), {...changed, id: first.id});
  const byGlobalId = remote + '?globalId=' + encodeURIComponent(globalId);
  assert.deepEqual(await response(await request(viewer, byGlobalId), 200), {...changed, id: first.id});
  await response(await request(member, byGlobalId, 'DELETE'), 204);
  await rejected(await request(viewer, byGlobalId), 404, 'NOT_FOUND');
});

test('TQL sorts system fields and searches entity property paths and remote IDs', async (t) => {
  const {request, member, viewer, outsider, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {
    title: 'Проверить приёмку временного стенда',
    extensions: {environment: 'Linux x86_64', startDate: '2027-02-19'},
  }), 201);
  const path = '/issues/' + issue.key;
  await response(await request(member, path + '/properties/receiving', 'PUT', {dock: {gates: 17}}), 201);
  await response(await request(member, path + '/remote-links', 'POST', {
    globalId: 'manifest-391', object: {url: 'https://warehouse.example.test', title: 'Ведомость №391'},
  }), 201);
  const search = async (who: typeof viewer, q: string) =>
    (await response<Page<{key: string}>>(await request(who, '/query/search?q=' + encodeURIComponent(q)), 200)).items.map(({key}) => key);
  for (const q of [
    'creator = "' + member.id + '" AND startDate >= "2027-02-19" ORDER BY startDate',
    'environment ~ "Linux"',
    'issue.property[receiving].dock.gates >= 15',
    'issue IN issuesWithRemoteLinksByGlobalId("manifest-391")',
  ]) {
    assert.deepEqual(await search(viewer, q), [issue.key], q);
    if (q.startsWith('creator'))
      await rejected(await request(outsider, '/query/search?q=' + encodeURIComponent(q)), 400, 'TQL_INVALID');
    else assert.deepEqual(await search(outsider, q), [], q);
  }
});

test('Kanban card and epic panel display flag and epic metadata only for visible issues', async (t) => {
  const {request, admin, member, viewer, main, list, options} = await issueFixture(t);
  const project = '/projects/' + main.id;
  const board = await response<BoardSummary>(await request(admin, project + '/boards', 'POST', {
    name: 'Контроль склада', kind: 'kanban',
  }), 201);
  const boardPath = '/boards/' + board.id;
  const config = await response<IssueOptions>(await request(member, options), 200);
  const typeId = config.types.find(({epic}) => epic)!.id;
  const extras = {epicName: 'Приёмка', epicColor: '#6554c0', epicStatus: 'in_progress'};
  const epic = await response<Issue>(await request(member, list, 'POST', {
    title: 'Автоматизация складской приёмки', typeId, extensions: extras,
  }), 201);
  const child = await response<Issue>(await request(member, list, 'POST', {
    title: 'Сверить реестр оборотной тары', parentId: epic.id,
  }), 201);
  await response(await request(member, '/issues/' + child.key + '/flag', 'PUT'), 200);
  const card = (await response<Page<BoardIssue>>(await request(viewer, boardPath + '/cards'), 200)).items
    .find(({id}) => id === child.id);
  assert.deepEqual([card?.flagged, card?.epicName, card?.epicColor], [true, extras.epicName, extras.epicColor]);
  const second = await response<Issue>(await request(member, list, 'POST', {
    title: 'Проверить журнал возврата тары', parentId: epic.id,
  }), 201);
  const page = async (cursor?: string) => {
    const query = new URLSearchParams({limit: '1'});
    if (cursor) query.set('cursor', cursor);
    return response<Page<BoardIssue>>(await request(viewer, boardPath + '/cards?' + query), 200);
  };
  const firstPage = await page();
  assert.deepEqual(firstPage.items.map(({id}) => id), [child.id]);
  assert.ok(firstPage.nextCursor);
  const secondPage = await page(firstPage.nextCursor);
  assert.deepEqual(secondPage.items.map(({id}) => id), [second.id]);
  assert.equal(secondPage.nextCursor, null);
  const entry = (await response<Page<BoardEpic>>(await request(viewer, boardPath + '/epics'), 200)).items[0]!;
  assert.deepEqual({epicName: entry.epicName, epicColor: entry.epicColor, epicStatus: entry.epicStatus}, extras);
  const level = await response<{id: string}>(await request(admin, project + '/permission-levels', 'POST', {
    name: 'Контур закупок', principals: ['role:admin'],
  }), 201);
  await response(await request(admin, '/issues/' + epic.key + '/security', 'PUT', {levelId: level.id}), 204);
  const hidden = (await response<Page<BoardIssue>>(await request(viewer, boardPath + '/cards'), 200)).items
    .find(({id}) => id === child.id);
  assert.deepEqual([hidden?.flagged, hidden?.epicName, hidden?.epicColor ?? null], [true, null, null]);
});

test('revoking a token while its request waits for an issue lock prevents a vote', async (t) => {
  const {base, db, request, member, viewer, list} = await issueFixture(t);
  const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Согласовать погрузку'}), 201);
  const path = '/issues/' + issue.key + '/votes';
  const token = 'trk_' + randomBytes(32).toString('base64url');
  const issued = await db.transaction(({client}) =>
    insertApiToken(client, viewer.id, 'Складской терминал', ['write'], 1, token));
  const readOnly = 'trk_' + randomBytes(32).toString('base64url');
  await db.transaction(({client}) => insertApiToken(client, viewer.id, 'Сверка', ['read'], 1, readOnly));
  const change = (credential: string) => fetch(base + path, {method: 'PUT', headers: {authorization: 'Bearer ' + credential}});
  await rejected(await change(readOnly), 403, 'FORBIDDEN');

  const lock = await db.pool.connect();
  let attempted: Promise<Response> | undefined;
  try {
    await lock.query('BEGIN');
    await lock.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
    attempted = change(token);
    const timeout = Date.now() + 3000;
    for (;;) {
      const waiter = await db.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock'
          AND query='SELECT id FROM issues WHERE id=$1 FOR UPDATE'`);
      if (waiter.rowCount) break;
      assert.ok(Date.now() < timeout, 'The vote did not wait for the issue lock');
      await delay(10);
    }
    await response(await request(viewer, '/profile/tokens/' + issued.id, 'DELETE'), 204);
  } finally {
    await lock.query('ROLLBACK');
    lock.release();
  }
  await rejected(await attempted!, 401, 'UNAUTHENTICATED');
  assert.deepEqual(await response(await request(viewer, path), 200), {count: 0, voted: false, voters: []});
});
