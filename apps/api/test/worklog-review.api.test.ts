import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Issue, Page, QueryIssue} from '@taskcup/shared';
import {issueFixture, response} from './issues-fixture';

type Worklog = {id: string; seconds: number};
const start = '2026-11-23T08:30:00.000Z';
const log = (seconds: unknown, extra: Record<string, unknown> = {}) => ({startedAt: start, seconds, comment: 'Сверка накладных', ...extra});

test('concurrent adds and edits keep remaining = original - spent', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Гонка', extensions: {originalEstimate: '100h'}}), 201);
  const path = '/issues/' + issue.key + '/worklogs';
  const base = await response<Worklog>(await f.request(f.member, path, 'POST', log(3600)), 201);
  const results = await Promise.all([
    ...Array.from({length: 30}, (_, i) => f.request(i % 2 ? f.member : f.admin, path, 'POST', log(600))),
    ...Array.from({length: 10}, (_, i) => f.request(f.member, path + '/' + base.id, 'PATCH', {seconds: 3600 + (i + 1) * 60})),
    f.request(f.admin, '/issues/' + issue.key, 'PATCH', {extensions: {originalEstimate: '120h'}}),
  ]);
  const statuses = results.map(r => r.status);
  t.diagnostic('statuses ' + JSON.stringify(statuses.reduce<Record<number, number>>((a, s) => (a[s] = (a[s] ?? 0) + 1, a), {})));
  assert.ok(statuses.every(status => status === 200 || status === 201));
  const card = await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200);
  const {rows: [sum]} = await f.db.pool.query<{s: number}>('SELECT sum(seconds)::int s FROM worklog_entries WHERE issue_id=$1', [issue.id]);
  t.diagnostic(`P1 original=${card.extensions?.originalEstimate} remaining=${card.extensions?.remainingEstimate} spent=${card.extensions?.timeSpent} dbsum=${sum!.s}`);
  assert.equal(card.extensions?.remainingEstimate, 360000 - sum!.s);
});

test('restricted worklog entries preserve totals and remaining estimates', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Закрытое время', extensions: {originalEstimate: '1d'}}), 201);
  const path = '/issues/' + issue.key + '/worklogs';
  const restricted = await response<Worklog>(await f.request(f.member, path, 'POST',
    log(7200, {comment: 'секретный разбор', visibility: {kind: 'role', id: 'member'}})), 201);
  const as = async (u: typeof f.member) => (await response<Issue>(await f.request(u, '/issues/' + issue.key), 200)).extensions;
  for (const actor of [f.member, f.viewer, f.admin]) {
    const fields = await as(actor);
    assert.equal(fields?.timeSpent, 7200);
    assert.equal(fields?.remainingEstimate, 21600);
    assert.equal(fields?.aggregateTimeSpent, 7200);
    assert.equal(fields?.workRatio, 25);
  }
  const search = async (actor: typeof f.member, q: string) => response<Page<QueryIssue>>(await f.request(actor,
    '/query/search?' + new URLSearchParams({q, columns: 'timeSpent,worklogComment,worklogAuthor,worklogDate'})), 200);
  for (const q of ['worklogComment ~ "секретный"', 'worklogAuthor = "' + f.member.id + '"', 'worklogDate = "2026-11-23"']) {
    assert.equal((await search(f.member, q)).items.length, 1);
    assert.equal((await search(f.viewer, q)).items.length, 0);
  }
  const suggest = async (actor: typeof f.member) => response<{values: string[]}>(await f.request(actor,
    '/query/suggestions?field=worklogAuthor'), 200);
  assert.equal((await suggest(f.member)).values.length, 1);
  assert.deepEqual((await suggest(f.viewer)).values, []);
  const {items: [visible]} = await search(f.viewer, 'timeSpent > 0');
  assert.equal(visible?.id, issue.id);
  assert.deepEqual(visible?.values, {timeSpent: 7200, worklogComment: null, worklogAuthor: null, worklogDate: null});
  const activity = await response<Page<{kind: string; field?: string; actorId?: string}>>(
    await f.request(f.viewer, '/issues/' + issue.key + '/activity?kind=all'), 200,
  );
  assert.ok(!JSON.stringify(activity).includes('секрет'));
  assert.ok(!activity.items.some(item => item.kind === 'worklog' || item.field === 'remainingEstimate' && 'after' in item && item.after === 21600));
  const history = await response<Page<{field: string}>>(await f.request(f.viewer, '/issues/' + issue.key + '/history'), 200);
  assert.ok(!history.items.some(item => item.field === 'remainingEstimate' && 'after' in item && item.after === 21600));

  const entryPath = path + '/' + restricted.id;
  await response(await f.request(f.member, entryPath, 'PATCH', {seconds: 10_800}), 200);
  assert.equal((await as(f.viewer))?.timeSpent, 10_800);
  assert.equal((await as(f.viewer))?.remainingEstimate, 18_000);
  await response(await f.request(f.member, entryPath, 'PATCH', {visibility: null}), 200);
  await response(await f.request(f.viewer, entryPath), 200);
  await response(await f.request(f.member, entryPath, 'PATCH', {visibility: {kind: 'role', id: 'member'}}), 200);
  await response(await f.request(f.viewer, entryPath), 404);
  assert.equal((await as(f.viewer))?.remainingEstimate, 18_000);
  await response(await f.request(f.member, entryPath, 'DELETE'), 204);
  assert.equal((await as(f.viewer))?.remainingEstimate, 28_800);
  assert.equal((await as(f.viewer))?.timeSpent, 0);

});

