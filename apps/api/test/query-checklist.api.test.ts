import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Issue } from '@taskcup/shared';
import {QueryService} from '../src/modules/query';
import { issueFixture, rejected, response, type IssueTestUser } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
const day = 86_400_000;
const doc = (...content: unknown[]) => ({type: 'doc', version: 1, content});
const text = (value: string) => ({type: 'text', text: value});
const mention = (id: string) => ({type: 'mention', attrs: {id}});
const due = (days: number) => ({type: 'date', attrs: {timestamp: String(Date.now() + days * day)}});
const task = (localId: string, state: 'TODO' | 'DONE', ...content: unknown[]) => ({type: 'taskItem', attrs: {localId, state}, content});
const checklist = (...items: unknown[]) => ({type: 'taskList', content: items});

async function seed(f: Fixture) {
  const create = async (title: string, description: unknown, list = f.list) =>
    response<Issue>(await f.request(f.admin, list, 'POST', {title, description}), 201);
  const open = await create('Приёмка фуры из Подольска', doc(checklist(
    task('seal', 'TODO', text('Проверить пломбы '), mention(f.member.id), text(' до '), due(3)),
    task('gate', 'DONE', text('Открыть ворота')),
  )));
  const done = await create('Отгрузка закрыта', doc(checklist(task('sign', 'DONE', text('Подписать акт '), mention(f.viewer.id)))));
  const none = await create('Без чеклиста', doc({type: 'paragraph', content: [text('Только описание')]}));
  const overdue = await create('Просроченная сверка', doc(checklist(
    task('count', 'TODO', text('Пересчитать паллеты '), mention(f.viewer.id), text(' '), due(-5)),
    task('photo', 'TODO', text('Сфотографировать груз')),
  )));
  const hidden = await create('СЕКРЕТНО: закупка', doc(checklist(task('pay', 'TODO', text('Оплатить '), mention(f.member.id)))));
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST',
    {name: 'Руководство', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);
  const other = await f.project('BACK');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [other.id, f.outsider.id]);
  const foreign = await create('Закрытый склад', doc(checklist(task('key', 'TODO', text('Ключи у '), mention(f.outsider.id)))),
    '/projects/' + other.id + '/issues');
  return {open, done, none, overdue, hidden, foreign};
}

async function keys(f: Fixture, person: IssueTestUser, q: string) {
  const page = await response<{items: {key: string}[]; count: number}>(
    await f.request(person, '/query/search?' + new URLSearchParams({q, limit: '50'})), 200);
  assert.equal(page.count, page.items.length, q);
  return page.items.map(({key}) => key);
}

test('checklist state, mentioned people and due dates of open items are searchable and sortable', async t => {
  const f = await issueFixture(t);
  const s = await seed(f);
  const by = (...issues: Issue[]) => issues.map(({key}) => key).sort();
  const expect = async (q: string, issues: Issue[], person = f.member) =>
    assert.deepEqual((await keys(f, person, q)).sort(), by(...issues), q);
  await expect('checklist = open', [s.open, s.overdue]);
  await expect('checklist = OPEN', [s.open, s.overdue]);
  await expect('checklist = done', [s.done]);
  await expect('checklist = none', [s.none]);
  await expect('checklist IN (open, done)', [s.open, s.done, s.overdue]);
  await expect('checklist NOT IN (open)', [s.done, s.none]);
  await expect('checklist != open', [s.done, s.none]);
  await expect('NOT checklist = open', [s.done, s.none]);
  await expect('checklist IS EMPTY', [s.none]);
  await expect('checklist = EMPTY', [s.none]);
  await expect('checklist IS NOT EMPTY', [s.open, s.done, s.overdue]);
  await expect('checklist = open', [s.open, s.overdue, s.hidden, s.foreign], f.admin);

  await expect('checklistAssignee = currentUser()', [s.open]);
  await expect('checklistAssignee = currentUser()', [s.overdue], f.viewer);
  await expect('checklistAssignee = "Единый Переплётчик"', [s.overdue]);
  await expect('checklistAssignee = ' + f.viewer.id, [s.overdue]);
  await expect('checklistAssignee IN ("Ведущий Карандашей", "Единый Переплётчик")', [s.open, s.overdue]);
  await expect('checklistAssignee != currentUser()', [s.done, s.none, s.overdue]);
  await expect('checklistAssignee NOT IN (currentUser())', [s.done, s.none, s.overdue]);
  await expect('checklistAssignee IS EMPTY', [s.done, s.none]);
  await expect('checklistAssignee IS NOT EMPTY AND project = SHIP', [s.open, s.overdue]);
  await expect('checklistAssignee = "Оператор Гобеленов"', [s.foreign], f.admin);

  await expect('checklistDue < now()', [s.overdue]);
  await expect('checklistDue > startOfDay()', [s.open]);
  await expect('checklistDue <= 7d', [s.open, s.overdue]);
  await expect('checklistDue >= -7d AND checklistDue < -1d', [s.overdue]);
  await expect('checklistDue = ' + new Date(Date.now() + 3 * day).toISOString().slice(0, 10), [s.open]);
  await expect('checklistDue IS NOT EMPTY', [s.open, s.overdue]);
  await expect('checklistDue IS EMPTY', [s.done, s.none]);

  await expect('checklistProgress >= 50', [s.open, s.done]);
  await expect('checklistProgress = 0', [s.overdue]);
  await expect('checklistProgress IS EMPTY', [s.none]);
  assert.deepEqual(await keys(f, f.member, 'checklist IS NOT EMPTY ORDER BY checklistProgress DESC'), [s.done, s.open, s.overdue].map(({key}) => key));
  assert.deepEqual(await keys(f, f.member, 'checklist IS NOT EMPTY ORDER BY checklistProgress ASC'), [s.overdue, s.open, s.done].map(({key}) => key));

  for (const q of ['checklist = open', 'checklist = none OR checklist = done', 'checklistAssignee IS NOT EMPTY ORDER BY checklistDue']) {
    const walked: string[] = [];
    let cursor: string | null = null;
    do {
      const params = new URLSearchParams({q, limit: '1'});
      if (cursor) params.set('cursor', cursor);
      const page: {items: {key: string}[]; count: number; nextCursor: string | null} =
        await response(await f.request(f.member, '/query/search?' + params), 200);
      assert.equal(page.count, 2, q);
      walked.push(...page.items.map(({key}) => key));
      cursor = page.nextCursor;
    } while (cursor);
    assert.equal(new Set(walked).size, 2, q);
  }
  const count = await response<{count: number}>(await f.request(f.member, '/query/count?' + new URLSearchParams({q: 'checklist = open'})), 200);
  assert.equal(count.count, 2);
  await response(await f.request(f.admin, '/issues/' + s.open.key + '/checklist/seal', 'PUT', {state: 'DONE'}), 200);
  await expect('checklist = done', [s.open, s.done]);
  await expect('checklistAssignee = currentUser()', []);
});

