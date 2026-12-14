import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import type {Page, QueryIssue} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

const root = '/query/jql';
const docs = 'developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issue-search/#api-rest-api-3-jql-match-post';
type Issue = {id: string; key: string};
type Filter = {id: string; ownerId: string; q: string; canEdit: boolean};
type Match = {matches: {matchedIssues: string[]; errors: string[]}[]};
const search = (q: string) => '/query/search?' + new URLSearchParams({q});

test('JQL match returns per-query matched visible issues and errors (' + docs + ')', async t => {
  const f = await issueFixture(t);
  const hiddenProject = await f.project('COLD', f.outsider);
  const labelled = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Температурный журнал рейса 472', labels: ['холод']}), 201);
  const plain = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Накладная склада'}), 201);
  const hidden = await response<Issue>(await f.request(f.outsider, '/projects/' + hiddenProject.id + '/issues', 'POST', {title: 'Закрытая накладная'}), 201);
  const body = {
    issueIds: [labelled.id, plain.id, hidden.id, randomUUID()],
    jqls: ['labels = холод', 'project = SHIP', 'неверный запрос', 'summary ~ "накладная" ORDER BY created DESC', 'project = COLD'],
  };
  const result = await response<Match>(await f.request(f.viewer, root + '/match', 'POST', body), 200);
  assert.equal(result.matches.length, body.jqls.length);
  assert.deepEqual(result.matches.map(({matchedIssues}) => [...matchedIssues].sort()), [
    [labelled.id], [labelled.id, plain.id].sort(), [], [plain.id], [],
  ]);
  assert.deepEqual(result.matches.map(({errors}) => errors.length), [0, 0, 1, 0, 0]);
  assert.ok(!JSON.stringify(result).includes(hidden.id));
  const owner = await response<Match>(await f.request(f.outsider, root + '/match', 'POST', {issueIds: [hidden.id, plain.id], jqls: ['project = COLD']}), 200);
  assert.deepEqual(owner.matches[0]?.matchedIssues, [hidden.id]);
  await rejected(await f.request(f.viewer, root + '/match', 'POST', {issueIds: ['не-идентификатор'], jqls: ['project = SHIP']}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, root + '/match', 'POST', {issueIds: [plain.id], jqls: []}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, root + '/match', 'POST', {issueIds: [plain.id], jqls: [false]}), 400, 'INVALID_INPUT');
  const empty = await response<Match>(await f.request(f.viewer, root + '/match', 'POST', {issueIds: [], jqls: ['project = SHIP']}), 200);
  assert.deepEqual(empty.matches, [{matchedIssues: [], errors: []}]);
  const spec = await response<{paths: Record<string, Record<string, {requestBody: object; 'x-token-scopes': string[]}>>}>(await fetch(f.base + '/openapi.json'), 200);
  assert.ok(spec.paths[root + '/match']?.post?.requestBody);
  assert.ok(spec.paths[root + '/match']?.post?.['x-token-scopes'].includes('read'));
});

test('JQL match shares the four-slot TQL queue and answers TQL_BUSY after the deadline', async t => {
  const previous = process.env.QUERY_WAIT_TIMEOUT_MS;
  process.env.QUERY_WAIT_TIMEOUT_MS = '350';
  t.after(() => {if (previous === undefined) delete process.env.QUERY_WAIT_TIMEOUT_MS; else process.env.QUERY_WAIT_TIMEOUT_MS = previous;});
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Температурный журнал'}), 201);
  const locker = await f.db.pool.connect();
  const match = (actor: IssueTestUser) => f.request(actor, root + '/match', 'POST', {issueIds: [issue.id], jqls: ['project = SHIP']});
  try {
    await locker.query('BEGIN');
    for (let slot = 1; slot <= 4; slot++)
      await locker.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['taskcup:tql:' + slot + ':' + f.viewer.id]);
    const started = performance.now();
    const pending = match(f.viewer);
    assert.deepEqual((await response<Match>(await match(f.member), 200)).matches[0]?.matchedIssues, [issue.id]);
    const busy = await pending;
    await rejected(busy, 429, 'TQL_BUSY');
    assert.ok(performance.now() - started >= 340);
    await locker.query('ROLLBACK');
    assert.deepEqual((await response<Match>(await match(f.viewer), 200)).matches[0]?.matchedIssues, [issue.id]);
  } finally {
    await locker.query('ROLLBACK');
    locker.release();
  }
});

