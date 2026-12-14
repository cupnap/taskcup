import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {Issue, IssueHistory, IssueOptions, Page} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

type Category = {id: string; name: string; color: string; version: number; issueCount: number};
type WorkItem = {id: string; key: string; updatedAt: string; extensions?: {category?: Category}};

test('project categories are colored single values with scoped catalogue management, history and TQL', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/categories';
  const name = 'Транспортные накладные — Сибирь';
  const input = {name, color: '#8955AA'};
  await rejected(await f.request(f.viewer, path, 'POST', input), 403, 'FORBIDDEN');
  const category = await response<Category>(await f.request(f.admin, path, 'POST', input), 201);
  assert.equal(category.color.toLowerCase(), input.color.toLowerCase());
  const other = await f.project('CUST', f.outsider);
  const hidden = await response<Category>(await f.request(f.outsider, '/projects/' + other.id + '/categories', 'POST', {
    name: 'Закрытая оценка перевозчика', color: '#4680ad',
  }), 201);
  await rejected(await f.request(f.admin, path + '/сломано'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, path, 'POST', {...input, color: 'red'}), 400, 'INVALID_INPUT');
  assert.deepEqual(await response(await f.request(f.admin, path + '/' + hidden.id), 404),
    await response(await f.request(f.admin, path + '/' + randomUUID()), 404));
  const unclassified = await response<WorkItem>(await f.request(f.member, f.list, 'POST', {title: 'Старая заявка на пропуск'}), 201);
  assert.equal(unclassified.extensions?.category, undefined);
  const created = await response<WorkItem>(await f.request(f.member, f.list, 'POST', {
    title: 'Передать оригиналы накладных', extensions: {category: category.id},
  }), 201);
  assert.equal(created.extensions?.category?.name, name);
  const url = '/issues/' + created.key;
  await rejected(await f.request(f.member, url, 'PATCH', {extensions: {category: [category.id]}}), 400, 'INVALID_INPUT');
  const replacement = await response<Category>(await f.request(f.admin, path, 'POST', {name: 'Оплата договора', color: '#223366'}), 201);
  const edit = {category: replacement.id, original: category.id};
  const changed = await response<WorkItem>(await f.request(f.member, url, 'PATCH', {extensions: {category: edit}}), 200);
  assert.equal(changed.extensions?.category?.name, replacement.name);
  await rejected(await f.request(f.member, url, 'PATCH', {extensions: {category: edit}}), 409, 'CATEGORY_STALE');
  await rejected(await f.request(f.member, url, 'PATCH', {extensions: {category: hidden.id}}), 404, 'NOT_FOUND');
  const hiddenIssue = await response<WorkItem>(await f.request(f.admin, f.list, 'POST', {
    title: 'Внутренняя проверка подрядчика', extensions: {category: replacement.id},
  }), 201);
  const archivedIssue = await response<WorkItem>(await f.request(f.admin, f.list, 'POST', {
    title: 'Завершённый договор перевозки', extensions: {category: replacement.id},
  }), 201);
  await response(await f.request(f.admin, '/issues/' + archivedIssue.key + '/archive', 'POST'), 204);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только администраторам', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hiddenIssue.key + '/security', 'PUT', {levelId: level.id}), 204);
  const one = await response<Category>(await f.request(f.viewer, path + '/' + replacement.id), 200);
  assert.equal(one.issueCount, 1);
  const history = await f.db.pool.query<{old_value: string; new_value: string}>(
    "SELECT old_value,new_value FROM issue_history WHERE issue_id=$1 AND field='category'", [created.id],
  );
  assert.deepEqual(history.rows, [{old_value: name, new_value: replacement.name}]);
  const query = async (q: string) => (await response<{items: {key: string}[]}>(await f.request(f.viewer,
    '/query/search?' + new URLSearchParams({q})), 200)).items.map(({key}) => key);
  assert.deepEqual(await query('issueCategory = "' + replacement.name + '" ORDER BY issueCategory'), [created.key]);
  assert.deepEqual(await query('issueCategory IS EMPTY ORDER BY issueCategory'), [unclassified.key]);
  assert.deepEqual(await query('issueCategory != "' + name + '" ORDER BY issueCategory'), [created.key]);
  assert.deepEqual(await query('NOT issueCategory = "' + name + '" ORDER BY issueCategory'), [created.key]);
  const column = await response<{items: {key: string; values: {issueCategory: string | null}}[]}>(await f.request(f.viewer,
    '/query/search?' + new URLSearchParams({q: 'issueCategory = "' + replacement.name + '" ORDER BY issueCategory', columns: 'issueCategory'})), 200);
  assert.deepEqual(column.items.map(({key, values}) => [key, values.issueCategory]), [[created.key, replacement.name]]);
  const list = async (categoryId: string, sort = 'category') => (await response<{items: WorkItem[]}>(await f.request(
    f.viewer, f.list + '?' + new URLSearchParams({categoryId, sort}),
  ), 200)).items.map(({key}) => key);
  assert.deepEqual(await list(replacement.id), [created.key]);
  assert.deepEqual(await list(replacement.id, 'number'), [created.key]);
  assert.deepEqual(await list('uncategorized'), [unclassified.key]);
  const grouped = await response<Page<WorkItem & {groupValues: {id:string;name:string}[]}>>(
    await f.request(f.viewer, f.list + '?groupBy=category&sort=category&direction=asc&extensionFields=rank'), 200);
  assert.deepEqual(grouped.items.map(({key,groupValues}) => [key,groupValues]), [
    [created.key,[{id:replacement.id,name:replacement.name}]], [unclassified.key,[]],
  ]);
  assert.deepEqual(await response(await f.request(f.viewer, f.list + '?categoryId=' + hidden.id), 404),
    await response(await f.request(f.viewer, f.list + '?categoryId=' + randomUUID()), 404));
  assert.equal((await f.db.pool.query(
    "SELECT id FROM audit_entries WHERE action='categories.manage' AND object_id=$1 AND project_id=$2", [category.id, f.main.id],
  )).rowCount, 1);
  const updated = await response<Category>(await f.request(f.admin, path + '/' + category.id, 'PATCH', {
    name: 'Восточный регион', version: category.version,
  }), 200);
  assert.equal(updated.version, category.version + 1);
  await rejected(await f.request(f.admin, path + '/' + category.id, 'PATCH', {
    name: 'Форма из старой вкладки', version: category.version,
  }), 409, 'CATEGORY_STALE');
});

