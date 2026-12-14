import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { Issue, Page } from '@taskcup/shared';
import { issueFixture, rejected, response } from './issues-fixture';

test('version detail and grouped notes include only visible fixes, and HTML escapes issue and version text', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const version = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Поставка <script> & Проверка'}), 201);
  const issues = path + '/' + version.id + '/issues';
  const notes = path + '/' + version.id + '/notes';
  const createIssue = async (title: string, field = 'fixVersions') =>
    response<Issue>(await f.request(f.admin, f.list, 'POST', {title, extensions: {[field]: [version.id]}}), 201);
  const visible = await createIssue('Сверить <img src=x> & порт');
  const hidden = await createIssue('Закрытая проверка склада');
  const affected = await createIssue('Проблема только затрагивает версию', 'affectedVersions');
  const level = await response<{id: string}>(await f.request(f.admin, '/projects/' + f.main.id + '/permission-levels', 'POST', {
    name: 'Только управляющие', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);

  const visiblePage = await response<Page<{id: string; key: string}>>(await f.request(f.viewer, issues + '?limit=1'), 200);
  assert.deepEqual(visiblePage.items.map(({id}) => id), [visible.id]);
  assert.equal(visiblePage.nextCursor, null);
  const adminPage = await response<Page<{id: string}>>(await f.request(f.admin, issues), 200);
  assert.deepEqual(new Set(adminPage.items.map(({id}) => id)), new Set([visible.id, hidden.id]));
  const html = await response<{format: string; content: string}>(await f.request(f.viewer, notes + '?format=html'), 200);
  assert.equal(html.format, 'html');
  assert.match(html.content, /<h2>[^<]+<\/h2>/u);
  assert.match(html.content, /Сверить &lt;img src=x&gt; &amp; порт/u);
  assert.ok(html.content.includes('href="http://taskcup.test/browse/' + visible.key + '"'), 'downloaded release notes link back to Taskcup');
  assert.doesNotMatch(html.content, /<script>|<img|Закрытая проверка/u);
  const plain = await response<{format: string; content: string}>(await f.request(f.viewer, notes + '?format=text'), 200);
  assert.match(plain.content, /Сверить <img src=x> & порт/u);
  assert.ok(!plain.content.includes(affected.key));
  await rejected(await f.request(f.outsider, notes + '?format=text'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, notes + '?format=rich'), 400, 'INVALID_INPUT');
  const detail = await response<{progress: {todo: number; inProgress: number; done: number}}>(
    await f.request(f.viewer, path + '/' + version.id), 200,
  );
  assert.deepEqual(detail.progress, {todo: 1, inProgress: 0, done: 0});
});

test('approvers are selected from eligible members and only decide their own open release approval', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const version = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Переход на новый шлюз'}), 201);
  const target = path + '/' + version.id;
  const approvers = target + '/approvers';
  const approval = target + '/approval';
  const items = [{userId: f.viewer.id, description: 'Проверить резервирование'}];
  await rejected(await f.request(f.member, approvers, 'PUT', {items}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, approvers, 'PUT', {items: [{userId: f.outsider.id}]}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, approvers, 'PUT', {items: [{userId: randomUUID()}]}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, approvers, 'PUT', {items: [items[0], items[0]]}), 400, 'INVALID_INPUT');
  const candidates = await response<Page<{id: string; name: string}>>(
    await f.request(f.admin, target + '/approver-candidates?q=' + encodeURIComponent('Единый')), 200,
  );
  assert.deepEqual(candidates.items, [{id: f.viewer.id, name: 'Единый Переплётчик'}]);
  await response(await f.request(f.admin, approvers, 'PUT', {items}), 200);
  const waiting = await response<{items: {userId: string; state: string}[]; canManage: boolean}>(await f.request(f.viewer, approvers), 200);
  assert.equal(waiting.canManage, false);
  assert.equal(waiting.items[0]?.userId, f.viewer.id);
  assert.equal(waiting.items[0]?.state, 'waiting');
  await rejected(await f.request(f.member, approval, 'POST', {state: 'approved'}), 404, 'NOT_FOUND');
  await rejected(await f.request(f.viewer, approval, 'POST', {state: 'waiting'}), 400, 'INVALID_INPUT');
  await response(await f.request(f.viewer, approval, 'POST', {state: 'declined', reason: 'Нужны проверки на стенде'}), 200);
  await response(await f.request(f.admin, approvers, 'PUT', {items}), 200);
  const declined = await response<{items: {state: string; reason: string}[]}>(await f.request(f.viewer, approvers), 200);
  assert.equal(declined.items[0]?.state, 'declined');
  assert.equal(declined.items[0]?.reason, 'Нужны проверки на стенде');
  await response(await f.request(f.admin, target + '/release', 'POST', {}), 200);
  await rejected(await f.request(f.viewer, approval, 'POST', {state: 'approved'}), 409, 'VERSION_STATE');
  await rejected(await f.request(f.outsider, approvers), 404, 'NOT_FOUND');
});