test('JQL filter references resolve in parse and search, and sanitize replaces them with ids', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const cargo = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Накладная', labels: ['груз']}), 201);
  const other = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Журнал'}), 201);
  const name = 'Рейсы перед сменой';
  const privateFilter = await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {name, q: 'labels = груз ORDER BY created DESC'}), 201);
  const sharedName = 'Общая сводка склада';
  const shared = await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: sharedName, q: 'project = SHIP', share: {kind: 'project', id: f.main.id},
  }), 201);
  const keys = async (actor: IssueTestUser, q: string) =>
    (await response<{items: Issue[]}>(await f.request(actor, search(q)), 200)).items.map(({key}) => key).sort();
  assert.deepEqual(await keys(f.admin, 'filter = ' + JSON.stringify(name)), [cargo.key]);
  assert.deepEqual(await keys(f.admin, 'filter = ' + privateFilter.id + ' ORDER BY updated DESC'), [cargo.key]);
  assert.deepEqual(await keys(f.admin, 'filter != "' + name + '"'), [other.key]);
  assert.deepEqual(await keys(f.admin, 'filter IN ("' + name + '", "' + sharedName + '") AND summary ~ "журнал"'), [other.key]);
  assert.deepEqual(await keys(f.viewer, 'filter = "' + sharedName + '"'), [cargo.key, other.key].sort());
  const parse = async (actor: IssueTestUser, ...queries: string[]) =>
    (await response<{queries: {structure?: unknown; errors?: string[]}[]}>(await f.request(actor, root + '/parse', 'POST', {queries}), 200)).queries;
  const owned = await parse(f.admin, 'filter = ' + JSON.stringify(name), 'filter = "' + sharedName + '"');
  assert.ok(owned.every(entry => entry.structure && !entry.errors));
  const foreign = await parse(f.viewer, 'filter = ' + JSON.stringify(name), 'filter = ' + privateFilter.id, 'filter = "Несуществующий"');
  assert.ok(foreign.every(entry => entry.errors?.length === 1 && !entry.structure));
  assert.deepEqual(foreign[0]?.errors, foreign[2]?.errors?.map(message => message.replace('Несуществующий', name)));
  await rejected(await f.request(f.viewer, search('filter = ' + JSON.stringify(name))), 400, 'TQL_INVALID');
  await rejected(await f.request(f.admin, search('filter > "' + name + '"')), 400, 'TQL_INVALID');
  await response(await f.request(f.admin, '/query/filters/' + privateFilter.id, 'PATCH', {q: 'filter = ' + privateFilter.id}), 200);
  await rejected(await f.request(f.admin, search('filter = ' + privateFilter.id)), 400, 'TQL_INVALID');
  await response(await f.request(f.admin, '/query/filters/' + privateFilter.id, 'PATCH', {q: 'labels = груз'}), 200);

  const route = root + '/sanitize';
  const queries = [
    {query: 'filter = ' + JSON.stringify(name), accountId: f.viewer.id},
    {query: 'filter = "' + sharedName + '"', accountId: f.viewer.id},
    {query: 'filter IN ("' + name + '", "Несуществующий")', accountId: f.viewer.id},
    {query: 'filter = ' + shared.id, accountId: f.viewer.id},
    {query: 'filter = ' + JSON.stringify(name), accountId: f.admin.id},
  ];
  const result = await response<{queries: {sanitizedQuery?: string}[]}>(await f.request(f.admin, route, 'POST', {queries}), 200);
  assert.deepEqual(result.queries.map(({sanitizedQuery}) => sanitizedQuery), [
    'filter = ' + privateFilter.id, queries[1]!.query, 'filter IN (' + privateFilter.id + ', "Несуществующий")', queries[3]!.query, queries[4]!.query,
  ]);
});

test('default TQL order returns complete small-project items across pages', async t => {
  const f = await issueFixture(t);
  const created = [];
  for (const title of ['Накладная на доставку', 'Акт приёмки склада', 'Журнал грузов']) {
    created.push(await response<Issue & {title: string}>(await f.request(f.admin, f.list, 'POST', {title}), 201));
  }
  for (const [index, issue] of created.entries()) {
    await f.db.pool.query('UPDATE issues SET created_at=$1 WHERE id=$2',
      ['2026-09-10T12:00:0' + index + 'Z', issue.id]);
  }
  await f.db.pool.query('ANALYZE issues, issue_counters');
  const url = search('project = SHIP') + '&limit=2';
  const expected = created.reverse().map(({id, key, title}) => ({id, key, projectId: f.main.id, title, highlight: null}));
  const first = await response<Page<QueryIssue> & {count: number}>(await f.request(f.viewer, url), 200);
  assert.deepEqual(first.items, expected.slice(0, 2));
  assert.equal(first.count, 3);
  assert.ok(first.nextCursor);
  const next = await response<Page<QueryIssue> & {count: number}>(
    await f.request(f.viewer, url + '&cursor=' + encodeURIComponent(first.nextCursor)), 200);
  assert.deepEqual(next, {items: expected.slice(2), count: 3, nextCursor: null});
  const hidden = await response<Page<QueryIssue> & {count: number}>(await f.request(f.outsider, url), 200);
  assert.deepEqual(hidden, {items: [], count: 0, nextCursor: null});
});

