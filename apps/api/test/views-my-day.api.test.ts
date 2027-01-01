import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, IssueOptions, MyDay, MyDayNext} from '@taskcup/shared';
import {until} from './fixtures/webhooks';
import {issueFixture, rejected, response} from './issues-fixture';

const path = '/views/my-day';
const keys = (items: readonly {key: string}[]) => items.map(({key}) => key);

test('my day groups open work, awaited replies and personal picks without loading everything', async t => {
  const f = await issueFixture(t);
  const second = await f.project('DOCK');
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [second.id, f.member.id]);
  const create = async (project: string, data: object) =>
    response<Issue>(await f.request(f.admin, `/projects/${project}/issues`, 'POST', {assigneeId: f.member.id, ...data}), 201);
  const read = async (person = f.member) => response<MyDay>(await f.request(person, path), 200);
  const {priorities, statuses} = await response<IssueOptions>(await f.request(f.admin, f.options), 200);

  const overdue = await create(f.main.id, {title: 'Сдать отчёт', dueDate: '2020-01-10'});
  const started = await create(f.main.id, {title: 'Собрать партию'});
  const plain: Issue[] = [];
  for (let index = 0; index < 6; index++) plain.push(await create(f.main.id, {title: 'Ящик ' + index}));
  const urgent = await create(f.main.id, {title: 'Срочный груз', priorityId: priorities.find(({position}) => position === 1)!.id});
  const other = await create(second.id, {title: 'Осмотреть причал'});
  const closed = await create(f.main.id, {title: 'Закрытая'});
  await create(f.main.id, {title: 'Чужая', assigneeId: f.admin.id});
  const status = (category: string) => statuses.find(item => item.category === category)!.id;
  // The board moves the cards; the page only reads their status.
  await f.db.pool.query('UPDATE issues SET status_id=$2 WHERE id=$1', [started.id, status('in_progress')]);
  await f.db.pool.query('UPDATE issues SET status_id=$2 WHERE id=$1', [closed.id, status('done')]);
  await response(await f.request(f.member, `/issues/${started.key}/comments`, 'POST', {body: 'Начали'}), 201);

  const day = await read();
  assert.deepEqual(keys(day.today.items), [overdue.key]);
  assert.equal(day.today.items[0]!.overdue, true);
  assert.deepEqual(keys(day.started.items), [started.key]);
  assert.equal(day.started.items[0]!.lastAction?.kind, 'comment');
  assert.equal(day.started.items[0]!.idle, false);
  assert.equal(day.next.total, 8);
  assert.equal(day.next.items.length, 5);
  assert.equal(day.next.items[0]!.key, urgent.key);
  assert.ok(day.next.items[0]!.priority);
  assert.ok(keys(day.next.items.slice(0, 3)).includes(other.key), 'the first tasks come from both projects');
  assert.deepEqual(day.projects.map(({key, count}) => [key, count]), [['SHIP', 7], ['DOCK', 1]]);
  assert.deepEqual(day.waiting, []);

  const next = await response<MyDayNext>(await f.request(f.member, `${path}/next?projectId=${f.main.id}&limit=50`), 200);
  assert.deepEqual(new Set(keys(next.items)), new Set(keys([urgent, ...plain])));

  const pick = (issue: Issue, picked: boolean, person = f.member) => f.request(person, `${path}/${issue.id}`, 'PUT', {picked});
  await response(await pick(plain[0]!, true), 204);
  await response(await pick(plain[0]!, true), 204);
  assert.deepEqual(keys((await read()).today.items), [overdue.key, plain[0]!.key]);
  await rejected(await pick(plain[0]!, true, f.outsider), 404, 'NOT_FOUND');
  await response(await pick(plain[0]!, false), 204);
  assert.deepEqual(keys((await read()).today.items), [overdue.key]);

  const say = async (issue: Issue, body: string, person = f.admin) =>
    response<{id: string}>(await f.request(person, `/issues/${issue.key}/comments`, 'POST', {body}), 201);
  const question = await say(other, 'Какой **причал** осматривать?');
  const waiting = (await read()).waiting;
  assert.deepEqual(waiting.map(({issue, commentId, excerpt}) => [issue.key, commentId, excerpt]),
    [[other.key, question.id, 'Какой причал осматривать?']]);
  await say(other, 'Второй', f.member);
  assert.deepEqual((await read()).waiting, []);

  const foreign = await create(f.main.id, {title: 'Погрузка', assigneeId: f.admin.id});
  await say(foreign, `@[${f.member.id}] проверьте вес`);
  const mentioned = await until(async () => {
    const [item] = (await read()).waiting;
    return item;
  }, 'the mention reaches my day');
  assert.deepEqual([mentioned.issue.key, mentioned.mentioned], [foreign.key, true]);
  assert.ok(!mentioned.excerpt?.includes(f.member.id));

  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.member.id]);
  const left = await read();
  assert.ok([...left.today.items, ...left.started.items, ...left.next.items].every(({project}) => project.id === second.id));
  assert.deepEqual(left.waiting, []);
});

