import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import type { ChecklistTemplate, Page } from '@taskcup/shared';
import { rejected, response } from './issues-fixture';
import { assertAuditShape, editorFixture } from './editor-fixture';

const release = {
  name: 'Приёмка релиза',
  items: ['  Проверить миграции на копии базы  ', 'Обновить журнал изменений', 'Согласовать окно выкладки с поддержкой',
    'Сверить «ключи», запятые, "кавычки", {скобки} и \\ слеш', 'NULL'],
};

test('administrators create, rename and delete project checklist templates while every reader lists them', async t => {
  const f = await editorFixture(t);
  assert.deepEqual(await response<Page<ChecklistTemplate>>(await f.request(f.viewer, f.templates), 200), {items: [], nextCursor: null});
  const card = await f.listen(f.member);
  const createdEvent = card.next('editor.templates.changed');
  const created = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', release), 201);
  assert.equal(created.projectId, f.main.id);
  assert.equal(created.name, 'Приёмка релиза');
  assert.deepEqual(created.items, ['Проверить миграции на копии базы', ...release.items.slice(1)]);
  assert.ok(Date.parse(created.createdAt) > 0 && created.updatedAt === created.createdAt);
  assert.deepEqual((await createdEvent).payload, {projectId: f.main.id, templateId: created.id, actorId: f.admin.id});
  assert.deepEqual((await response<Page<ChecklistTemplate>>(await f.request(f.viewer, f.templates), 200)).items, [created]);

  const item = f.templates + '/' + created.id;
  const renamedEvent = card.next('editor.templates.changed');
  const renamed = await response<ChecklistTemplate>(await f.request(f.admin, item, 'PATCH', {name: 'Приёмка мобильного релиза'}), 200);
  assert.equal(renamed.name, 'Приёмка мобильного релиза');
  assert.deepEqual(renamed.items, created.items);
  assert.ok(Date.parse(renamed.updatedAt) > Date.parse(created.updatedAt));
  await renamedEvent;
  const reordered = await response<ChecklistTemplate>(await f.request(f.admin, item, 'PATCH', {items: ['Обновить журнал изменений', 'Проверить миграции на копии базы']}), 200);
  assert.deepEqual(reordered.items, ['Обновить журнал изменений', 'Проверить миграции на копии базы']);
  assert.equal(reordered.name, 'Приёмка мобильного релиза');
  assert.equal((await response<ChecklistTemplate>(await f.request(f.admin, item, 'PATCH', {name: 'ПРИЁМКА мобильного релиза'}), 200)).name,
    'ПРИЁМКА мобильного релиза');

  const deletedEvent = card.next('editor.templates.changed');
  await response(await f.request(f.admin, item, 'DELETE'), 204);
  assert.deepEqual((await deletedEvent).payload, {projectId: f.main.id, templateId: created.id, actorId: f.admin.id});
  await rejected(await f.request(f.admin, item, 'PATCH', {name: 'Возврат'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, item, 'DELETE'), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<ChecklistTemplate>>(await f.request(f.viewer, f.templates), 200)).items, []);
});

test('template names are unique per project regardless of letter case, also under concurrent creation', async t => {
  const f = await editorFixture(t);
  await response(await f.request(f.admin, f.templates, 'POST', release), 201);
  await rejected(await f.request(f.admin, f.templates, 'POST', {...release, name: '  ПРИЁМКА РЕЛИЗА '}), 409, 'CHECKLIST_TEMPLATE_NAME_TAKEN');
  const other = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', {name: 'Онбординг сотрудника', items: ['Выдать ноутбук']}), 201);
  await rejected(await f.request(f.admin, f.templates + '/' + other.id, 'PATCH', {name: 'приёмка релиза'}), 409, 'CHECKLIST_TEMPLATE_NAME_TAKEN');
  const docs = await f.project('DOCS');
  await response(await f.request(f.admin, '/projects/' + docs.id + '/checklist-templates', 'POST', release), 201);

  const racing = {name: 'Закрытие спринта', items: ['Провести демо', 'Обновить доску']};
  const statuses = (await Promise.all([1, 2, 3].map(() => f.request(f.admin, f.templates, 'POST', racing)))).map(res => res.status).sort();
  assert.deepEqual(statuses, [201, 409, 409]);
});