test('ordered worklog predicates sort by the latest readable entry', async t => {
  const f = await issueFixture(t);
  const create = async (title: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {title}), 201);
  const [privateLatest, publicLatest] = [await create('Ревизия накладных'), await create('Сверка палет')];
  const append = async (issue: Issue, day: number, actor = f.member, extra = {}) => response<Worklog>(
    await f.request(actor, '/issues/' + issue.key + '/worklogs', 'POST',
      log(3600, {startedAt: '2026-11-' + day + 'T08:30:00Z', ...extra})), 201);
  await append(privateLatest, 23);
  await append(publicLatest, 24);
  await append(privateLatest, 25, f.admin, {visibility: {kind: 'role', id: 'admin'}});
  const q = 'worklogAuthor = "Ведущий Карандашей" AND worklogDate >= "2026-11-23" ORDER BY worklogAuthor, worklogDate DESC';
  for (const [actor, order] of [[f.admin, [privateLatest, publicLatest]], [f.viewer, [publicLatest, privateLatest]]] as const) {
    let cursor: string | null = null;
    for (const issue of order) {
      const params = new URLSearchParams({q, limit: '1'});
      if (cursor) params.set('cursor', cursor);
      const page: Page<QueryIssue> & {count: number} = await response<Page<QueryIssue> & {count: number}>(
        await f.request(actor, '/query/search?' + params), 200);
      assert.deepEqual(page.items.map(({key}) => key), [issue.key]);
      assert.equal(page.count, 2);
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
  }
});