test('my day survives pairs of events that hide or reorder work', async t => {
  const f = await issueFixture(t);
  const read = async () => response<MyDay>(await f.request(f.member, path), 200);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const started = options.statuses.find(item => item.category === 'in_progress')!.id;
  const create = async (title: string, data: object = {}) =>
    response<Issue>(await f.request(f.admin, `/projects/${f.main.id}/issues`, 'POST', {title, assigneeId: f.member.id, ...data}), 201);
  const age = (ids: string[], days: number) =>
    f.db.pool.query("UPDATE issues SET updated_at=now()-$2*interval '1 day' WHERE id=ANY($1::uuid[])", [ids, days]);
  const say = async (issue: Issue, body: string, person = f.admin) =>
    response<{id: string}>(await f.request(person, `/issues/${issue.key}/comments`, 'POST', {body}), 201);

  const bulk = async (title: string, count: number, statusId: string, dueDate: string | null) => {
    const sample = await create(title);
    const {rows} = await f.db.pool.query<{id: string}>(`INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id,creator_id,assignee_id,due_date)
      SELECT project_id,number+1000*$4::int+n,type_id,$2,priority_id,title,author_id,creator_id,assignee_id,$3::date FROM issues CROSS JOIN generate_series(1,$5::int) n
      WHERE id=$1 RETURNING id`, [sample.id, statusId, dueDate, dueDate ? 1 : 2, count]);
    await f.db.pool.query('DELETE FROM issues WHERE id=$1', [sample.id]);
    return rows.map(({id}) => id);
  };

  await bulk('Просроченный груз', 20, options.statuses.find(item => item.category === 'todo')!.id, '2020-01-10');
  const undated = await create('Выбранная без срока');
  await response(await f.request(f.member, `${path}/${undated.id}`, 'PUT', {picked: true}), 204);
  const today = (await read()).today;
  assert.equal(today.total, 21);
  assert.ok(keys(today.items).includes(undated.key), 'a picked task stays visible and removable behind twenty overdue ones');

  await age(await bulk('Давно начатая', 20, started, null), 8);
  const revived = await create('Вернулись сегодня');
  await f.db.pool.query('UPDATE issues SET status_id=$2 WHERE id=$1', [revived.id, started]);
  await say(revived, 'Продолжаю', f.member);
  await age([revived.id], 40);
  const resumed = (await read()).started;
  assert.deepEqual([resumed.items[0]!.key, resumed.items[0]!.idle, resumed.total, resumed.idle], [revived.key, false, 21, 20]);

  const quiet = await create('Тихая задача');
  await age([quiet.id], 40);
  await f.db.pool.query("UPDATE issue_history SET created_at=now()-interval '40 days' WHERE issue_id=$1", [quiet.id]);
  await say(quiet, 'Она ещё нужна?');
  assert.deepEqual((await read()).waiting.map(({issue}) => issue.key), [quiet.key]);

  const mirrored = await say(quiet, 'Сообщение извне', f.member);
  await f.db.pool.query(`UPDATE issue_comments SET external_author='{"name":"Внешний кладовщик"}' WHERE id=$1`, [mirrored.id]);
  assert.deepEqual((await read()).waiting.map(({author, commentId}) => [author, commentId]), [['Внешний кладовщик', mirrored.id]]);
  await say(quiet, 'Да, нужна', f.member);
  assert.deepEqual((await read()).waiting, []);

  const foreign = await create('Чужая погрузка', {assigneeId: f.admin.id});
  const edited = await say(foreign, 'Проверьте вес');
  await say(foreign, 'Смотрю', f.member);
  await response(await f.request(f.admin, `/issues/${foreign.key}/comments/${edited.id}`, 'PATCH', {version: 1, body: `@[${f.member.id}] проверьте вес`}), 200);
  const mention = await until(async () => (await read()).waiting[0], 'a mention added by an edit reaches my day');
  assert.deepEqual([mention.issue.key, mention.commentId], [foreign.key, edited.id]);
  await f.db.pool.query(`WITH added AS (INSERT INTO notifications(user_id,issue_id,actor_id,first_event_at,last_event_at)
    SELECT $1,$2,$3,now(),now()+n*interval '1 second' FROM generate_series(1,150) n RETURNING id) SELECT count(*) FROM added`, [f.member.id, undated.id, f.admin.id]);
  assert.equal((await read()).waiting[0]?.issue.key, foreign.key, 'other notifications do not crowd the mention out');
});
