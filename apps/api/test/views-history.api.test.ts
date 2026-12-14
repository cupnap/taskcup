import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, Page, QueryIssue} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

test('recent issue history batches foreground reads and respects current visibility', async t => {
  const f = await issueFixture(t);
  const create = async (title: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201);
  const opened = await create('Проверить отгрузку габаритного оборудования');
  const unopened = await create('Сверить реквизиты накладной');
  const search = (actor: IssueTestUser, q: string) => f.request(actor, '/query/search?' + new URLSearchParams({q}));
  const keys = async (actor: IssueTestUser, q: string) =>
    (await response<{items: Issue[]}>(await search(actor, q), 200)).items.map(issue => issue.key);
  const viaCloud = 'key IN workItemHistory() ORDER BY lastViewed DESC';
  const viaLegacy = 'key IN issueHistory() ORDER BY lastViewed DESC';
  assert.deepEqual(await keys(f.viewer, viaCloud), []);
  const path = '/issues/' + opened.key;
  await rejected(await f.request(f.outsider, path), 404, 'NOT_FOUND');
  await response(await fetch(f.base + '/issues/' + unopened.key, {
    headers: {cookie: f.viewer.cookie, 'x-taskcup-background': '1'},
  }), 200);
  const writer = await f.db.pool.connect();
  try {
    await writer.query('BEGIN');
    await writer.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE', [opened.id]);
    await Promise.all(Array.from({length: 6}, async () => response(await f.request(f.viewer, path), 200)));
    await new Promise(resolve => setTimeout(resolve, 350));
  } finally {
    await writer.query('ROLLBACK');
    writer.release();
  }
  for (let attempt = 0; attempt < 60; attempt++) {
    if ((await keys(f.viewer, viaCloud)).length) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.deepEqual(await keys(f.viewer, viaCloud), [opened.key]);
  assert.deepEqual(await keys(f.viewer, viaLegacy), [opened.key]);
  const recent = await response<{items: {id: string; visitedAt: string}[]}>(
    await f.request(f.viewer, '/views/recent-issues?limit=1'), 200);
  assert.deepEqual(recent.items.map(({id}) => id), [opened.id]);
  assert.ok(Number.isFinite(Date.parse(recent.items[0]!.visitedAt)));
  assert.deepEqual(await keys(f.viewer, 'key NOT IN issueHistory()'), [unopened.key]);
  assert.deepEqual(await keys(f.admin, viaCloud), []);
  const count = await f.db.pool.query('SELECT issue_id FROM query_issue_views WHERE user_id=$1', [f.viewer.id]);
  assert.deepEqual(count.rows, [{issue_id: opened.id}]);
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только руководитель', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, path + '/security', 'PUT', {levelId: level.id}), 204);
  assert.deepEqual(await keys(f.viewer, viaCloud), []);
  assert.deepEqual(await keys(f.viewer, 'lastViewed IS NOT EMPTY'), []);
  assert.deepEqual(await response(await f.request(f.viewer, '/views/recent-issues'), 200), {items: [], nextCursor: null});
  await rejected(await search(f.viewer, 'key IN issueHistory("лишний аргумент")'), 400, 'TQL_INVALID');
});

test('lastViewed pages keep history exclusions, tie order and unseen issues', async t => {
  const f = await issueFixture(t);
  const sample = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Сверить последний рейс'}), 201);
  const {rows: traces} = await f.db.pool.query<{id: string; number: number}>(`
    INSERT INTO issues(project_id,number,type_id,status_id,priority_id,author_id,title)
    SELECT i.project_id,n,i.type_id,i.status_id,i.priority_id,i.author_id,'Проверить накладную рейса ' || n
    FROM issues i CROSS JOIN generate_series(2,59) n WHERE i.id=$1
    RETURNING id,number`, [sample.id]);
  await f.db.pool.query(`INSERT INTO query_issue_views(user_id,issue_id,viewed_at)
    SELECT $1,id,CASE WHEN number<=3 THEN TIMESTAMPTZ '2026-10-10T12:00:00Z'
      ELSE TIMESTAMPTZ '2026-10-11T12:00:00Z' + number*interval '1 minute' END
    FROM issues WHERE project_id=$2 AND number BETWEEN 2 AND 56`, [f.viewer.id, f.main.id]);
  const {id: restricted} = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Ведомость только для руководителя', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/SHIP-56/security', 'PUT', {levelId: restricted}), 204);
  const ordered = (numbers: number[]) => traces.filter(row => numbers.includes(row.number))
    .sort((left, right) => right.id.localeCompare(left.id)).map(({number}) => 'SHIP-' + number);
  const unseen = [...traces.filter(row => row.number >= 57), sample].sort((left, right) => right.id.localeCompare(left.id))
    .map(({number}) => 'SHIP-' + number);
  const expected = ['SHIP-5', 'SHIP-4', ...ordered([2, 3]), ...unseen];
  const q = 'project = SHIP AND key NOT IN issueHistory() ORDER BY lastViewed DESC';
  const actual: string[] = [];
  let cursor: string | null = null;
  for (let index = 0; index < expected.length; index += 2) {
    const params: URLSearchParams = new URLSearchParams({q, limit: '2', ...(cursor ? {cursor} : {})});
    const page: Page<QueryIssue> & {count: number} = await response(
      await f.request(f.viewer, '/query/search?' + params), 200);
    assert.equal(page.count, expected.length);
    actual.push(...page.items.map(({key}) => key));
    cursor = page.nextCursor;
  }
  assert.equal(cursor, null);
  assert.deepEqual(actual, expected);
  const short = await response<Page<QueryIssue>>(await f.request(f.viewer,
    '/query/search?' + new URLSearchParams({q, limit: '10'})), 200);
  assert.deepEqual(short.items.map(({key}) => key), expected);
  assert.equal(short.nextCursor, null);
});
