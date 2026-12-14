import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {Board, BoardIssue, Issue, Page} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Hits = {items: {key: string; highlight: string | null}[]; count: number; nextCursor: string | null};

test('TQL finds immutable creators, dates, flagged issues and indexed environment text', async (t) => {
  const f = await issueFixture(t);
  const open = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить приёмку упаковки',
    extensions: {startDate: '2027-02-19', environment: 'Терминал склада, Fedora 43, версия клиента 11.7'},
  }), 201);
  const another = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Согласовать переезд терминала',
    extensions: {startDate: '2027-02-22'},
  }), 201);
  await f.db.pool.query('UPDATE issues SET author_id=$1, flagged=true WHERE id=$2', [f.admin.id, open.id]);
  const search = async (q: string) => (await response<Hits>(
    await f.request(f.viewer, '/query/search?' + new URLSearchParams({q})), 200,
  )).items;
  assert.deepEqual((await search('creator = "' + f.member.id + '" ORDER BY "Start date"')).map(({key}) => key),
    [open.key, another.key]);
  assert.deepEqual((await search('creator = "Ведущий Карандашей" AND startDate <= "2027-02-20"')).map(({key}) => key), [open.key]);
  assert.deepEqual((await search('Flagged = Impediment')).map(({key}) => key), [open.key]);
  assert.deepEqual((await search('flagged IS EMPTY')).map(({key}) => key), [another.key]);
  assert.match((await search('environment ~ "Fedora"'))[0]?.highlight ?? '', /⟦Fedora⟧/i);
  assert.deepEqual((await search('text ~ "Fedora"')).map(({key}) => key), [open.key]);
  assert.deepEqual((await search('text !~ "Fedora"')).map(({key}) => key), [another.key]);
});

test('TQL property paths use case-sensitive keys, typed values and keyset pagination', async (t) => {
  const f = await issueFixture(t);
  const fixtures = [
    {'statistics': {queue: {hours: 9, accepted: true}, areas: ['Юг', 'Север']}},
    {'statistics': {queue: {hours: 100, accepted: false}}},
    {'statistics': {queue: {hours: '29', accepted: null}}},
    {'Statistics': {queue: {hours: 39}}},
    {'dock]notes': {'Контур склада': 'Паллеты на складе'}},
  ];
  const issues: Issue[] = [];
  for (const [index, props] of fixtures.entries()) {
    const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {
      title: 'Ночная сверка накладных, партия ' + (index + 1),
    }), 201);
    for (const [key, value] of Object.entries(props)) {
      await f.db.pool.query('INSERT INTO issue_properties(issue_id,key,value) VALUES ($1,$2,$3)',
        [issue.id, key, JSON.stringify(value)]);
    }
    issues.push(issue);
  }
  const search = async (q: string, cursor?: string, who: IssueTestUser = f.viewer) => response<Hits>(
    await f.request(who, '/query/search?' + new URLSearchParams({q, ...(cursor && {cursor, limit: '1'})})), 200,
  );
  const keys = async (q: string) => (await search(q)).items.map(({key}) => key);
  const path = 'issue.property[statistics].queue.hours';
  assert.deepEqual(await keys(path + ' > 8 ORDER BY key'), issues.slice(0, 2).map(({key}) => key));
  assert.deepEqual(await keys(path + ' = "29"'), [issues[2]!.key]);
  assert.deepEqual(await keys(path + ' = 29'), []);
  assert.deepEqual(await keys(path + ' != 9 ORDER BY key'), [issues[1]!.key, issues[2]!.key]);
  assert.deepEqual(await keys('NOT ' + path + ' != 9'), [issues[0]!.key]);
  assert.deepEqual(await keys("issue.property['statistics'].queue.accepted = true"), [issues[0]!.key]);
  assert.deepEqual(await keys('issue.property[statistics].areas = "Север"'), [issues[0]!.key]);
  assert.deepEqual(await keys('issue.property["dock]notes"]."Контур склада" = "Паллеты на складе"'), [issues[4]!.key]);
  assert.deepEqual(await keys('issue.property[Statistics].queue.hours >= 39'), [issues[3]!.key]);
  assert.deepEqual(await keys('issue.property[statistics].queue.accepted IS EMPTY ORDER BY rank'),
    issues.slice(2).map(({key}) => key));
  const q = path + ' >= 0 ORDER BY key';
  const first = await response<Hits>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({q, limit: '1'})), 200);
  assert.equal(first.count, 2);
  assert.ok(first.nextCursor);
  assert.deepEqual(first.items.map(({key}) => key), [issues[0]!.key]);
  assert.deepEqual((await search(q, first.nextCursor)).items.map(({key}) => key), [issues[1]!.key]);
  assert.deepEqual((await search(q, undefined, f.outsider)).items, []);
  assert.deepEqual(await response(await f.request(f.viewer, '/query/count?' + new URLSearchParams({q})), 200), {count: 2});
  for (const invalid of [
    'issue.property[].queue = 1', 'issue.property[statistics]..queue = 1', path + ' = startOfWeek()',
    path + ' WAS 1', 'issue.property["\\q"].queue = 1',
  ]) await rejected(await f.request(f.viewer, '/query/search?' + new URLSearchParams({q: invalid})), 400, 'TQL_INVALID');
});

