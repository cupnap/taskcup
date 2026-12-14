import assert from 'node:assert/strict';
import test from 'node:test';
import type {Issue, IssueOptions} from '@taskcup/shared';
import {issueFixture, rejected, response, type IssueTestUser} from './issues-fixture';

type Hits = {items: {key: string}[]; count?: number};

test('TQL, count, suggestions, CSV and global search hide issues behind a security level and follow level changes', async t => {
  const f = await issueFixture(t);
  const open = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверить накладные склада «Юг»', labels: ['общая'],
  }), 201);
  const secret = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Претензия к перевозчику', description: 'Штраф по договору', labels: ['претензия'], assigneeId: f.member.id,
  }), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/comments', 'POST', {body: 'Перевозчик нарушил сроки отгрузки'}), 201);
  const levels = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id: string}>(await f.request(f.admin, levels, 'POST', {name: 'Юридический отдел', principals: ['role:admin']}), 201);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: level.id}), 204);

  const get = async <T>(who: IssueTestUser, path: string, params: Record<string, string>) =>
    response<T>(await f.request(who, '/query/' + path + '?' + new URLSearchParams(params)), 200);
  const keys = async (who: IssueTestUser, q: string) => (await get<Hits>(who, 'search', {q})).items.map(i => i.key);
  async function sees(who: IssueTestUser, hidden: boolean) {
    const expected = hidden ? [open.key] : [secret.key, open.key];
    const leaked = hidden ? [] : [secret.key];
    assert.deepEqual(await keys(who, ''), expected);
    assert.equal((await get<Hits>(who, 'search', {q: ''})).count, expected.length);
    for (const q of ['key = ' + secret.key, 'text ~ "перевозчик"', 'comment ~ "отгрузка"', 'labels = "претензия"', 'assignee = "Ведущий Карандашей"'])
      assert.deepEqual(await keys(who, q), leaked, q);
    assert.deepEqual(await get(who, 'count', {q: 'project = SHIP'}), {count: expected.length});
    assert.deepEqual(await get(who, 'count', {q: 'text ~ "штраф"'}), {count: leaked.length});
    assert.deepEqual((await get<{values: string[]}>(who, 'suggestions', {field: 'labels'})).values, hidden ? ['общая'] : ['общая', 'претензия']);
    assert.deepEqual((await get<{values: string[]}>(who, 'suggestions', {field: 'assignee'})).values, hidden ? [] : ['Ведущий Карандашей']);
    for (const text of [secret.key, 'перевозчик', 'Претен'])
      assert.deepEqual((await get<Hits>(who, 'global', {text})).items.map(i => i.key), leaked, text);
    const csv = await f.request(who, '/query/export?q=');
    assert.equal(csv.status, 200);
    const body = await csv.text();
    assert.ok(body.includes(open.key));
    assert.equal(body.includes(secret.key) || body.includes('Претензия'), !hidden);
  }

  await sees(f.admin, false);
  await sees(f.member, true);
  await sees(f.viewer, true);
  await response(await f.request(f.admin, levels + '/' + level.id, 'PATCH', {principals: ['role:admin', 'user:' + f.viewer.id]}), 200);
  await sees(f.viewer, false);
  await sees(f.member, true);
  await response(await f.request(f.admin, '/issues/' + secret.key + '/security', 'PUT', {levelId: null}), 204);
  await sees(f.member, false);
  assert.deepEqual(await keys(f.outsider, ''), []);
  assert.deepEqual(await get(f.outsider, 'count', {q: ''}), {count: 0});
  assert.deepEqual(await get(f.outsider, 'global', {text: secret.key}), {items: []});
});

test('Document search keeps count and cursor visibility through issue moves, edits and deletion', async t => {
  const f = await issueFixture(t);
  const target = await f.project('PORT');
  const open = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Сверка транспортной ведомости',
  }), 201);
  const moving = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Пересчёт остатков по ведомости',
  }), 201);
  const q = 'text ~ "ведомости"';
  const read = async (who: IssueTestUser, cursor?: string, query = q) => response<Hits & {nextCursor: string | null}>(
    await f.request(who, '/query/search?' + new URLSearchParams({q: query,limit:'1',...(cursor && {cursor})})), 200,
  );
  const first = await read(f.viewer);
  assert.equal(first.count, 2);
  assert.equal(first.items[0]?.key, moving.key);
  assert.ok(first.nextCursor);
  assert.equal((await read(f.viewer, first.nextCursor)).items[0]?.key, open.key);
  await f.db.transaction(async ({client}) => {
    await client.query(
      `UPDATE issues SET project_id=$2,number=17,
        type_id=(SELECT id FROM issue_types WHERE project_id=$2 AND is_default),
        status_id=(SELECT id FROM issue_statuses WHERE project_id=$2 AND is_default)
        WHERE id=$1`, [moving.id,target.id],
    );
    assert.equal((await read(f.viewer)).count, 2, 'uncommitted move is invisible');
  });
  assert.equal((await read(f.viewer)).count, 1);
  assert.equal((await read(f.viewer, first.nextCursor)).items[0]?.key, open.key);
  assert.equal((await read(f.admin, undefined, 'project = PORT AND (' + q + ')')).items[0]?.key, 'PORT-17');
  await response(await f.request(f.admin, '/issues/PORT-17', 'PATCH', {title:'Пересчёт остатков по акту'}), 200);
  assert.equal((await read(f.admin)).count, 1);
  await response(await f.request(f.admin, '/issues/' + open.key, 'DELETE'), 204);
  assert.equal((await read(f.admin)).count, 0);
});