test('a project holds at most 200 templates even when the last slots are taken concurrently', async t => {
  const f = await editorFixture(t);
  await f.db.pool.query(
    `INSERT INTO checklist_templates(project_id,name,items)
     SELECT $1,'Шаблон поставки №'||n,ARRAY['Проверить накладную']::text[] FROM generate_series(1,199) n`, [f.main.id],
  );
  const statuses = (await Promise.all(['Сверка остатков', 'Инвентаризация склада'].map(name =>
    f.request(f.admin, f.templates, 'POST', {name, items: ['Пересчитать паллеты']}),
  ))).map(res => res.status).sort();
  assert.deepEqual(statuses, [201, 422]);
  await rejected(await f.request(f.admin, f.templates, 'POST', {name: 'Лишний', items: ['Пункт']}), 422, 'CHECKLIST_TEMPLATE_LIMIT');
  assert.equal((await f.db.pool.query('SELECT 1 FROM checklist_templates WHERE project_id=$1', [f.main.id])).rowCount, 200);
});

test('templates page through the signed keyset cursor in name order', async t => {
  const f = await editorFixture(t);
  for (const name of ['Выкладка', 'Аудит доступа', 'Демо заказчику', 'Бэкап базы', 'Гарантийный ремонт'])
    await response(await f.request(f.admin, f.templates, 'POST', {name, items: ['Шаг 1']}), 201);
  const names: string[] = [];
  let cursor: string | null = '';
  while (cursor !== null) {
    const page: Page<ChecklistTemplate> = await response<Page<ChecklistTemplate>>(
      await f.request(f.viewer, f.templates + '?limit=2' + (cursor ? '&cursor=' + cursor : '')), 200);
    assert.ok(page.items.length <= 2);
    names.push(...page.items.map(item => item.name));
    cursor = page.nextCursor;
  }
  assert.deepEqual(names, ['Аудит доступа', 'Бэкап базы', 'Выкладка', 'Гарантийный ремонт', 'Демо заказчику']);
  await rejected(await f.request(f.viewer, f.templates + '?limit=0'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.templates + '?limit=101'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.templates + '?cursor=abc.' + 'x'.repeat(43)), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.templates + '?sort=name'), 400, 'INVALID_INPUT');
});

test('only project administrators change templates; hidden and missing templates answer the same 404', async t => {
  const f = await editorFixture(t);
  const own = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', release), 201);
  const docs = await f.project('DOCS');
  const foreign = await response<ChecklistTemplate>(await f.request(f.admin, '/projects/' + docs.id + '/checklist-templates', 'POST', release), 201);
  const item = f.templates + '/' + own.id;
  for (const person of [f.member, f.viewer]) {
    await rejected(await f.request(person, f.templates, 'POST', release), 403, 'FORBIDDEN');
    await rejected(await f.request(person, item, 'PATCH', {name: 'Чужая правка'}), 403, 'FORBIDDEN');
    await rejected(await f.request(person, item, 'DELETE'), 403, 'FORBIDDEN');
  }
  await rejected(await f.request(f.outsider, f.templates), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, f.templates, 'POST', release), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, item, 'PATCH', {name: 'Чужая правка'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, item, 'DELETE'), 404, 'NOT_FOUND');

  const missing = await f.request(f.admin, f.templates + '/' + randomUUID(), 'PATCH', {name: 'Нет такого'});
  const hidden = await f.request(f.admin, f.templates + '/' + foreign.id, 'PATCH', {name: 'Нет такого'});
  assert.equal(missing.status, 404);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  await rejected(await f.request(f.admin, f.templates + '/' + foreign.id, 'DELETE'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, f.templates + '/шаблон', 'DELETE'), 400, 'INVALID_INPUT');
  assert.equal((await response<Page<ChecklistTemplate>>(await f.request(f.admin, '/projects/' + docs.id + '/checklist-templates'), 200)).items[0]?.name, release.name);
});