test('TQL remote global IDs and voter identities recheck issue security and grants', async (t) => {
  const f = await issueFixture(t);
  const created: Issue[] = [];
  for (const title of ['Диспетчерский журнал', 'Договор перевозки с подрядчиком', 'Инвентаризация склада']) {
    created.push(await response<Issue>(await f.request(f.admin, f.list, 'POST', {title}), 201));
  }
  const [open, secret, empty] = created as [Issue, Issue, Issue];
  const scope = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id: string}>(await f.request(f.admin, scope, 'POST', {
    name: 'Юридический отдел', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);
  const id = 'system=https://storage.example.test&id=387';
  await f.db.pool.query(
    "INSERT INTO issue_remote_links(issue_id,global_id,data) VALUES ($1,$3,'{}'),($2,$3,'{}')", [open.id, secret.id, id],
  );
  // The outsider's old vote is still included in totals, but is not exposed as an identifiable voter.
  await f.db.pool.query('INSERT INTO issue_votes(issue_id,user_id) VALUES ($1,$2),($1,$3)', [open.id, f.viewer.id, f.outsider.id]);
  const query = (q: string, who: IssueTestUser = f.viewer) =>
    f.request(who, '/query/search?' + new URLSearchParams({q}));
  const keys = async (q: string, who: IssueTestUser = f.viewer) =>
    (await response<Hits>(await query(q, who), 200)).items.map(({key}) => key);
  const remote = 'issuesWithRemoteLinksByGlobalId(' + JSON.stringify(id) + ')';
  assert.deepEqual(await keys('issue IN ' + remote), [open.key]);
  assert.deepEqual(await keys('issue NOT IN ' + remote), [empty.key]);
  assert.deepEqual(await keys('issue IN ' + remote + ' ORDER BY rank', f.admin), [open.key, secret.key]);
  assert.deepEqual(await keys('issue IN issuesWithRemoteLinksByGlobalId(' + Array(100).fill('"неизвестный"').join(',') + ')'), []);
  for (const q of [
    'issue IN issuesWithRemoteLinksByGlobalId()', 'issue = ' + remote,
    'issue IN issuesWithRemoteLinksByGlobalId(' + Array(101).fill('x').join(',') + ')',
  ]) await rejected(await query(q), 400, 'TQL_INVALID');
  assert.deepEqual(await keys('votes = 2'), [open.key]);
  assert.deepEqual(await keys('voter = currentUser()'), [open.key]);
  assert.deepEqual(await keys('voter = "' + f.viewer.id + '"', f.member), [open.key]);
  assert.deepEqual(await keys('voter = "' + f.outsider.id + '"', f.member), []);
  await f.db.pool.query(
    "UPDATE permission_rules SET principals=ARRAY['author'] WHERE action='issue-extras.watchers.view'",
  );
  assert.deepEqual(await keys('voter = "' + f.viewer.id + '"', f.member), []);
  assert.deepEqual(await keys('NOT voter = "' + f.viewer.id + '"', f.member), []);
  assert.deepEqual(await keys('voter = currentUser()'), [open.key]);
  assert.deepEqual(await keys('watcher = "' + f.admin.id + '" ORDER BY watchers, rank', f.admin),
    [open.key, secret.key, empty.key]);
});

test('TQL vote search and board filters honor the voter’s current issue visibility', async (t) => {
  const f = await issueFixture(t);
  const create = async (title: string) => response<Issue>(
    await f.request(f.admin, f.list, 'POST', {title}), 201,
  );
  const open = await create('Проверить ведомость поставки');
  const restricted = await create('Сверить договор по закрытой поставке');
  for (const issue of [open, restricted]) {
    await response(await f.request(f.viewer, '/issues/' + issue.key + '/votes', 'PUT'), 200);
  }

  const project = '/projects/' + f.main.id;
  const level = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST', {
    name: 'Закрытая поставка', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + restricted.key + '/security', 'PUT', {levelId: level.id}), 204);

  const named = JSON.stringify(f.viewer.id);
  const search = async (q: string, actor = f.admin) => (await response<Hits>(await f.request(
    actor, '/query/search?' + new URLSearchParams({q: 'project = SHIP AND (' + q + ') ORDER BY key'}),
  ), 200)).items.map(({key}) => key);
  assert.deepEqual(await search('voter = ' + named), [open.key]);
  assert.deepEqual(await search('voter != ' + named), [restricted.key]);
  assert.deepEqual(await search('voter NOT IN (' + named + ')'), [restricted.key]);
  assert.deepEqual(await search('voter = currentUser()', f.viewer), [open.key]);
  assert.deepEqual(await search('voter != ' + named, f.outsider), []);

  const board = await response<Board>(await f.request(f.admin, project + '/boards', 'POST', {
    name: 'Складские поставки', kind: 'kanban',
  }), 201);
  const path = '/boards/' + board.id;
  const configured = await response<Board>(await f.request(f.admin, path, 'PATCH', {
    name: board.name, version: board.version, columns: board.columns, swimlanes: board.swimlanes,
    quickFilters: [{name: 'Голоса Елены', q: 'voter = ' + named}],
  }), 200);
  const cards = async () => (await response<Page<BoardIssue>>(await f.request(
    f.admin, path + '/cards?' + new URLSearchParams({quickFilterId: configured.quickFilters[0]!.id}),
  ), 200)).items.map(({id}) => id);
  assert.deepEqual(await cards(), [open.id]);

  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.viewer.id]);
  assert.deepEqual(await search('voter = ' + named), []);
  assert.deepEqual(await search('voter != ' + named), [open.key, restricted.key]);
  assert.deepEqual(await cards(), []);
});