test('checklist fields reject malformed values and never reveal people outside visible projects', async t => {
  const f = await issueFixture(t);
  await seed(f);
  for (const q of [
    'checklist = maybe', 'checklist ~ "open"', 'checklist > open', 'checklist WAS open', 'checklist = currentUser()',
    'checklistAssignee = "Никто Такой"', 'checklistAssignee = "Оператор Гобеленов"', 'checklistAssignee = ' + f.outsider.id,
    'checklistAssignee = currentUser(1)', 'checklistAssignee ~ "Карандашей"', 'checklistAssignee > currentUser()',
    'checklistDue = "вчера"', 'checklistDue ~ "2026"', 'checklistDue = 2026-02-30', 'checklistDue IN (now())',
    'checklistProgress = много', 'checklistProgress = 101', 'checklistProgress = -1', 'checklistProgress ~ "1"',
    'ORDER BY checklist', 'ORDER BY checklistAssignee',
  ]) await rejected(await f.request(f.member, '/query/search?' + new URLSearchParams({q})), 400, 'TQL_INVALID');

  const suggestions = async (person: IssueTestUser, field: string, prefix = '') => response<{values: string[]; options?: {value: string; label: string}[]}>(
    await f.request(person, '/query/suggestions?' + new URLSearchParams({field, prefix})), 200);
  assert.deepEqual((await suggestions(f.member, 'checklist')).values, ['done', 'none', 'open']);
  assert.deepEqual((await suggestions(f.member, 'checklist', 'o')).values, ['open']);
  assert.deepEqual((await suggestions(f.member, 'checklistAssignee')).values, ['Ведущий Карандашей', 'Единый Переплётчик']);
  assert.deepEqual((await suggestions(f.member, 'checklistAssignee', 'олег')).values, []);
  assert.deepEqual((await suggestions(f.admin, 'checklistAssignee')).values, ['Ведущий Карандашей', 'Единый Переплётчик', 'Оператор Гобеленов']);
  const catalog = await response<{fields: {name: string; operators: string[]}[]}>(await f.request(f.member, '/query/suggestions'), 200);
  const fields = new Map(catalog.fields.map(({name, operators}) => [name, operators]));
  assert.deepEqual(fields.get('checklist'), ['=', '!=', 'IN', 'NOT IN', 'IS EMPTY', 'IS NOT EMPTY']);
  assert.ok(fields.get('checklistDue')?.includes('<='));
  assert.ok(fields.get('checklistProgress')?.includes('>='));
  await rejected(await f.request(f.outsider, '/query/search?' + new URLSearchParams({q: 'checklistAssignee = "Ведущий Карандашей"'})), 400, 'TQL_INVALID');
});

test('guest checklist assignee operands and suggestions follow the guest project roster', async t => {
  const f = await issueFixture(t);
  const elsewhere = await f.project('WEST');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, f.outsider.id]);
  const {key} = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Передача смены', description: doc(checklist(task('handover', 'TODO', mention(f.viewer.id), mention(f.outsider.id)))),
  }), 201);
  await f.db.pool.query('INSERT INTO policy_guests(user_id,project_id) VALUES($1,$2),($3,$4)',
    [f.member.id, f.main.id, f.outsider.id, elsewhere.id]);
  const path = '/query/search?' + new URLSearchParams({q: 'checklistAssignee = ' + f.outsider.id});
  await rejected(await f.request(f.member, path), 400, 'TQL_INVALID');
  assert.deepEqual(await keys(f, f.member, 'checklistAssignee = ' + f.viewer.id), [key]);
  const options = await response<{options: {value:string}[]}>(await f.request(f.member,
    '/query/suggestions?field=checklistAssignee'), 200);
  assert.deepEqual(options.options.map(option => option.value), [f.viewer.id]);
});

test('a delegated checklist currentUser operand stays bound to the actor when checking the owner', async t => {
  const f = await issueFixture(t);
  const {id} = await response<Issue>(await f.request(f.admin,f.list,'POST',{
    title:'Проверка перед отправкой', description:doc(checklist(task('stow','TODO',mention(f.member.id)))),
  }),201);
  const actor=(id:string)=>({id,sysadmin:false,sessionId:''});
  const found=await f.db.transaction(tx=>f.app.get(QueryService).matchingIssues(tx.client,actor(f.member.id),
    'checklistAssignee = currentUser()',[f.main.id],null,10,actor(f.admin.id)));
  assert.deepEqual(found,[id]);
});
