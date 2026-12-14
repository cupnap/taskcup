import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, IssueActivityItem, IssueHistory, Page, Sprint } from '@taskcup/shared';
import * as issues from '../src/modules/issues';
import { receivingPoints } from './fixtures/issue-extension';
import { issueFixture, response } from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;

async function addHistory(f: Fixture, issueId: string, field: string, before: unknown, after: unknown, actorId = f.admin.id) {
  await f.db.pool.query(
    'INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)',
    [issueId, actorId, field, JSON.stringify(before), JSON.stringify(after)],
  );
}

async function readable(f: Fixture, key: string) {
  const route = '/issues/' + key;
  const {items: history} = await response<Page<IssueHistory>>(await f.request(f.viewer, route + '/history?limit=100'), 200);
  const {items: activity} = await response<Page<IssueActivityItem>>(await f.request(f.viewer, route + '/activity?limit=100'), 200);
  assert.deepEqual(activity.flatMap((item) => item.kind === 'history' ? [item.history] : []), history);
  return history;
}

async function customField(f: Fixture, name: string, kind: string, options: {id: string; name: string}[] = []) {
  const {rows: [row]} = await f.db.pool.query<{id: string}>(
    `INSERT INTO customfield_definitions(name,kind,owner_project_id,options) VALUES($1,$2,$3,$4) RETURNING id`,
    [name, kind, f.main.id, JSON.stringify(options)],
  );
  return row!.id;
}

async function issueEvents(f: Fixture, issueId: string) {
  const {rows} = await f.db.pool.query<{fields: string[]}>(
    "SELECT payload->'fields' AS fields FROM outbox_events WHERE type='issue.updated' AND payload->>'issueId'=$1 ORDER BY position",
    [issueId],
  );
  return rows.map(({fields}) => fields);
}

async function historyCount(f: Fixture, issueId: string) {
  const {rows: [row]} = await f.db.pool.query<{count: number}>(
    'SELECT count(*)::int AS count FROM issue_history WHERE issue_id=$1', [issueId],
  );
  return row!.count;
}

test('a throwing extension formatter keeps history and activity readable with raw values', async (t) => {
  const f = await issueFixture(t);
  await f.db.pool.query('CREATE TABLE receiving_points(issue_id uuid PRIMARY KEY REFERENCES issues, points int)');
  t.after(issues.registerIssueExtension({
    ...receivingPoints,
    history: {
      labelKey: 'receiving.field.points',
      async format(values: readonly unknown[]) {
        if (values.some((value) => typeof value === 'string')) throw new TypeError('Stale value after a field type change');
        return values.map((value) => typeof value === 'number' ? value + ' SP' : null);
      },
    },
  }));
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Пересчитать оценку приёмки после смены типа поля', extensions: {points: 3},
  }), 201);
  await response<Issue>(await f.request(f.admin, '/issues/' + issue.key, 'PATCH', {extensions: {points: 8}}), 200);
  await addHistory(f, issue.id, 'points', 'три с половиной', 3);

  const history = (await readable(f, issue.key)).filter(({field}) => field === 'points');
  assert.deepEqual(history.map(({display}) => display), [
    {labelKey: 'receiving.field.points', beforeText: 'три с половиной', afterText: '3 SP'},
    {labelKey: 'receiving.field.points', beforeText: '3 SP', afterText: '8 SP'},
  ]);
});

test('custom field history shows raw snapshots that no longer parse and names of retired options', async (t) => {
  const f = await issueFixture(t);
  const north = {id: randomUUID(), name: 'Северный склад'};
  const retired = randomUUID();
  const warehouse = await customField(f, 'Склад отгрузки', 'select', [north]);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Перенести отгрузку на другой склад'}), 201);
  const field = 'customFields.' + warehouse;
  const snapshot = (value: unknown, displayValue?: string) =>
    JSON.stringify([{id: warehouse, name: 'Склад отгрузки', kind: 'select', value, ...(displayValue && {displayValue})}]);
  await addHistory(f, issue.id, field, 'Южный склад (старый текст)', snapshot(north.id));
  await addHistory(f, issue.id, field, snapshot(north.id), '{"value":"не массив"}');
  await addHistory(f, issue.id, field, snapshot(retired, 'Удалённый склад'), snapshot(null));

  const history = await readable(f, issue.key);
  assert.deepEqual(history.map(({display}) => display), [
    {labelKey: 'customfields.fields', fieldName: 'Склад отгрузки', beforeText: 'Удалённый склад', afterText: null},
    {labelKey: 'customfields.fields', fieldName: 'Склад отгрузки', beforeText: 'Северный склад', afterText: '{"value":"не массив"}'},
    {labelKey: 'customfields.fields', fieldName: 'Склад отгрузки', beforeText: 'Южный склад (старый текст)', afterText: 'Северный склад'},
  ]);
});