test('issue category pages sort mixed-case category labels without case distinctions', async t => {
  const f = await issueFixture(t);
  const categoryPath = '/projects/' + f.main.id + '/categories';
  const keys: string[] = [];
  for (const name of ['export · Север', 'Warehouse · Приёмка']) {
    const category = await response<Category>(await f.request(f.admin, categoryPath, 'POST', {name, color:'#4680ad'}),201);
    const issue = await response<WorkItem>(await f.request(f.member, f.list, 'POST', {
      title: 'Проверить накладную · ' + name, extensions: {category:category.id},
    }),201);
    keys.push(issue.key);
  }
  const path = f.list + '?sort=category&direction=asc&limit=1';
  const first = await response<Page<WorkItem>>(await f.request(f.viewer, path),200);
  assert.equal(first.items[0]?.key,keys[0]);
  assert.ok(first.nextCursor);
  const second = await response<Page<WorkItem>>(await f.request(f.viewer, path + '&cursor=' + encodeURIComponent(first.nextCursor)),200);
  assert.equal(second.items[0]?.key,keys[1]);
});

test('retiring a category returns while an issue is locked, prevents fresh links and clears links exactly once', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/categories';
  const {id} = await response<Category>(await f.request(f.admin, path, 'POST', {name: 'Отложенные поставки', color: '#B04352'}), 201);
  const issue = await response<WorkItem>(await f.request(f.member, f.list, 'POST', {
    title: 'Сверить отгрузку БР-715', extensions: {category: id},
  }), 201);
  const parallelProject = await f.project('PARA');
  const parallelPath = '/projects/' + parallelProject.id + '/categories';
  const parallel = await response<Category>(await f.request(f.admin, parallelPath, 'POST', {
    name: 'Обращения к партнёрам', color: '#426695',
  }), 201);
  await response(await f.request(f.admin, '/projects/' + parallelProject.id + '/issues', 'POST', {
    title: 'Отправить выписки', extensions: {category: parallel.id},
  }), 201);
  const linked = await f.db.pool.connect();
  let transferId = '';
  try {
    await linked.query('BEGIN');
    await linked.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [issue.id]);
    const accepted = await Promise.race([f.request(f.admin, path + '/' + id + '/retire', 'POST', {version: 1}),
      delay(1500, undefined, {ref: false})]);
    assert.ok(accepted, 'Retirement should return before the locked issue can be changed');
    transferId = (await response<{id: string}>(accepted, 202)).id;
    await rejected(await f.request(f.member, f.list, 'POST', {
      title: 'Попытка выбрать удаляемую категорию', extensions: {category: id},
    }), 409, 'CATEGORY_RETIRING');
    await response(await f.request(f.member, f.list, 'POST', {title: 'Создать обычную задачу в этом же проекте'}), 201);
    await rejected(await f.request(f.admin, path + '/' + id + '/retire', 'POST', {version: 1}), 409, 'CATEGORY_RETIRING');
    await rejected(await f.request(f.viewer, path + '/transfers/' + transferId), 403, 'FORBIDDEN');
    await rejected(await f.request(f.admin, path + '/transfers/не-uuid'), 400, 'INVALID_INPUT');
    const otherJob = await response<{id: string}>(
      await f.request(f.admin, parallelPath + '/' + parallel.id + '/retire', 'POST', {version: 1}), 202,
    );
    const deadline = Date.now() + 5000;
    let otherState: string;
    do {
      otherState = (await response<{state: string}>(
        await f.request(f.admin, parallelPath + '/transfers/' + otherJob.id), 200,
      )).state;
      if (otherState === 'completed') break;
      await delay(50);
    } while (Date.now() < deadline);
    assert.equal(otherState, 'completed', 'The second project can retire a category while the first project waits');
  } finally {
    await linked.query('ROLLBACK');
    linked.release();
  }
  const stopAt = Date.now() + 5000;
  let progress: {state: string; remaining: number};
  do {
    progress = await response<typeof progress>(await f.request(f.admin, path + '/transfers/' + transferId), 200);
    if (progress.state === 'completed') break;
    await delay(50);
  } while (Date.now() < stopAt);
  assert.equal(progress.state, 'completed');
  assert.equal(progress.remaining, 0);
  const {rows: [journal]} = await f.db.pool.query(
    'SELECT processed,total FROM category_transfers WHERE id=$1', [transferId],
  );
  assert.deepEqual(journal, {processed: 1, total: 1});
  assert.equal((await response<WorkItem>(await f.request(f.member, '/issues/' + issue.key), 200)).extensions?.category, undefined);
  const events = await f.db.pool.query(
    "SELECT 1 FROM outbox_events WHERE type='categories.changed' AND payload->>'categoryId'=$1 AND payload->>'operation'='retired'", [id],
  );
  assert.equal(events.rowCount, 1);
});

