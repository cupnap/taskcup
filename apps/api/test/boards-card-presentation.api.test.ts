import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Board, BoardIssue, Issue, IssueHistory, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

test('board and backlog cards project only their ordered visible fields and customize detail tabs', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards',
    'POST', {name: 'Приёмка грузов', kind: 'kanban'}), 201);
  const external = await f.project('LEGAL');
  const field = async (projectId: string, name: string) => response<{id: string}>(
    // The project field author is deliberately the same, while the card viewer cannot read LEGAL.
    await f.request(f.admin, '/projects/' + projectId + '/custom-fields', 'POST', {name, kind: 'text'}), 201,
  );
  const scope = await field(f.main.id, 'Номер накладной');
  const internal = await field(f.main.id, 'Внутренняя заметка');
  const hidden = await field(external.id, 'Закрытая инструкция');
  const path = '/boards/' + board.id;
  const todo = board.columns[0]!;
  const planned = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить пломбы и документы', statusId: todo.statusIds[0],
    extensions: {customFields: {[scope.id]: 'ГП-817-2026'}},
  }), 201);
  const active = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить остаток на складе', statusId: board.columns[1]!.statusIds[0],
    labels: ['срочно', 'комплектация'], extensions: {customFields: {[scope.id]: 'СО-349-2026', [internal.id]: 'Данные для другой категории'}},
  }), 201);
  const patch = {
    name: board.name, version: board.version, swimlanes: 'none',
    columns: board.columns.map(column => ({...column, backlog: column.id === todo.id})),
    presentation: {
      cardLayout: {board: [scope.id, internal.id, 'labels'], backlog: ['status']},
      detail: {fields: ['labels', scope.id, internal.id], tabs: ['description', 'activity']},
    },
  };
  await rejected(await f.request(f.admin, path, 'PATCH', {...patch, presentation: {
    cardLayout: {board: [hidden.id], backlog: []},
  }}), 404, 'NOT_FOUND');
  await response(await f.request(f.admin, path, 'PATCH', patch), 200);
  const {rows: [otherType]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issue_types WHERE project_id=$1 AND id<>$2 ORDER BY position LIMIT 1', [f.main.id, active.typeId],
  );
  await f.db.pool.query('UPDATE customfield_definitions SET type_ids=ARRAY[$2]::uuid[] WHERE id=$1', [internal.id, otherType!.id]);
  const cards = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards'), 200);
  const backlog = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?view=backlog'), 200);
  assert.deepEqual(cards.items.map(({id, fields}) => [id, fields]), [[active.id, [
    {id: scope.id, name: 'Номер накладной', value: 'СО-349-2026'}, {id: 'labels', value: ['срочно', 'комплектация']},
  ]]]);
  assert.deepEqual(backlog.items.map(({id, fields}) => [id, fields]), [[planned.id, [{id: 'status', value: planned.status.name}]]]);
  const detail = path + '/cards/' + active.id + '/detail';
  assert.deepEqual(await response(await f.request(f.viewer, detail), 200), {
    fields: [{id: 'labels', value: ['срочно', 'комплектация']}, {id: scope.id, name: 'Номер накладной', value: 'СО-349-2026'}],
    tabs: ['description', 'activity'],
  });
  await rejected(await f.request(f.outsider, detail), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, path + '/cards/malformed/detail'), 400, 'INVALID_INPUT');
  await response(await f.request(f.viewer, '/profile', 'PATCH', {
    name: 'Единый Переплётчик', language: 'de', theme: 'dark',
  }), 200);
  const germanIssue = await response<Issue>(await f.request(f.viewer, '/issues/' + planned.key), 200);
  assert.equal(germanIssue.status.name, 'Zu erledigen');
  const germanBacklog = await response<Page<BoardIssue>>(await f.request(f.viewer, path + '/cards?view=backlog'), 200);
  assert.deepEqual(germanBacklog.items.map(({id, fields}) => [id, fields]), [
    [planned.id, [{id: 'status', value: germanIssue.status.name}]],
  ]);
});

