import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import type { Issue, IssueOptions, IssueSearchResult, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

async function hierarchyFixture(t: TestContext) {
  const fixture = await issueFixture(t);
  const {request, list, member, options} = fixture;
  const config = await response<IssueOptions>(await request(member, options), 200);
  const subtask = config.types.find((type) => type.subtask)!;
  const epic = config.types.find((type) => type.epic)!;
  const create = (title: string, fields: Record<string, unknown> = {}) =>
    request(member, list, 'POST', {title, ...fields});
  const update = (key: string, fields: Record<string, unknown>) =>
    request(member, '/issues/' + key, 'PATCH', fields);
  return {...fixture, subtask, epic, create, update};
}

test('requires a non-subtask parent before creating or converting a subtask', async (t) => {
  const {request, member, outsider, main, subtask, create, update, project} = await hierarchyFixture(t);
  await rejected(await create('Сверить акты возврата', {typeId: subtask.id}), 400, 'INVALID_INPUT');
  const root = await response<Issue>(await create('Ревизия возвратов'), 201);
  assert.equal(root.number, 1, 'validation does not consume an issue number');
  const child = await response<Issue>(await create('Проверить номер накладной', {
    typeId: subtask.id,
    parentId: root.id,
  }), 201);
  await rejected(await create('Уточнить поля накладной', {
    typeId: subtask.id,
    parentId: child.id,
  }), 400, 'INVALID_INPUT');
  await rejected(await update(child.key, {parentId: null}), 400, 'INVALID_INPUT');
  const grandparent = await response<Issue>(await create('Документы склада'), 201);
  await rejected(await update(root.key, {typeId: subtask.id, parentId: grandparent.id}), 409, 'ISSUE_HAS_INCOMPATIBLE_CHILDREN');
  const another = await response<Issue>(await create('Проверка штрихкода'), 201);
  const converted = await response<Issue>(await update(another.key, {typeId: subtask.id, parentId: root.id}), 200);
  assert.equal(converted.parentId, root.id);
  assert.equal(converted.typeId, subtask.id);

  const hidden = await project('VAULT', outsider);
  const privateParent = await response<Issue>(await request(outsider, '/projects/' + hidden.id + '/issues', 'POST', {
    title: 'Внутренний реестр',
  }), 201);
  for (const parentId of [privateParent.id, randomUUID()]) {
    await rejected(await update(another.key, {parentId}), 404, 'NOT_FOUND');
  }
  await rejected(await create('Ошибка выбора родителя', {parentId: '123'}), 400, 'INVALID_INPUT');
  await rejected(await request(outsider, '/projects/' + main.id + '/issues', 'POST', {
    title: 'Нет доступа',
    parentId: root.id,
  }), 404, 'NOT_FOUND');
  const retained = await response<Issue>(await request(member, '/issues/' + root.key), 200);
  assert.equal(retained.parentId, null);
});

test('issue hierarchy rejects invalid placements on create and move', async (t) => {
  const {create, update, epic, subtask} = await hierarchyFixture(t);
  const roots = {
    epic: await response<Issue>(await create('Эпик логистики', {typeId: epic.id}), 201),
    standard: await response<Issue>(await create('Стандартный маршрут'), 201),
  };
  const child = await response<Issue>(await create('Проверка накладной', {
    typeId: subtask.id, parentId: roots.standard.id,
  }), 201);
  const parents = {none: null, epic: roots.epic.id, standard: roots.standard.id, subtask: child.id};
  const permitted = {epic: ['none'], standard: ['none', 'epic'], subtask: ['standard']};
  for (const [kind, typeId] of Object.entries({epic: epic.id, standard: roots.standard.typeId, subtask: subtask.id})) {
    for (const [placement, parentId] of Object.entries(parents)) {
      await t.test(kind + ' under ' + placement, async () => {
        const allowed = permitted[kind as keyof typeof permitted].includes(placement);
        const createResult = await create('Уточнить квартальный маршрут', {typeId, parentId});
        const subject = await response<Issue>(await create('Перенести квартальный маршрут'), 201);
        const moveResult = await update(subject.key, {typeId, parentId});
        if (allowed) {
          assert.equal((await response<Issue>(createResult, 201)).parentId, parentId);
          assert.equal((await response<Issue>(moveResult, 200)).parentId, parentId);
        } else {
          await rejected(createResult, 400, 'INVALID_INPUT');
          await rejected(moveResult, 400, 'INVALID_INPUT');
        }
      });
    }
  }
});

test('type changes protect children and competing moves cannot create cycles', async (t) => {
  const {create, update, epic, subtask} = await hierarchyFixture(t);
  const top = await response<Issue>(await create('Оптимизация маршрутов', {typeId: epic.id}), 201);
  const middle = await response<Issue>(await create('Складской маршрут', {parentId: top.id}), 201);
  const low = await response<Issue>(await create('Поворот у терминала', {typeId: subtask.id, parentId: middle.id}), 201);
  const root = await response<Issue>(await create('Другой склад'), 201);
  const typeIds = {epic: epic.id, standard: root.typeId, subtask: subtask.id};
  const subjects = {epic: top, standard: middle, subtask: low};
  for (const [from, subject] of Object.entries(subjects)) {
    for (const [to, typeId] of Object.entries(typeIds)) {
      const parentId = to === 'subtask' ? root.id : null;
      const result = await update(subject.key, {typeId, parentId});
      if (from !== to && from !== 'subtask')
        await rejected(result, 409, 'ISSUE_HAS_INCOMPATIBLE_CHILDREN');
      else {
        assert.equal((await response<Issue>(result, 200)).typeId, typeId);
        await response(await update(subject.key, {typeId: subject.typeId, parentId: subject.parentId}), 200);
      }
    }
  }
  await rejected(await update(root.key, {parentId: root.id}), 400, 'INVALID_INPUT');
  await rejected(await update(top.key, {parentId: low.id}), 400, 'INVALID_INPUT');
  const first = await response<Issue>(await create('Внешний склад'), 201);
  const second = await response<Issue>(await create('Склад поставщика'), 201);
  const [a, b] = await Promise.all([
    update(first.key, {typeId: epic.id, parentId: second.id}),
    update(second.key, {parentId: first.id}),
  ]);
  for (const result of [a,b]) await rejected(result, 400, 'INVALID_INPUT');
});

test('pages visible epic children, cascades subtasks, and retains independent issues', async (t) => {
  const {request, admin, member, viewer, outsider, epic, subtask, create} = await hierarchyFixture(t);
  const root = await response<Issue>(await create('Распределение заказов', {typeId: epic.id}), 201);
  const regular = await response<Issue>(await create('История сортировки', {parentId: root.id}), 201);
  const standard = await response<Issue>(await create('Разметка зоны приёмки'), 201);
  const sub = await response<Issue>(await create('Промаркировать ячейки', {typeId: subtask.id, parentId: standard.id}), 201);
  const another = await response<Issue>(await create('Настроить сканер', {typeId: subtask.id, parentId: standard.id}), 201);
  const standardPath = '/issues/' + standard.key;
  const rootPath = '/issues/' + root.key;
  const regularPath = '/issues/' + regular.key;
  const subtasks = await response<Page<IssueSearchResult>>(await request(viewer, standardPath + '/subtasks?limit=1'), 200);
  assert.equal(subtasks.items[0]?.id, sub.id);
  assert.ok(subtasks.nextCursor);
  const later = await response<Page<IssueSearchResult>>(
    await request(viewer, standardPath + '/subtasks?limit=1&cursor=' + subtasks.nextCursor), 200,
  );
  assert.equal(later.items[0]?.id, another.id);
  assert.equal(later.nextCursor, null);
  const children = await response<Page<IssueSearchResult>>(await request(viewer, rootPath + '/children'), 200);
  assert.deepEqual(children.items.map((item) => item.id), [regular.id]);
  const parent = await response<IssueSearchResult>(await request(viewer, regularPath + '/parent'), 200);
  assert.equal(parent.id, root.id);
  for (const path of [standardPath + '/subtasks', rootPath + '/children', regularPath + '/parent'])
    await rejected(await request(outsider, path), 404, 'NOT_FOUND');
  await rejected(await request(viewer, rootPath + '/children?limit=abc'), 400, 'INVALID_INPUT');
  await rejected(await request(viewer, '/issues/SHIP-1000/parent'), 404, 'NOT_FOUND');
  await rejected(await request(member, rootPath, 'DELETE'), 403, 'FORBIDDEN');
  await response(await request(admin, rootPath, 'DELETE'), 204);
  await response(await request(admin, standardPath, 'DELETE'), 204);
  for (const deleted of [root, standard, sub, another])
    await rejected(await request(viewer, '/issues/' + deleted.key), 404, 'NOT_FOUND');
  const retained = await response<Issue>(await request(viewer, regularPath), 200);
  assert.equal(retained.parentId, null);
  assert.equal(await response(await request(viewer, regularPath + '/parent'), 200), null);
});