test('moving a work item replaces its category and keeps source category names out of destination-only history', async t => {
  const f = await issueFixture(t);
  const target = await f.project('PORT');
  const publicAtTarget = f.outsider;
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [target.id, publicAtTarget.id]);
  const add = async (projectId: string, name: string) => response<Category>(await f.request(
    f.admin, '/projects/' + projectId + '/categories', 'POST', {name, color: '#637a95'},
  ), 201);
  const source = await add(f.main.id, 'Новый маршрут до объявления');
  const destination = await add(target.id, 'Приём от поставщиков');
  const issue = await response<WorkItem>(await f.request(f.admin, f.list, 'POST', {title: 'Переместить задачи логистики'}), 201);
  await response(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {extensions: {category: source.id}}), 200);
  const opts = await response<IssueOptions>(await f.request(f.admin, '/projects/' + target.id + '/issue-options'), 200);
  const moved = await response<WorkItem>(await f.request(f.admin, '/issues/' + issue.key + '/move', 'POST', {
    projectId: target.id, typeId: opts.types.find(type => type.isDefault)!.id, extensions: {category: destination.id},
  }), 200);
  assert.equal(moved.extensions?.category?.id, destination.id);
  const path = '/issues/' + moved.key + '/history';
  const reader = async (actor: typeof f.admin) => (await response<Page<IssueHistory>>(await f.request(actor, path), 200)).items;
  assert.ok(JSON.stringify(await reader(f.admin)).includes(source.name));
  const publicHistory = JSON.stringify(await reader(publicAtTarget));
  assert.ok(publicHistory.includes(destination.name));
  assert.ok(!publicHistory.includes(source.name));
  const title = 'Задачи логистики перенесены';
  const editedFromAlias = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {title}), 200);
  assert.equal(editedFromAlias.key, moved.key);
  assert.equal(editedFromAlias.title, title);
});