test('garbage template input is rejected with 400 and the 100 item boundary is accepted', async t => {
  const f = await editorFixture(t);
  const lines = (count: number) => Array.from({length: count}, (_, i) => 'Проверить узел доставки №' + (i + 1));
  for (const garbage of [
    {name: '', items: ['Пункт']}, {name: '   ', items: ['Пункт']}, {name: 'Приёмка\u0000', items: ['Пункт']},
    {name: 'Приёмка \ud800', items: ['Пункт']}, {name: 'Две\nстроки', items: ['Пункт']}, {name: 'Я'.repeat(121), items: ['Пункт']},
    {name: 'Приёмка', items: []}, {name: 'Приёмка', items: lines(101)}, {name: 'Приёмка', items: ['  ']},
    {name: 'Приёмка', items: ['Пункт \udfff']}, {name: 'Приёмка', items: ['Пункт\u0000']}, {name: 'Приёмка', items: ['ш'.repeat(256)]},
    {name: 'Приёмка', items: 'Пункт'}, {name: 'Приёмка', items: [42]}, {name: 'Приёмка', items: ['Пункт'], projectId: f.main.id},
    {name: 'Приёмка'}, {items: ['Пункт']}, null, [],
  ]) await rejected(await f.request(f.admin, f.templates, 'POST', garbage), 400, 'INVALID_INPUT');
  const full = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', {name: 'Я'.repeat(120), items: lines(100)}), 201);
  assert.equal(full.items.length, 100);
  const item = f.templates + '/' + full.id;
  for (const garbage of [{}, {name: ''}, {items: []}, {items: lines(101)}, {id: randomUUID()}, {name: 'Ok', extra: true}])
    await rejected(await f.request(f.admin, item, 'PATCH', garbage), 400, 'INVALID_INPUT');
  await rejected(await f.raw(f.admin, f.templates, 'POST', '{"name":"Приёмка","items":['), 400, 'INVALID_INPUT');
  assert.equal((await f.db.pool.query('SELECT 1 FROM checklist_templates')).rowCount, 1);
});

test('template changes are audited without names or items', async t => {
  const f = await editorFixture(t);
  const created = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', release), 201);
  await response(await f.request(f.admin, f.templates + '/' + created.id, 'PATCH', {name: 'Секретная выкладка Орион', items: ['Пароль от стенда qwerty']}), 200);
  await response(await f.request(f.admin, f.templates + '/' + created.id, 'DELETE'), 204);
  await response(await f.request(f.viewer, f.templates), 200);
  const audit = await f.audit();
  assert.deepEqual(audit.items.map(entry => [entry.details.method, entry.details.route, entry.objectId, entry.projectId]), [
    ['DELETE', '/projects/:projectId/checklist-templates/:checklistTemplateId', created.id, f.main.id],
    ['PATCH', '/projects/:projectId/checklist-templates/:checklistTemplateId', created.id, f.main.id],
    ['POST', '/projects/:projectId/checklist-templates', created.id, f.main.id],
  ]);
  for (const entry of audit.items) assertAuditShape(entry);
  const serialized = JSON.stringify(audit);
  for (const sentinel of ['Приёмка', 'Орион', 'qwerty', 'миграции']) assert.ok(!serialized.includes(sentinel), sentinel);
});

test('break with two events: a template deleted by another administrator while an edit waits answers 404, not 500', async t => {
  const f = await editorFixture(t);
  const created = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', release), 201);
  const item = f.templates + '/' + created.id;
  const second = await f.user('Ирина Белова');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [f.main.id, second.id]);

  const holder = await f.db.pool.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('SELECT 1 FROM checklist_templates WHERE id=$1 FOR UPDATE', [created.id]);
    const editing = f.request(f.admin, item, 'PATCH', {name: 'Приёмка после правки', items: ['Новый пункт']});
    const deadline = Date.now() + 5000;
    while (!(await f.db.pool.query(
      "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%checklist_templates%'",
    )).rowCount) {
      assert.ok(Date.now() < deadline, 'the edit must wait for the row lock');
      await delay(20);
    }
    await holder.query('DELETE FROM checklist_templates WHERE id=$1', [created.id]);
    await holder.query('COMMIT');
    await rejected(await editing, 404, 'NOT_FOUND');
  } finally {
    await holder.query('ROLLBACK').catch(() => undefined);
    holder.release();
  }

  const again = await response<ChecklistTemplate>(await f.request(f.admin, f.templates, 'POST', release), 201);
  await response(await f.request(second, f.templates + '/' + again.id, 'DELETE'), 204);
  await rejected(await f.request(f.admin, f.templates + '/' + again.id, 'PATCH', {items: ['Устаревшая форма']}), 404, 'NOT_FOUND');
  assert.deepEqual((await response<Page<ChecklistTemplate>>(await f.request(f.viewer, f.templates), 200)).items, []);
});