test('JQL sanitize substitutes user ids only for a target person who cannot read the name', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const query = 'assignee = "Ведущий Карандашей" AND reporter IN ("Ведущий Карандашей", "Неизвестный")';
  const result = await response<{queries: {sanitizedQuery?: string; errors?: unknown}[]}>(await f.request(f.admin, root + '/sanitize', 'POST', {
    queries: [{query, accountId: f.outsider.id}, {query, accountId: f.viewer.id}, {query}],
  }), 200);
  assert.ok(result.queries.every(entry => !entry.errors));
  assert.deepEqual(result.queries.map(({sanitizedQuery}) => sanitizedQuery), [
    'assignee = ' + f.member.id + ' AND reporter IN (' + f.member.id + ', "Неизвестный")', query,
    'assignee = ' + f.member.id + ' AND reporter IN (' + f.member.id + ', "Неизвестный")',
  ]);
});

test('a new owner without project access renames a project-shared filter and keeps an honest canEdit', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const filter = await response<Filter>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Рейсы перед сменой', q: 'project = SHIP', share: {kind: 'project', id: f.main.id},
  }), 201);
  const url = '/query/filters/' + filter.id;
  await response(await f.request(f.admin, url + '/owner', 'PUT', {ownerId: f.outsider.id}), 204);
  const owned = await response<Filter>(await f.request(f.outsider, url + '?access=true'), 200);
  assert.equal(owned.canEdit, true);
  const renamed = await response<Filter & {name: string}>(await f.request(f.outsider, url + '?access=true', 'PATCH', {name: 'Рейсы после приёмки'}), 200);
  assert.equal(renamed.name, 'Рейсы после приёмки');
  assert.equal(renamed.canEdit, true);
  await response(await f.request(f.outsider, url, 'PATCH', {name: 'Рейсы после приёмки', share: {kind: 'project', id: f.main.id}}), 200);
  const project = await f.project('COLD', f.admin);
  await rejected(await f.request(f.outsider, url, 'PATCH', {share: {kind: 'project', id: project.id}}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, url, 'PATCH', {share: {kind: 'project', id: randomUUID()}}), 404, 'NOT_FOUND');
  await response(await f.request(f.outsider, url, 'PATCH', {share: {kind: 'private'}}), 200);
});

test('date fields accept the Jira local date-time format in the profile time zone', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Температурный журнал рейса 472'}), 201);
  await f.db.pool.query("UPDATE users SET time_zone='Europe/Athens' WHERE id=$1", [f.viewer.id]);
  await f.db.pool.query("UPDATE users SET time_zone='UTC' WHERE id=$1", [f.member.id]);
  await f.db.pool.query("UPDATE issues SET created_at='2026-11-27T22:30:00Z' WHERE id=$1", [issue.id]);
  const read = async (who: IssueTestUser, q: string) =>
    (await response<{items: Issue[]}>(await f.request(who, search(q)), 200)).items.map(({key}) => key);
  for (const field of ['created', 'statusCategoryChangedDate']) {
    assert.deepEqual(await read(f.viewer, field + ' >= "2026-11-28 00:10"'), [issue.key], field);
    assert.deepEqual(await read(f.viewer, field + ' >= "2026-11-28 00:40"'), [], field);
    assert.deepEqual(await read(f.viewer, field + ' >= "2026/11/28 00:10" AND ' + field + ' < "2026/11/28 00:31"'), [issue.key], field);
    assert.deepEqual(await read(f.member, field + ' >= "2026-11-27 22:10" AND ' + field + ' <= "2026-11-27 22:30"'), [issue.key], field);
    assert.deepEqual(await read(f.member, field + ' >= "2026-11-28 00:10"'), [], field);
  }
  for (const bad of ['2026-02-30 10:00', '2026-11-28 24:00', '2026-11-28 10:60', '2026-11-28 1:5', '2026-11-28  10:00', '0000-11-28 10:00'])
    await rejected(await f.request(f.viewer, search('created >= "' + bad + '"')), 400, 'TQL_INVALID');
});