test('business cover requires a readable image on the same editable issue and follows attachment deletion', async t => {
  const f = await issueFixture(t);
  const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards',
    'POST', {name: 'Заявки поставщиков', kind: 'business'}), 201);
  const newIssue = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const issue = await newIssue('Проверить фото новой поставки');
  const other = await newIssue('Закрытая накладная поставщика');
  const add = async (issueKey: string, name: string, bytes: Buffer) => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)]), name);
    return response<{id: string}>(await fetch(f.base + '/issues/' + issueKey + '/attachments', {
      method: 'POST', body: form,
      headers: {cookie: f.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'},
    }), 201);
  };
  const image = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jaWZ8AAAAASUVORK5CYII=', 'base64');
  const own = await add(issue.key, 'Фото этикетки.png', image);
  const foreign = await add(other.key, 'Другая этикетка.png', image);
  const text = await add(issue.key, 'Этикетка.txt', Buffer.from('Согласовано на складе'));
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Сведения поставщика', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + other.key + '/security', 'PUT', {levelId: level.id}), 204);
  const cards = '/boards/' + board.id + '/cards';
  const set = (id: string) => cards + '/' + id + '/cover';
  const payload = {attachmentId: own.id};
  await rejected(await f.request(f.viewer, set(issue.id), 'PUT', payload), 403, 'FORBIDDEN');
  await rejected(await f.request(f.member, set(other.id), 'PUT', payload), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, set(issue.id), 'PUT', {attachmentId: foreign.id}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, set(issue.id), 'PUT', {attachmentId: randomUUID()}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.member, set(issue.id), 'PUT', {attachmentId: 'invalid'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.member, set(issue.id), 'PUT', {attachmentId: text.id}), 400, 'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.member, set(issue.id), 'PUT', payload), 200), {
    cover: {attachmentId: own.id, name: 'Фото этикетки.png'},
  });
  const load = async () => (await response<Page<BoardIssue>>(await f.request(f.viewer, cards), 200)).items
    .find(({id}) => id === issue.id)?.cover;
  assert.equal((await load())?.attachmentId, own.id);
  const history = async () => (await response<Page<IssueHistory>>(await f.request(f.viewer,
    '/issues/' + issue.key + '/history'), 200)).items.filter(item => item.field === 'boardCover');
  assert.deepEqual((await history()).map(({before, after}) => [before, after]), [[null, 'Фото этикетки.png']]);
  const blocked = {name: 'Служебный контур', blocks: ['attachments'], projectIds: [f.main.id], exceptProjectIds: [], classifications: []};
  await f.db.pool.query('UPDATE policy_settings SET data_rules=$1', [JSON.stringify([blocked])]);
  assert.equal(await load(), undefined);
  assert.deepEqual(await history(), []);
  await rejected(await f.request(f.member, set(issue.id), 'PUT', payload), 404, 'NOT_FOUND');
  await f.db.pool.query("UPDATE policy_settings SET data_rules='[]'");
  assert.equal((await load())?.attachmentId, own.id);
  await response(await f.request(f.member, '/issues/' + issue.key + '/attachments/' + own.id, 'DELETE'), 204);
  assert.equal(await load(), undefined);
  await rejected(await f.request(f.member, set(issue.id), 'PUT', payload), 404, 'NOT_FOUND');
  const replacement = await add(issue.key, 'Повторная проверка этикетки.png', image);
  const [assigned, deleted] = await Promise.all([
    f.request(f.member, set(issue.id), 'PUT', {attachmentId: replacement.id}),
    f.request(f.member, '/issues/' + issue.key + '/attachments/' + replacement.id, 'DELETE'),
  ]);
  assert.ok([200, 404].includes(assigned.status), await assigned.text());
  assert.equal(deleted.status, 204);
  assert.equal(await load(), undefined);
});