test('environment text keeps matches, negations and visibility in every polarity', async (t) => {
  const f = await issueFixture(t);
  const create = async (title: string, environment?: string) => response<Issue>(await f.request(f.member, f.list, 'POST', {
    title, extensions: environment ? {environment} : {},
  }), 201);
  const cold = await create('Сверить датчики холодильной камеры', 'Холодильное хранилище, датчик Testo 184');
  const dry = await create('Пересчитать паллеты сухого склада', 'Сухой склад, сканер Zebra TC52');
  const blank = await create('Согласовать график смены');
  const sealed = await create('Проверить пломбы хранилища', 'Хранилище досмотра, сканер Zebra TC52');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Таможенный досмотр', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + sealed.key + '/security', 'PUT', {levelId: level.id}), 204);
  const keys = async (q: string, who: IssueTestUser = f.viewer) => {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await response<Hits>(await f.request(who, '/query/search?' + new URLSearchParams({
        q, limit: '1', ...(cursor && {cursor}),
      })), 200);
      found.push(...page.items.map(({key}) => key));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    return found.sort();
  };
  const byKey = (...issues: Issue[]) => issues.map(({key}) => key).sort();
  for (const [q, viewer, admin] of [
    ['environment ~ "хранилище"', [cold], [cold, sealed]],
    ['environment !~ "хранилище"', [dry, blank], [dry, blank]],
    ['NOT environment !~ "хранилище"', [cold], [cold, sealed]],
    ['NOT environment ~ "хранилище"', [dry, blank], [dry, blank]],
    ['environment ~ "хранилище" OR environment ~ "Zebra"', [cold, dry], [cold, dry, sealed]],
    ['environment !~ "хранилище" AND environment !~ "Zebra"', [blank], [blank]],
    ['environment IS EMPTY', [blank], [blank]],
  ] as const) {
    assert.deepEqual(await keys(q), byKey(...viewer), q);
    assert.deepEqual(await keys(q, f.admin), byKey(...admin), q);
    assert.deepEqual(await keys('status IS NOT EMPTY AND (' + q + ')', f.admin), byKey(...admin), q);
  }
});
