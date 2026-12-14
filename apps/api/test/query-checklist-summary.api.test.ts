import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue } from '@taskcup/shared';
import { issueFixture, response, type IssueTestUser } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const day = 86_400_000;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const text = (value: string) => ({type: 'text', text: value});
const due = (days: number) => ({type: 'date', attrs: {timestamp: String(Date.now() + days * day)}});
const dateOf = (days: number) => new Date(Date.now() + days * day).toISOString().slice(0, 10);
const task = (localId: string, state: 'TODO' | 'DONE', ...content: unknown[]) => ({type: 'taskItem', attrs: {localId, state}, content});
const checklist = (...items: unknown[]) => ({type: 'taskList', content: items});
const paragraph = (value: string) => ({type: 'paragraph', content: [text(value)]});
const newestId = (...issues: Issue[]) => [...issues].sort((a, b) => (a.id < b.id ? 1 : -1));

async function create(f: Fixture, title: string, description?: unknown) {
  return response<Issue>(await f.request(f.admin, f.list, 'POST', description === undefined ? {title} : {title, description}), 201);
}

async function search(f: Fixture, q: string, person: IssueTestUser = f.member, limit = '50') {
  const page = await response<{items: {key: string}[]; count: number}>(
    await f.request(person, '/query/search?' + new URLSearchParams({q, limit})), 200);
  return page;
}

async function keys(f: Fixture, q: string, person: IssueTestUser = f.member) {
  const page = await search(f, q, person);
  assert.equal(page.count, page.items.length, q);
  return page.items.map(({key}) => key);
}

// The stored summary must always equal what the checklist items say.
async function summary(f: Fixture, issue: Issue) {
  const {rows: [row]} = await f.db.pool.query<{progress: number | null; due: string | null; consistent: boolean}>(`
    SELECT i.checklist_progress AS progress, i.checklist_due::text AS due,
      (i.checklist_progress,i.checklist_due) IS NOT DISTINCT FROM (
        (SELECT floor(100.0*count(*) FILTER (WHERE c.done)/nullif(count(*),0))::smallint FROM issue_checklist_items c WHERE c.issue_id=i.id),
        (SELECT min(c.due_date) FROM issue_checklist_items c WHERE c.issue_id=i.id AND NOT c.done)) AS consistent
    FROM issues i WHERE i.id=$1`, [issue.id]);
  assert.ok(row!.consistent, issue.key + ' summary differs from its items');
  return {progress: row!.progress, due: row!.due};
}

async function itemsMatchDocument(f: Fixture, issue: Issue) {
  const fresh = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  const states = new Map<string, boolean>();
  const visit = (node: {type: string; attrs?: {localId?: string; state?: string}; content?: unknown[]}) => {
    if (node.type === 'taskItem') states.set(node.attrs!.localId!, node.attrs!.state === 'DONE');
    for (const child of node.content ?? []) if (typeof child === 'object' && child) visit(child as typeof node);
  };
  visit(fresh.descriptionDocument as Parameters<typeof visit>[0]);
  const {rows} = await f.db.pool.query<{local_id: string; done: boolean}>(
    'SELECT local_id,done FROM issue_checklist_items WHERE issue_id=$1 ORDER BY position', [issue.id]);
  assert.deepEqual(new Map(rows.map((row) => [row.local_id, row.done])), states, issue.key);
  return fresh;
}