test('parent comparisons treat a protected parent like an empty relation', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const parent = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Закрытый этап переезда', typeId: options.types.find(type => type.epic)!.id,
  }), 201);
  const child = await response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title: 'Перевезти складские стеллажи', parentId: parent.id,
  }), 201);
  const levels = '/projects/' + f.main.id + '/permission-levels';
  const level = await response<{id: string}>(await f.request(f.admin, levels, 'POST', {
    name: 'Переезд склада', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + parent.key + '/security', 'PUT', {levelId: level.id}), 204);

  for (const [condition, adminCount, viewerCount] of [
    ['parent = ' + parent.key + ' ORDER BY parent', 1, 0],
    ['parent = ' + parent.id, 1, 0],
    ['parent != SHIP-147', 1, 0],
    ['parent IS EMPTY', 0, 1],
  ] as const) {
    const q = 'project = SHIP AND key = ' + child.key + ' AND ' + condition;
    const path = '/query/search?' + new URLSearchParams({q});
    const admin = await response<Hits>(await f.request(f.admin, path), 200);
    const viewer = await response<Hits>(await f.request(f.viewer, path), 200);
    assert.equal(admin.count, adminCount, condition);
    assert.equal(viewer.count, viewerCount, condition);
  }
});

test('membersOf, group shares and the group picker use permission groups managed in the directory', async t => {
  const f = await issueFixture(t);
  const sys = await f.user('Администратор системы');
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [sys.id]);
  const directory = '/permissions/directory/groups';
  const group = await response<{id: string; name: string}>(await f.request(sys, directory, 'POST', {name: 'Северная смена'}), 201);
  const membership = (user: IssueTestUser, method: string) => f.request(sys, directory + '/' + group.id + '/members/' + user.id, method);
  for (const user of [f.admin, f.member]) await response(await membership(user, 'PUT'), 204);
  const mine = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Принять паллеты', assigneeId: f.member.id}), 201);
  await response(await f.request(f.admin, f.list, 'POST', {title: 'Оформить возврат'}), 201);
  const q = 'assignee IN membersOf("Северная смена")';
  const keys = async (who: IssueTestUser) =>
    (await response<Hits>(await f.request(who, '/query/search?' + new URLSearchParams({q})), 200)).items.map(i => i.key);
  assert.deepEqual(await keys(f.member), [mine.key]);
  assert.deepEqual(await keys(f.viewer), []);
  assert.deepEqual((await response<{items: {id: string; name: string}[]}>(await f.request(f.member, '/query/groups'), 200)).items,
    [{id: group.id, name: 'Северная смена'}]);
  const filter = await response<{id: string}>(await f.request(f.admin, '/query/filters', 'POST', {
    name: 'Смена', q, share: {kind: 'group', id: group.id},
  }), 201);
  const url = '/query/filters/' + filter.id;
  await response(await f.request(f.member, url), 200);
  await response(await f.request(f.viewer, url), 404);
  await response(await membership(f.member, 'DELETE'), 204);
  await response(await f.request(f.member, url), 404);
  assert.deepEqual(await keys(f.member), []);
});

test('user values accept people who hold a project role only through a group or a direct assignment', async t => {
  const f = await issueFixture(t);
  const {rows: [group]} = await f.db.pool.query<{id: string}>("INSERT INTO permission_groups(name) VALUES ('Подрядчики «Север»') RETURNING id");
  const contractor = await f.user('Тимур Подрядчиков');
  const auditor = await f.user('Вера Аудиторова');
  await f.db.pool.query('INSERT INTO permission_group_members VALUES ($1,$2)', [group!.id, contractor.id]);
  await f.db.pool.query("INSERT INTO permission_assignments(project_id,role_id,group_id) VALUES ($1,'member',$2)", [f.main.id, group!.id]);
  await f.db.pool.query("INSERT INTO permission_assignments(project_id,role_id,user_id) VALUES ($1,'viewer',$2)", [f.main.id, auditor.id]);
  const issue = await response<Issue>(await f.request(f.admin, f.list, 'POST', {title: 'Принять работы подрядчика', assigneeId: contractor.id}), 201);
  const search = (q: string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({q}));
  const found = await response<Hits>(await search('assignee = "Тимур Подрядчиков"'), 200);
  assert.deepEqual(found.items.map(i => i.key), [issue.key]);
  assert.deepEqual((await response<Hits>(await search('reporter = "Вера Аудиторова"'), 200)).items, []);
  const stranger = await f.user('Посторонний Пользователь');
  assert.ok(stranger.id);
  await rejected(await search('assignee = "Посторонний Пользователь"'), 400, 'TQL_INVALID');
});