test('a page of custom field history resolves people and fields with one query each', async (t) => {
  const f = await issueFixture(t);
  const people = await Promise.all(Array.from({length: 12}, (_, i) => f.user('Сотрудник склада №' + (i + 1))));
  const owner = await customField(f, 'Ответственный за приёмку', 'user');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Принять ночную поставку'}), 201);
  const snapshot = (person: {id: string}) =>
    JSON.stringify([{id: owner, name: 'Ответственный за приёмку', kind: 'user', value: person.id}]);
  await f.db.pool.query(
    `INSERT INTO issue_history(issue_id,actor_id,field,old_value,new_value,created_at)
     SELECT $1,$2,$3,to_jsonb(a.value),to_jsonb(b.value),now()-n*interval '1 second'
     FROM generate_series(1,500) n
     CROSS JOIN LATERAL (SELECT $4::text[] AS people) p
     CROSS JOIN LATERAL (SELECT p.people[1+n%cardinality(p.people)] AS value) a
     CROSS JOIN LATERAL (SELECT p.people[1+(n+1)%cardinality(p.people)] AS value) b`,
    [issue.id, f.admin.id, 'customFields.' + owner, people.map(snapshot)],
  );
  const query = t.mock.method(f.db.pool, 'query');
  const history = await readable(f, issue.key);
  const lookups = (pattern: RegExp) => query.mock.calls.filter(({arguments: [sql]}) =>
    pattern.test(typeof sql === 'string' ? sql : (sql as {text: string}).text)).length;
  assert.equal(history.length, 100);
  assert.ok(history.every(({display}) =>
    display?.fieldName === 'Ответственный за приёмку' && display.beforeText?.startsWith('Сотрудник склада №')));
  assert.equal(lookups(/FROM users WHERE id=ANY/), 2, 'one user lookup per history and activity request');
  assert.equal(lookups(/SELECT f\.id,f\.kind,f\.options FROM issues i/), 2, 'one field lookup per history and activity request');
});

test('story points, custom fields and sprint moves publish issue.updated and move updatedAt only on real changes', async (t) => {
  const f = await issueFixture(t);
  const route = (issue: Issue) => '/issues/' + issue.key;
  const read = async (issue: Issue) => response<Issue>(await f.request(f.member, route(issue)), 200);
  const patch = async (issue: Issue, extensions: Record<string, unknown>) =>
    response<Issue>(await f.request(f.member, route(issue), 'PATCH', {extensions}), 200);
  const contract = await customField(f, 'Номер договора поставки', 'text');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать график поставки на декабрь', extensions: {storyPoints: 3, customFields: {[contract]: 'ДП-2026/118'}},
  }), 201);

  const estimated = await patch(issue, {storyPoints: 5});
  assert.ok(estimated.updatedAt > issue.updatedAt);
  const renamed = await patch(issue, {customFields: {[contract]: 'ДП-2026/119 (доп. соглашение)'}});
  assert.ok(renamed.updatedAt > estimated.updatedAt);
  assert.deepEqual(await issueEvents(f, issue.id), [['storyPoints'], ['customFields.' + contract]]);
  const recorded = await historyCount(f, issue.id);

  const unchanged = await patch(issue, {storyPoints: 5, customFields: {[contract]: 'ДП-2026/119 (доп. соглашение)'}});
  assert.equal(unchanged.updatedAt, renamed.updatedAt);
  assert.equal(await historyCount(f, issue.id), recorded);
  assert.equal((await issueEvents(f, issue.id)).length, 2);

  const {rows: [board]} = await f.db.pool.query<{id: string; version: number}>(
    'SELECT id,version FROM boards WHERE project_id=$1', [f.main.id],
  );
  const sprint = await response<Sprint>(await f.request(f.member, '/boards/' + board!.id + '/sprints', 'POST', {
    name: 'Декабрьские поставки', goal: '', startDate: '2026-12-01', endDate: '2026-12-15',
  }), 201);
  const move = async (sprintId: string | null) => response(await f.request(f.member, '/boards/' + board!.id + '/move', 'POST', {
    version: board!.version, issueIds: [issue.id], sprintId,
  }), 200);
  await move(sprint.id);
  const planned = await read(issue);
  assert.ok(planned.updatedAt > renamed.updatedAt);
  assert.ok((await issueEvents(f, issue.id)).at(-1)?.includes('sprint'));
  const events = (await issueEvents(f, issue.id)).length;

  await move(sprint.id);
  assert.equal((await read(issue)).updatedAt, planned.updatedAt);
  assert.ok((await issueEvents(f, issue.id)).slice(events).every((fields) => !fields.includes('sprint')));
});

test('history and activity show the custom field name and the previous and new values', async (t) => {
  const f = await issueFixture(t);
  const field = await customField(f, 'Акт приёмки', 'textarea');
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить документы о приёмке'}), 201);
  const value = 'Акт №118/26 — ' + 'поставка согласована с комиссией '.repeat(20).trim();
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[field]: value}}}), 200);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {extensions: {customFields: {[field]: null}}}), 200);
  const history = await readable(f, issue.key);
  assert.deepEqual(history.map(({display}) => display), [
    {labelKey: 'customfields.fields', fieldName: 'Акт приёмки', beforeText: value, afterText: null},
    {labelKey: 'customfields.fields', fieldName: 'Акт приёмки', beforeText: null, afterText: value},
  ]);
});

test('malformed historical references remain hidden in scoped and aggregate field changes', async t => {
  const f = await issueFixture(t);
  const projectField = await customField(f, 'Проект назначения', 'project');
  const issue = await response<Issue>(await f.request(f.member,f.list,'POST',{title:'Погрузка контейнеров'}),201);
  const secret = 'Склад особого хранения';
  await addHistory(f,issue.id,'customFields.'+projectField,secret,'{"label":"Скрытый склад"}');
  await addHistory(f,issue.id,'customFields',secret,'{"group":"Закрытая группа"}');
  assert.deepEqual((await readable(f,issue.key)).filter(row => row.field.startsWith('customFields')),[]);
});