test('checklist progress and nearest open due date are stored on the issue and drive TQL filters, sorting and counts', async t => {
  const f = await issueFixture(t);
  const third = await create(f, 'Треть: сверка пломб на фуре А123ВС', doc(checklist(
    task('a', 'DONE', text('Сверить номер пломбы с накладной перевозчика')), task('b', 'TODO', text('Сфотографировать пломбу')),
    task('c', 'TODO', text('Передать акт кладовщику')))));
  const twoThirds = await create(f, 'Две трети: пересчёт паллет', doc(checklist(
    task('a', 'DONE', text('Пересчитать паллеты')), task('b', 'DONE', text('Проверить коробки')), task('c', 'TODO', text('Подписать акт')))));
  const zero = await create(f, 'Ноль: разгрузка не начата', doc(checklist(
    task('late', 'TODO', text('Открыть ворота до '), due(-2)), task('soon', 'TODO', text('Вызвать погрузчик до '), due(4)))));
  const full = await create(f, 'Всё готово: отгрузка закрыта', doc(checklist(
    task('a', 'DONE', text('Закрыть ворота до '), due(-9)), task('b', 'DONE', text('Сдать ключи')))));
  const mixed = await create(f, 'Половина: ближайший срок открытого пункта', doc(paragraph('Склад Подольск, ворота 3.'), checklist(
    task('old', 'DONE', text('Старый срок '), due(-10)), task('next', 'TODO', text('Следующий срок '), due(6)))));
  const none = await create(f, 'Без чеклиста', doc(paragraph('Только описание задачи без пунктов')));
  const plain = await create(f, 'Описание Markdown без документа', 'Прежний **текст** Markdown');
  const hidden = await create(f, 'СЕКРЕТНО: закупка пломб', doc(checklist(
    task('pay', 'DONE', text('Оплатить счёт')), task('sign', 'TODO', text('Подписать договор до '), due(1)))));
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Руководство склада', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);
  const other = await f.project('BACK');
  const foreign = await response<Issue>(await f.request(f.admin, '/projects/' + other.id + '/issues', 'POST',
    {title: 'Чужой проект', description: doc(checklist(task('x', 'TODO', text('Пункт до '), due(-1))))}), 201);

  assert.deepEqual(await summary(f, third), {progress: 33, due: null});
  assert.deepEqual(await summary(f, twoThirds), {progress: 66, due: null});
  assert.deepEqual(await summary(f, zero), {progress: 0, due: dateOf(-2)});
  assert.deepEqual(await summary(f, full), {progress: 100, due: null});
  assert.deepEqual(await summary(f, mixed), {progress: 50, due: dateOf(6)});
  assert.deepEqual(await summary(f, none), {progress: null, due: null});
  assert.deepEqual(await summary(f, plain), {progress: null, due: null});
  assert.deepEqual(await summary(f, hidden), {progress: 50, due: dateOf(1)});
  await summary(f, foreign);

  const by = (...issues: Issue[]) => issues.map(({key}) => key);
  const sorted = (...issues: Issue[]) => by(...issues).sort();
  const expect = async (q: string, issues: Issue[], person = f.member) =>
    assert.deepEqual((await keys(f, q, person)).sort(), sorted(...issues), q);
  await expect('checklistProgress = 0', [zero]);
  await expect('checklistProgress = 100', [full]);
  await expect('checklistProgress >= 100', [full]);
  await expect('checklistProgress = 33', [third]);
  await expect('checklistProgress = 66', [twoThirds]);
  await expect('checklistProgress = 67', []);
  await expect('checklistProgress <= 33', [third, zero]);
  await expect('checklistProgress > 0 AND checklistProgress < 100', [third, twoThirds, mixed]);
  await expect('checklistProgress != 50', [third, twoThirds, zero, full]);
  await expect('checklistProgress IS EMPTY', [none, plain]);
  await expect('checklistProgress IS NOT EMPTY', [third, twoThirds, zero, full, mixed]);
  await expect('checklist = open', [third, twoThirds, zero, mixed]);
  await expect('checklist = done', [full]);
  await expect('checklist = none', [none, plain]);
  await expect('NOT checklist = done', [third, twoThirds, zero, mixed, none, plain]);
  await expect('checklist NOT IN (open, done)', [none, plain]);
  await expect('checklistDue = ' + dateOf(-2), [zero]);
  await expect('checklistDue = ' + dateOf(4), [zero]);
  await expect('checklistDue > ' + dateOf(2), [zero, mixed]);
  await expect('NOT checklistDue = ' + dateOf(4), [third, twoThirds, full, mixed, none, plain]);
  await expect('checklistDue > now()', [zero, mixed]);
  await expect('checklistDue < now()', [zero]);
  await expect('NOT checklistDue < now()', [third, twoThirds, full, mixed, none, plain]);
  await expect('checklistDue IS EMPTY', [third, twoThirds, full, none, plain]);
  await expect('checklistDue IS NOT EMPTY', [zero, mixed]);
  await expect('checklistProgress = 50', [mixed, hidden], f.admin);
  await expect('checklistDue IS NOT EMPTY', [zero, mixed, hidden, foreign], f.admin);

  assert.deepEqual(await keys(f, 'project = SHIP ORDER BY checklistProgress DESC'),
    by(full, twoThirds, mixed, third, zero, ...newestId(none, plain)));
  assert.deepEqual((await keys(f, 'project = SHIP ORDER BY checklistProgress ASC')).slice(0, 5), by(zero, third, mixed, twoThirds, full));
  assert.deepEqual((await keys(f, 'project = SHIP ORDER BY checklistProgress DESC NULLS FIRST')).slice(2), by(full, twoThirds, mixed, third, zero));
  assert.deepEqual((await keys(f, 'checklistProgress >= 50 ORDER BY checklistProgress DESC')), by(full, twoThirds, mixed));
  assert.deepEqual((await keys(f, 'checklistDue IS NOT EMPTY ORDER BY checklistDue')), by(zero, mixed));
  assert.deepEqual((await keys(f, 'project = SHIP ORDER BY checklistDue DESC')).slice(0, 2), by(mixed, zero));
  assert.deepEqual((await keys(f, 'checklistDue IS NOT EMPTY ORDER BY checklistDue', f.admin)), by(zero, foreign, hidden, mixed));
  const count = await response<{count: number}>(await f.request(f.member, '/query/count?' + new URLSearchParams({q: 'checklistProgress >= 50'})), 200);
  assert.equal(count.count, 3);

  await response(await f.request(f.admin, '/issues/' + third.key + '/checklist/b', 'PUT', {state: 'DONE'}), 200);
  assert.deepEqual(await summary(f, third), {progress: 66, due: null});
  await expect('checklistProgress = 66', [third, twoThirds]);
  await response(await f.request(f.admin, '/issues/' + zero.key + '/checklist/late', 'PUT', {state: 'DONE'}), 200);
  assert.deepEqual(await summary(f, zero), {progress: 50, due: dateOf(4)});
  await expect('checklistDue < now()', []);
  await expect('checklistDue = ' + dateOf(-2), []);
  await response(await f.request(f.admin, '/issues/' + full.key + '/checklist/a', 'PUT', {state: 'TODO'}), 200);
  assert.deepEqual(await summary(f, full), {progress: 50, due: dateOf(-9)});
  await expect('checklistDue < now()', [full]);

  const patch = async (issue: Issue, description: unknown) => {
    const fresh = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
    return response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description, descriptionVersion: fresh.descriptionVersion}), 200);
  };
  await patch(mixed, doc(paragraph('Чеклист больше не нужен: груз принят целиком.')));
  assert.deepEqual(await summary(f, mixed), {progress: null, due: null});
  await patch(none, doc(paragraph('Добавили пункты'), checklist(task('n1', 'TODO', text('Новый пункт до '), due(2)))));
  assert.deepEqual(await summary(f, none), {progress: 0, due: dateOf(2)});
  await patch(twoThirds, 'Описание переписано в **Markdown** без пунктов');
  assert.deepEqual(await summary(f, twoThirds), {progress: null, due: null});
  await expect('checklist = none', [mixed, twoThirds, plain]);
  await expect('checklistDue IS NOT EMPTY', [zero, full, none]);
  assert.deepEqual(await keys(f, 'checklist IS NOT EMPTY ORDER BY checklistProgress DESC'), by(third, ...newestId(zero, full), none));
});