test('garbage → 4xx', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Мусор'}), 201);
  const card = '/issues/' + issue.key;
  const path = card + '/worklogs';
  const entry = await response<Worklog>(await f.request(f.member, path, 'POST', log(2_147_483_647)), 201);
  await response(await f.request(f.member, path, 'POST', log(2_147_483_647)), 201);
  const bodies: [string, string, unknown, number?][] = [
    ['POST', path, log('9999999999w')], ['POST', path, log('1e5h')], ['POST', path, log('1.5.5h')], ['POST', path, log('   ')],
    ['POST', path, log(-1)], ['POST', path, log(1.5)], ['POST', path, log('0m')], ['POST', path, log('9999999999')],
    ['POST', path, log('1h', {startedAt: '0001-01-01T00:00:00+14:00'})], ['POST', path, log('1h', {startedAt: '9999-12-31T23:59:59-14:00'})],
    ['POST', path, log('1h', {adjustment: {mode: 'manual', seconds: '9999999999w'}})],
    ['POST', path, log('1h', {adjustment: {mode: 'set', seconds: 2_147_483_647}}), 201],
    ['POST', path, log('1h', {visibility: {kind: 'role', id: 'nope'}})], ['POST', path, log('1h', {visibility: {kind: 'group', id: '00000000-0000-4000-8000-000000000000'}}), 404],
    ['POST', path, log('1h', {comment: 'x'.repeat(20001)})],
    ['PATCH', path + '/' + entry.id, {seconds: '0h'}], ['PATCH', path + '/' + entry.id, {}],
    ['DELETE', path + '/' + entry.id, {adjustment: {mode: 'manual', seconds: 2_147_483_647}}],
    ['PATCH', card, {extensions: {originalEstimate: '9999999999w'}}], ['PATCH', card, {extensions: {remainingEstimate: -5}}],
    ['PATCH', card, {extensions: {originalEstimate: 2_147_483_647}}, 200],
    ['GET', '/worklog/timesheet?week=0001-01-01', undefined, 200], ['GET', '/worklog/timesheet?week=9999-12-31', undefined],
    ['GET', '/worklog/timesheet?week=2026-02-30', undefined], ['GET', '/worklog/timesheet?projectId=zzz', undefined],
  ];
  for (const [method, target, body, status = 400] of bodies) {
    const r = await f.request(f.member, target, method, body);
    const text = await r.text();
    assert.equal(r.status, status, text);
    t.diagnostic(`P3 ${method} ${target.replace(issue.key, 'K')} ${JSON.stringify(body)?.slice(0, 80)} -> ${r.status} ${text.slice(0, 120)}`);
  }
  const invalid = ['timeSpent > 1x', 'timeSpent > 99999999999w', 'workRatio > 99999999999999999',
    'worklogDate = "2026-13-45"', 'worklogComment ~ " "', 'workRatio > 1h', 'originalEstimate > 1.123456789h'];
  const valid = ['timeSpent > 9999999999w', 'worklogAuthor in membersOf("нет такой")', 'timeSpent in (1h, 2h)',
    'ORDER BY worklogComment', 'aggregateTimeSpent is empty', 'worklogDate > startOfWeek()',
    'worklogAuthor = currentUser() ORDER BY worklogAuthor', 'NOT timeSpent > 1h ORDER BY aggregateTimeSpent',
    'remainingEstimate != 1h ORDER BY originalEstimate', 'timeSpent = EMPTY', 'worklogDate in ("2026-11-23", -1d)'];
  for (const q of [...invalid, ...valid]) {
    const r = await f.request(f.member, '/query/search?' + new URLSearchParams({q, columns: 'timeSpent,workRatio,aggregateTimeSpent,worklogDate'}));
    const body = await r.text();
    assert.equal(r.status, invalid.includes(q) ? 400 : 200, body);
    t.diagnostic(`P3 TQL ${q} -> ${r.status} ${body.slice(0, 160)}`);
  }
  const c = await response<Issue>(await f.request(f.member, card), 200);
  assert.equal(c.extensions?.timeSpent, 4_294_970_894);
  assert.equal(c.extensions?.workRatio, 200);
});

test('foreign worklog rights and restricted × admin', async t => {
  const f = await issueFixture(t);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Права'}), 201);
  const path = '/issues/' + issue.key + '/worklogs';
  const mine = await response<Worklog>(await f.request(f.admin, path, 'POST', log(600)), 201);
  for (const [who, name] of [[f.member, 'member'], [f.viewer, 'viewer'], [f.outsider, 'outsider']] as const) {
    const e = await f.request(who, path + '/' + mine.id, 'PATCH', {seconds: 60});
    const d = await f.request(who, path + '/' + mine.id, 'DELETE');
    const status = {member: 403, viewer: 403, outsider: 404}[name];
    assert.equal(e.status, status);
    assert.equal(d.status, status);
  }
});