test('pending SSO accounts stay private in release approver selection and assignment', async t => {
  const f = await issueFixture(t);
  const versions = '/projects/' + f.main.id + '/versions';
  const version = await response<{id: string}>(await f.request(f.admin, versions, 'POST', {name: 'Приёмка конвейера'}), 201);
  const pending = await f.user('Единый помощник приёмки');
  await f.db.pool.query('INSERT INTO sso_signup_pending(user_id) VALUES($1)', [pending.id]);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, pending.id]);

  const path = versions + '/' + version.id;
  const candidates = await response<Page<{id: string; name: string}>>(await f.request(
    f.admin, path + '/approver-candidates?' + new URLSearchParams({q: 'Единый'}),
  ), 200);
  assert.deepEqual(candidates.items, [{id: f.viewer.id, name: 'Единый Переплётчик'}]);
  await rejected(await f.request(f.admin, path + '/approvers', 'PUT', {items: [{userId: pending.id}]}), 404, 'NOT_FOUND');
  const accepted = await response<{items: {userId: string}[]}>(await f.request(f.admin, path + '/approvers', 'PUT', {
    items: [{userId: f.viewer.id}],
  }), 200);
  assert.deepEqual(accepted.items.map(({userId}) => userId), [f.viewer.id]);
});

test('version options include archived selections only on explicit lookup and reject malformed filters', async t => {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/versions';
  const old = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Остатки склада'}), 201);
  const current = await response<{id: string}>(await f.request(f.admin, path, 'POST', {name: 'Акты передачи'}), 201);
  await response(await f.request(f.admin, path + '/' + old.id + '/archive', 'POST', {}), 200);
  const active = await response<Page<{id: string}>>(await f.request(f.viewer, path + '/options'), 200);
  assert.deepEqual(active.items.map(({id}) => id), [current.id]);
  const selected = await response<Page<{id: string; archived: boolean}>>(await f.request(f.viewer, path + '/options?ids=' + old.id), 200);
  assert.deepEqual(selected.items.map(({id, archived}) => ({id, archived})), [{id: old.id, archived: true}]);
  await rejected(await f.request(f.viewer, path + '/options?ids=мусор'), 400, 'INVALID_INPUT');
});

test('open development warnings depend on issue and VCS visibility and ignore closed, deleted and non-done records', async t => {
  const f = await issueFixture(t);
  const project = '/projects/' + f.main.id;
  const {id: versionId} = await response<{id: string}>(await f.request(f.admin, project + '/versions', 'POST', {name: 'Приёмка API перевозчика'}), 201);
  const {rows: [done]} = await f.db.pool.query<{id: string}>(
    "SELECT id FROM issue_statuses WHERE project_id=$1 AND category='done'", [f.main.id],
  );
  const add = async (title: string, statusId?: string) => response<Issue>(await f.request(f.admin, f.list, 'POST', {
    title, statusId, extensions: {fixVersions: [versionId]},
  }), 201);
  const open = await add('Сверка контракта перевозчика', done!.id);
  const unfinished = await add('Проверить груз маркированного товара');
  const hidden = await add('Внутреннее подключение партнёра', done!.id);
  const level = await response<{id: string}>(await f.request(f.admin, project + '/permission-levels', 'POST', {
    name: 'Договоры руководителей', principals: ['role:admin'],
  }), 201);
  await response(await f.request(f.admin, '/issues/' + hidden.key + '/security', 'PUT', {levelId: level.id}), 204);
  await f.db.pool.query(
    `WITH connection AS (
        INSERT INTO vcs_connections(name,provider,base_url) VALUES('Git склада','gitlab','http://127.0.0.1') RETURNING id
      ), repo AS (
        INSERT INTO vcs_repositories(connection_id,external_id,name,path,url)
        SELECT id,'35','logistics','dispatch/logistics','http://127.0.0.1/dispatch/logistics' FROM connection RETURNING id
      ), items AS (
        INSERT INTO vcs_items(repository_id,kind,external_id,title,url,observed_at,status,deleted)
        SELECT id,'request',examples.external_id,'Проверка контрактов','http://127.0.0.1/merge_requests/'||examples.external_id,
          clock_timestamp(),examples.status,examples.deleted
        FROM repo CROSS JOIN (VALUES ('1','open',false),('2','draft',false),('3','merged',false),
          ('4','open',true),('5','declined',false)) examples(external_id,status,deleted)
        RETURNING id,kind
      )
      INSERT INTO vcs_issue_links(issue_id,item_id,kind,matched_project_id)
      SELECT issue_id,items.id,items.kind,$1 FROM items CROSS JOIN unnest($2::uuid[]) ids(issue_id)`,
    [f.main.id, [open.id, unfinished.id, hidden.id]],
  );
  const route = project + '/versions/' + versionId + '/issues';
  const warnings = async (actor: typeof f.viewer) => {
    const page = await response<Page<{id: string; openPullRequests: number | null}>>(await f.request(actor, route), 200);
    return new Map(page.items.map(issue => [issue.id, issue.openPullRequests]));
  };
  assert.deepEqual(await warnings(f.viewer), new Map([[unfinished.id, 0], [open.id, 2]]));
  assert.equal((await warnings(f.admin)).get(hidden.id), 2);
  await f.db.pool.query("UPDATE permission_rules SET principals=array_remove(principals,'role:viewer') WHERE action='vcs.view'");
  assert.deepEqual(await warnings(f.viewer), new Map([[unfinished.id, null], [open.id, null]]));
});