test('keyset pages over equal checklist progress and due dates visit every issue once', async t => {
  const f = await issueFixture(t);
  const issues: Issue[] = [];
  for (let n = 1; n <= 7; n++)
    issues.push(await create(f, 'Рейс №' + n + ' — проверка документов', doc(checklist(
      task('a', n % 3 === 0 ? 'TODO' : 'DONE', text('Сверить накладную до '), due(n % 2)),
      task('b', 'TODO', text('Проверить пломбы до '), due(5 - (n % 2)))))));
  for (const q of ['checklistProgress >= 50 ORDER BY checklistProgress DESC', 'checklistDue IS NOT EMPTY ORDER BY checklistDue',
    'checklist = open ORDER BY checklistDue DESC', 'ORDER BY checklistProgress ASC']) {
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const params = new URLSearchParams({q, limit: '2'});
      if (cursor) params.set('cursor', cursor);
      const page: {items: {key: string}[]; nextCursor: string | null} = await response(await f.request(f.member, '/query/search?' + params), 200);
      walked.push(...page.items.map(({key}) => key));
      cursor = page.nextCursor;
    } while (cursor);
    const all = await search(f, q, f.member, '50');
    assert.deepEqual(walked, all.items.map(({key}) => key), q);
    assert.equal(new Set(walked).size, all.count, q);
  }
});

test('parallel toggles and edits of one checklist leave the issue summary equal to its items', async t => {
  const f = await issueFixture(t);
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'];
  const issue = await create(f, 'Параллельная приёмка поставки из Подольска', doc(paragraph('Кладовщики отмечают пункты одновременно.'),
    checklist(...ids.map((id, index) => task(id, 'TODO', text('Пункт ' + id + ': проверить место ' + (index + 1) + ' до '), due(index - 2))))));
  const toggle = (id: string, state: 'TODO' | 'DONE') => f.request(f.admin, '/issues/' + issue.key + '/checklist/' + id, 'PUT', {state});

  for (const [first, second] of [['a', 'b'], ['c', 'd'], ['e', 'f']] as const) {
    const results = await Promise.all([toggle(first, 'DONE'), toggle(second, 'DONE')]);
    assert.deepEqual(results.map(({status}) => status), [200, 200]);
    await itemsMatchDocument(f, issue);
    await summary(f, issue);
  }
  assert.deepEqual(await summary(f, issue), {progress: 100, due: null});

  const results = await Promise.all([toggle('a', 'TODO'), toggle('f', 'TODO')]);
  assert.deepEqual(results.map(({status}) => status), [200, 200]);
  await itemsMatchDocument(f, issue);
  assert.deepEqual(await summary(f, issue), {progress: 66, due: dateOf(-2)});

  const current = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  const [edit, raced] = await Promise.all([
    f.request(f.admin, '/issues/' + issue.key, 'PATCH', {description: doc(paragraph('Чеклист снят: приёмку отменили.')),
      descriptionVersion: current.descriptionVersion}),
    toggle('b', 'TODO'),
  ]);
  const outcome = [edit.status, raced.status].join(',');
  assert.ok(['200,404', '409,200'].includes(outcome), outcome);
  await itemsMatchDocument(f, issue);
  assert.deepEqual(await summary(f, issue), outcome === '200,404' ? {progress: null, due: null} : {progress: 50, due: dateOf(-2)});
});
