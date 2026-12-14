import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, test } from 'node:test';
import type { RichDocument } from '@taskcup/shared';
import { ApiError } from '../src/core';
import { IssueTransitionPolicy } from '../src/modules/issues';
import { issueFixture, rejected, response } from './issues-fixture';

type Options = {
  types: {id: string; name: string; subtask: boolean; epic: boolean}[];
  statuses: {id: string; category: string}[];
  priorities: {id: string}[];
};
type Issue = {
  id: string; key: string; number: number; title: string; description: string;
  descriptionDocument: RichDocument; descriptionVersion: number; authorId: string; assigneeId: string | null;
  typeId: string; statusId: string; priorityId: string; labels: string[];
  dueDate: string | null; parentId: string | null; resolvedAt: string | null;
};
type Page = {items: Issue[]; nextCursor: string | null};
const path = (key: string) => '/issues/' + key;

describe('issues core', () => {
  test('creates 50 consecutive issue keys concurrently and supports ordered filter pages', async (t) => {
    const {request, member, viewer, list} = await issueFixture(t);
    const created = await Promise.all(Array.from({length: 50}, (_, index) =>
      request(member, list, 'POST', {title: 'Проверка отправки партии ' + index, labels: ['поставка']})
        .then((res) => response<Issue>(res, 201)),
    ));
    assert.deepEqual(created.map((issue) => issue.number).sort((a,b) => a-b), Array.from({length: 50}, (_, index) => index + 1));
    assert.ok(created.every((issue) => issue.key === 'SHIP-' + issue.number && issue.authorId === member.id));
    const filter = list + '?label=поставка&q=отправки&limit=30&sort=number&direction=asc';
    const first = await response<Page>(await request(viewer, filter), 200);
    assert.deepEqual(first.items.map((issue) => issue.number), Array.from({length: 30}, (_, index) => index + 1));
    assert.ok(first.nextCursor);
    const second = await response<Page>(await request(viewer, filter + '&cursor=' + first.nextCursor), 200);
    assert.deepEqual(second.items.map((issue) => issue.number), Array.from({length: 20}, (_, index) => index + 31));
    assert.equal(second.nextCursor, null);
  });

  test('patches independent fields, rejects stale descriptions, and resolves only within done', async (t) => {
    const {request, admin, member, list, options} = await issueFixture(t);
    const config = await response<Options>(await request(member, options), 200);
    assert.equal(config.types.length, 5);
    assert.equal(config.priorities.length, 5);
    const created = await response<Issue>(await request(member, list, 'POST', {title:'Перенести приёмку на вечер'}), 201);
    const target = path(created.key);
    const changes = await Promise.all([
      request(member, target, 'PATCH', {title:'Регламент ночной приёмки'}),
      request(member, target, 'PATCH', {labels:['склад','вечер']}),
    ]);
    for (const res of changes) await response<Issue>(res, 200);
    const {title, labels} = await response<Issue>(await request(member, target), 200);
    assert.equal(title, 'Регламент ночной приёмки');
    assert.deepEqual(labels, ['склад','вечер']);
    const parent = await response<Issue>(await request(member, list, 'POST', {
      title:'Обновление склада', typeId: config.types.find((type) => type.epic)!.id,
    }), 201);
    const description = '## Условия\n' + 'Номер накладной обязателен. '.repeat(200);
    const updated = await response<Issue>(await request(member, target, 'PATCH', {
      typeId: config.types.find((type) => type.name === 'Баг')!.id,
      priorityId: config.priorities[0]!.id,
      parentId: parent.id,
      assigneeId: admin.id,
      dueDate: '2028-02-29',
      description, descriptionVersion: created.descriptionVersion,
    }), 200);
    assert.equal(updated.typeId, config.types.find((type) => type.name === 'Баг')!.id);
    assert.equal(updated.priorityId, config.priorities[0]!.id);
    assert.equal(updated.parentId, parent.id);
    assert.equal(updated.assigneeId, admin.id);
    assert.equal(updated.dueDate, '2028-02-29');
    assert.equal(updated.description, description.replace('\n', '\n\n').trimEnd());
    assert.deepEqual(updated.descriptionDocument.content.map(({type}) => type), ['heading', 'paragraph']);
    assert.equal(updated.descriptionVersion, created.descriptionVersion + 1);
    await rejected(await request(member, target, 'PATCH', {
      description:'Устаревший текст', descriptionVersion: created.descriptionVersion,
    }), 409, 'CONFLICT');
    const done = config.statuses.find((s) => s.category === 'done')!;
    const inProgress = config.statuses.find((s) => s.category === 'in_progress')!;
    const resolved = await response<Issue>(await request(member, target, 'PATCH', {statusId: done.id}), 200);
    assert.equal(resolved.statusId, done.id);
    assert.ok(resolved.resolvedAt);
    const repeated = await response<Issue>(await request(member, target, 'PATCH', {statusId: done.id}), 200);
    assert.equal(repeated.resolvedAt, resolved.resolvedAt);
    const reopened = await response<Issue>(await request(member, target, 'PATCH', {statusId: inProgress.id}), 200);
    assert.equal(reopened.resolvedAt, null);
  });

  test('a workflow policy sees proposed fields and can atomically veto a transition', async (t) => {
    const {app, request, member, list, options} = await issueFixture(t);
    const {statuses} = await response<Options>(await request(member, options), 200);
    const done = statuses.find((status) => status.category === 'done')!;
    const issue = await response<Issue>(await request(member, list, 'POST', {title: 'Проверить вечерние маршруты'}), 201);
    const target = path(issue.key);
    const policy = app.get(IssueTransitionPolicy);
    policy.authorize = (current, destination, actor, fields) => {
      assert.equal(current.id, issue.id);
      assert.equal(destination.id, done.id);
      assert.equal(actor.id, member.id);
      if (fields?.title !== 'Вечерние маршруты согласованы')
        throw new ApiError(409, 'CONFLICT', 'Confirm the route before resolving the issue');
    };
    await rejected(await request(member, target, 'PATCH', {
      title: 'Ещё проверяем маршруты', statusId: done.id,
    }), 409, 'CONFLICT');
    const unchanged = await response<Issue>(await request(member, target), 200);
    assert.equal(unchanged.title, issue.title);
    assert.equal(unchanged.statusId, issue.statusId);
    const accepted = await response<Issue>(await request(member, target, 'PATCH', {
      title: 'Вечерние маршруты согласованы', statusId: done.id,
    }), 200);
    assert.equal(accepted.title, 'Вечерние маршруты согласованы');
    assert.equal(accepted.statusId, done.id);
    assert.ok(accepted.resolvedAt);
  });

  test('gives viewer full reading, grants member writes, and restricts deletion to admin', async (t) => {
    const {request, admin, member, viewer, outsider, list, options} = await issueFixture(t);
    await rejected(await request(viewer, list, 'POST', {title:'Новая задача'}), 403, 'FORBIDDEN');
    const created = await response<Issue>(await request(member, list, 'POST', {title:'Перевести конвейер на резерв'}), 201);
    const target = path(created.key);
    assert.equal((await response<Issue>(await request(viewer, target), 200)).title, created.title);
    await rejected(await request(viewer, target, 'PATCH', {title:'Подмена'}), 403, 'FORBIDDEN');
    await rejected(await request(member, target, 'DELETE'), 403, 'FORBIDDEN');
    for (const url of [list, options, target]) await rejected(await request(outsider, url), 404, 'NOT_FOUND');
    assert.deepEqual((await response<Page>(await request(outsider, '/issues/search?q=SHIP-1'), 200)).items, []);
    const found = await response<Page>(await request(viewer, '/issues/search?q=SHIP-1'), 200);
    assert.equal(found.items[0]?.key, created.key);
    await response(await request(admin, target, 'DELETE'), 204);
    await rejected(await request(viewer, target), 404, 'NOT_FOUND');
  });

  test('rejects malformed filters, payloads, identifiers, and unknown entities with 4xx', async (t) => {
    const {request, member, list} = await issueFixture(t);
    await rejected(await request(member, list, 'POST', {title:' '.repeat(255)}), 400, 'INVALID_INPUT');
    await rejected(await request(member, list, 'POST', {title:'а'.repeat(256)}), 400, 'INVALID_INPUT');
    await rejected(await request(member, list, 'POST', {title:'Доставка', dueDate:'2027-02-29'}), 400, 'INVALID_INPUT');
    await rejected(await request(member, list, 'POST', {title:'Доставка', typeId: randomUUID()}), 404, 'NOT_FOUND');
    await rejected(await request(member, list + '?sort=status%3BDROP'), 400, 'INVALID_INPUT');
    await rejected(await request(member, '/issues/%00'), 400, 'INVALID_INPUT');
    await rejected(await request(member, '/issues/SHIP-2147483648'), 400, 'INVALID_INPUT');
    await rejected(await request(member, '/issues/SHIP-999'), 404, 'NOT_FOUND');
    await rejected(await request(member, '/projects/not-uuid/issues'), 400, 'INVALID_INPUT');
    await rejected(await request(member, '/projects/' + randomUUID() + '/issues'), 404, 'NOT_FOUND');
  });
});
