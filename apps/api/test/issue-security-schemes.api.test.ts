import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {Issue, IssueActivityItem, IssueLevelSelection, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

const base = '/admin/issue-security-schemes';
const projectPath = (id: string) => '/projects/' + id + '/permission-levels';
const association = (id: string) => projectPath(id) + '/scheme';
const issuePath = (issue: Issue) => '/issues/' + issue.key;
type SchemeLevel = {id: string; name: string; principals: string[]};
type Association = {schemeId: string | null; defaultLevelId: string | null; migrationId: string | null};

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const createScheme = async (input: {name: string; levels: SchemeLevel[]; defaultLevelId: string | null}) =>
    response<{id: string; version: number}>(await f.request(f.admin, base, 'POST', {description: '', ...input}), 201);
  const newIssue = async (projectId: string, title: string, fields = {}) =>
    response<Issue>(await f.request(f.admin, '/projects/' + projectId + '/issues', 'POST', {title, ...fields}), 201);
  return {...f, createScheme, newIssue};
}

test('site administrators share a default security scheme across projects and restrict new issues immediately', async t => {
  const f = await setup(t);
  const warehouse = await f.project('WHSE', f.member);
  const level = {id: randomUUID(), name: 'Внутреннее расследование', principals: ['role:admin']};
  const data = {name: 'Расследования склада', description: '', levels: [level], defaultLevelId: level.id};
  await rejected(await f.request(f.member, base, 'POST', data), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, base, 'POST', {...data, defaultLevelId: randomUUID()}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, base + '/broken-id'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.admin, base + '/' + randomUUID()), 404, 'NOT_FOUND');
  const scheme = await f.createScheme(data);
  await rejected(await f.request(f.member, association(warehouse.id), 'PUT', {schemeId: scheme.id}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, association(f.main.id)), 404, 'NOT_FOUND');
  const options = projectPath(f.main.id) + '/create-options';
  assert.deepEqual(await response(await f.request(f.admin, options), 200),
    {defaultLevelId: null, levels: [], canSet: false});
  const first = await response<Association>(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: scheme.id}), 200);
  const second = await response<Association>(await f.request(f.admin, association(warehouse.id), 'PUT', {schemeId: scheme.id}), 200);
  assert.ok(first.defaultLevelId);
  assert.ok(second.defaultLevelId);
  assert.notEqual(first.defaultLevelId, second.defaultLevelId);
  assert.deepEqual(await response(await f.request(f.admin, options), 200),
    {defaultLevelId: first.defaultLevelId, levels: [{id: first.defaultLevelId, name: level.name}], canSet: true});
  assert.deepEqual(await response(await f.request(f.member, options), 200),
    {defaultLevelId: null, levels: [], canSet: false});
  await rejected(await f.request(f.outsider, options), 404, 'NOT_FOUND');
  await rejected(await f.request(f.admin, options + '?garbage=да'), 400, 'INVALID_INPUT');
  const existing = await f.newIssue(f.main.id, 'Сверить данные о повреждённом грузе');
  const selection = await response<IssueLevelSelection>(await f.request(f.admin, issuePath(existing) + '/security'), 200);
  assert.equal(selection.levelId, first.defaultLevelId);
  const fields = await response<{key: string}[]>(await f.request(f.admin, '/projects/' + f.main.id + '/automation/fields'), 200);
  assert.ok(fields.some(field => field.key === 'securityLevelId'), 'rules can select the registered security level field');
  assert.equal(existing.extensions?.securityLevelId, selection.levelId);
  const hidden = await f.request(f.viewer, issuePath(existing));
  const missing = await f.request(f.viewer, '/issues/SHIP-999999');
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), await missing.json());
  const own = await response<Issue>(await f.request(f.member, '/projects/' + warehouse.id + '/issues', 'POST',
    {title: 'Согласовать отчёт для склада'}), 201);
  assert.equal((await response<IssueLevelSelection>(await f.request(f.member, issuePath(own) + '/security'), 200)).levelId,
    second.defaultLevelId);
  await rejected(await f.request(f.admin, projectPath(f.main.id), 'POST', {name: 'Местный уровень', principals: ['role:admin']}),
    409, 'SECURITY_SCHEME_SHARED');
  await rejected(await f.request(f.admin, base + '/' + scheme.id, 'DELETE'), 409, 'SECURITY_SCHEME_IN_USE');
  const edited = await response<{id: string; projectCount: number; version: number}>(
    await f.request(f.admin, base + '/' + scheme.id, 'PUT', {...data, version: scheme.version,
      levels: [{...level, principals: ['role:admin', 'role:viewer']}]}), 200);
  assert.equal(edited.projectCount, 2);
  await response<Issue>(await f.request(f.viewer, issuePath(existing)), 200);
  await rejected(await f.request(f.admin, base + '/' + scheme.id, 'PUT', {...data, version: scheme.version}),
    409, 'SECURITY_SCHEME_STALE');
  const detached = await response<Association>(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: null}), 200);
  assert.equal(detached.schemeId, null);
  assert.equal(detached.defaultLevelId, first.defaultLevelId);
  const publicItem = await f.newIssue(f.main.id, 'Опубликовать итог приёмки', {securityLevelId: null});
  await response<Issue>(await f.request(f.viewer, issuePath(publicItem)), 200);
  await rejected(await f.request(f.member, f.list, 'POST', {title: 'Создать без уровня', securityLevelId: null}),
    403, 'FORBIDDEN');
  const {rows: [audit]} = await f.db.pool.query<{n: number}>(
    `SELECT count(*)::int AS n FROM audit_entries WHERE project_id=$1 AND action='permission-levels.admin' AND method='PUT'`,
    [f.main.id],
  );
  assert.equal(audit!.n, 2);
});

test('a reporter excluded from the default security level creates a hidden issue by session or service token', async t => {
  const f = await setup(t);
  const level = {id: randomUUID(), name: 'Внутреннее расследование', principals: ['role:admin']};
  const scheme = await f.createScheme({name: 'Закрытая приёмка', levels: [level], defaultLevelId: level.id});
  const attached = await response<Association>(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: scheme.id}), 200);
  const bot = await response<{id: string}>(await f.request(f.admin, '/service-accounts', 'POST', {name: 'Робот приёмки'}), 201);
  await response(await f.request(f.admin, '/projects/' + f.main.id + '/members', 'POST', {userId: bot.id, role: 'member'}), 201);
  await f.db.pool.query("UPDATE users SET language='en' WHERE id=$1", [bot.id]);
  const token = await response<{secret: string}>(await f.request(f.admin, '/service-accounts/' + bot.id + '/tokens', 'POST',
    {name: 'Заявки приёмки', scopes: ['write']}), 201);
  const options = await response<{statuses: {id: string; isDefault: boolean}[]}>(await f.request(f.admin,
    '/projects/' + f.main.id + '/issue-options'), 200);
  const registered = options.statuses.find(status => !status.isDefault)!;
  const specs = await response<{paths: Record<string, {post: {
    'x-token-scopes': string[];
    responses: Record<string, {content: {'application/json': {schema: {anyOf: {required: string[]}[]}}}}>;
  } }> }>(await f.request(f.member, '/openapi.json'), 200);
  const create = specs.paths['/projects/{projectId}/issues']!.post;
  assert.deepEqual(create['x-token-scopes'], ['write']);
  assert.deepEqual(create.responses['201']!.content['application/json'].schema.anyOf[0]!.required,
    ['key', 'hiddenBySecurity', 'message']);
  const senders = [
    {name: 'участник', id: f.member.id, message: 'Задача создана, но скрыта уровнем безопасности.',
      request: (path: string, method?: string, body?: unknown) => f.request(f.member, path, method, body)},
    {name: 'Deutsch', id: f.member.id, language: 'de',
      message: 'Der Vorgang wurde erstellt, ist aber durch die Sicherheitsstufe ausgeblendet.',
      request: (path: string, method?: string, body?: unknown) => f.request(f.member, path, method, body)},
    {name: 'сервисная учётка', id: bot.id, message: 'The issue was created but is hidden by the security level.',
      request: (path: string, method = 'GET', body?: unknown) => fetch(f.base + path,
      {method, headers: {authorization: 'Bearer ' + token.secret, 'content-type': 'application/json'},
        body: body === undefined ? undefined : JSON.stringify(body)})},
  ];
  for (const sender of senders) await t.test(sender.name, async () => {
    if (sender.language) await f.db.pool.query('UPDATE users SET language=$1 WHERE id=$2', [sender.language, sender.id]);
    await rejected(await sender.request(f.list, 'POST', {title: 'Мусорный уровень', securityLevelId: 'мусор'}), 400, 'INVALID_INPUT');
    await rejected(await sender.request(f.list, 'POST', {title: 'Обход уровня', securityLevelId: null}), 403, 'FORBIDDEN');
    const title = 'Проверить расхождение при приёмке · ' + sender.name;
    const created = await response<{key: string; hiddenBySecurity: true; message: string}>(await sender.request(f.list, 'POST',
      {title, statusId: registered.id, assigneeId: f.admin.id, extensions: {environment: 'Холодильный склад'}}), 201);
    assert.deepEqual(Object.keys(created).sort(), ['hiddenBySecurity', 'key', 'message']);
    assert.equal(created.hiddenBySecurity, true);
    assert.equal(created.message, sender.message);
    const path = '/issues/' + created.key;
    assert.deepEqual(await response(await sender.request(path), 404), await response(await sender.request('/issues/SHIP-999999'), 404));
    const visible = await response<Issue>(await f.request(f.admin, path), 200);
    assert.equal(visible.title, title);
    assert.equal(visible.authorId, sender.id);
    assert.equal(visible.assigneeId, f.admin.id);
    assert.equal(visible.statusId, registered.id);
    assert.equal(visible.extensions?.environment, 'Холодильный склад');
    assert.equal((await response<IssueLevelSelection>(await f.request(f.admin, path + '/security'), 200)).levelId, attached.defaultLevelId);
  });
});

test('workflow assignment takes precedence over the component default on hidden creation', async t => {
  const f = await setup(t);
  const level = {id: randomUUID(), name: 'Расследования склада', principals: ['role:admin']};
  const scheme = await f.createScheme({name: 'Служебный склад', levels: [level], defaultLevelId: level.id});
  await response(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: scheme.id}), 200);
  const project = '/projects/' + f.main.id;
  const workflow = project + '/workflow';
  const {live, version} = await response<WorkflowState>(await f.request(f.admin, workflow), 200);
  const target = live.statuses.find(status => status.category === 'done')!;
  live.workflows.find(flow => !flow.typeIds.length)!.transitions.find(edge => edge.to === target.id)!.assignment = 'clear';
  const draft = await response<WorkflowState>(await f.request(f.admin, workflow + '/draft', 'PUT', {version, scheme: live}), 200);
  await response(await f.request(f.admin, workflow + '/publish', 'POST', {version: draft.version}), 200);
  const component = await response<{id: string}>(await f.request(f.admin, project + '/components', 'POST', {
    name: 'Сверка пломб', defaultAssignee: 'componentLead', leadId: f.admin.id,
  }), 201);
  const extensions = {components: [component.id]};
  const create = async (title: string, statusId?: string) => response<{key: string; hiddenBySecurity: true}>(
    await f.request(f.member, f.list, 'POST', {title, statusId, extensions}), 201);
  const open = await create('Пересчитать пломбы в холодном складе');
  const closed = await create('Закрыть сверку принятых пломб', target.id);
  assert.equal(open.hiddenBySecurity, true);
  assert.equal(closed.hiddenBySecurity, true);
  const [before, after] = await Promise.all([open, closed].map(async issue => response<Issue>(
    await f.request(f.admin, '/issues/' + issue.key), 200)));
  assert.equal(before!.assigneeId, f.admin.id);
  assert.equal(after!.statusId, target.id);
  assert.equal(after!.assigneeId, null);
});

test('a paused security migration keeps old restrictions closed and new subtasks inherit the replacement', async t => {
  const f = await setup(t);
  const legacy = await response<Association>(await f.request(f.admin, association(f.main.id)), 200);
  assert.equal(legacy.schemeId, null);
  const level = await response<{id: string}>(
    await f.request(f.admin, projectPath(f.main.id), 'POST', {name: 'Старая служебная группа', principals: ['role:admin']}), 201);
  const parent = await f.newIssue(f.main.id, 'Расследовать расхождение в журнале');
  const deleted = await f.newIssue(f.main.id, 'Прежнее расследование накладных');
  for (const item of [parent, deleted])
    await response(await f.request(f.admin, issuePath(item) + '/security', 'PUT', {levelId: level.id}), 204);
  await response(await f.request(f.admin, issuePath(deleted), 'DELETE'), 204);
  const target = {id: randomUUID(), name: 'Рассмотрение службой безопасности', principals: ['role:admin', 'role:member']};
  const scheme = await f.createScheme({name: 'Контроль складских накладных', levels: [target], defaultLevelId: null});
  await rejected(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: scheme.id}),
    409, 'SECURITY_LEVEL_REPLACEMENT_REQUIRED');
  const impact = await response<{levels: {id: string}[]}>(await f.request(f.admin,
    association(f.main.id) + '/impact?schemeId=' + scheme.id), 200);
  assert.deepEqual(impact.levels.map(level => level.id), [level.id]);
  const worker = await f.db.pool.connect();
  try {
    await worker.query("SELECT pg_advisory_lock(hashtext('permission-levels.migrations'))");
    const changed = await response<Association>(await f.request(f.admin, association(f.main.id), 'PUT',
      {schemeId: scheme.id, replacements: {[level.id]: target.id}}), 200);
    assert.ok(changed.migrationId);
    await rejected(await f.request(f.viewer, issuePath(parent)), 404, 'NOT_FOUND');
    await response<Issue>(await f.request(f.member, issuePath(parent)), 200);
    await rejected(await f.request(f.admin, issuePath(parent) + '/security', 'PUT', {levelId: level.id}),
      404, 'NOT_FOUND');
    const {rows: [type]} = await f.db.pool.query<{id: string}>(
      'SELECT id FROM issue_types WHERE project_id=$1 AND subtask', [f.main.id]);
    const child = await f.newIssue(f.main.id, 'Проверить штампы в документах', {typeId: type!.id, parentId: parent.id});
    const issueSecurity = await response<IssueLevelSelection>(
      await f.request(f.admin, issuePath(child) + '/security'), 200);
    assert.notEqual(issueSecurity.levelId, level.id);
    assert.equal(issueSecurity.level?.name, target.name);
    await rejected(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: null}),
      409, 'SECURITY_SCHEME_MIGRATING');
    await f.db.pool.query(`CREATE FUNCTION test_fail_security_transfer() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.security_level_id IS DISTINCT FROM NEW.security_level_id THEN
          RAISE EXCEPTION 'test-only transfer failure';
        END IF;
        RETURN NEW;
      END
    $$;
    CREATE TRIGGER test_fail_security_transfer BEFORE UPDATE ON issues
      FOR EACH ROW EXECUTE FUNCTION test_fail_security_transfer();`);
    await f.db.pool.query('UPDATE issue_security_migrations SET attempts=7 WHERE id=$1', [changed.migrationId]);
    await worker.query("SELECT pg_advisory_unlock(hashtext('permission-levels.migrations'))");
    const migrationPath = base + '/migrations/' + changed.migrationId;
    const deadline = Date.now() + 10_000;
    const waitFor = async (state: string) => {
      for (;;) {
        const result = await response<{state: string; processed: number; errorCode: string | null}>(
          await f.request(f.admin, migrationPath), 200);
        if (result.state === state) return result;
        assert.ok(Date.now() < deadline, 'security migration reached ' + state);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    };
    const failed = await waitFor('failed');
    assert.equal(failed.processed, 0);
    assert.equal(failed.errorCode, 'SECURITY_MIGRATION_BATCH_FAILED');
    await rejected(await f.request(f.viewer, issuePath(parent)), 404, 'NOT_FOUND');
    await response<Issue>(await f.request(f.member, issuePath(parent)), 200);
    await rejected(await f.request(f.member, migrationPath + '/retry', 'POST'), 403, 'FORBIDDEN');
    await f.db.pool.query('DROP TRIGGER test_fail_security_transfer ON issues');
    await response(await f.request(f.admin, migrationPath + '/retry', 'POST'), 200);
    const migrated = await waitFor('completed');
    assert.equal(migrated.processed, 2);
    await rejected(await f.request(f.admin, migrationPath + '/retry', 'POST'), 409, 'SECURITY_MIGRATION_NOT_FAILED');
    const {rows} = await f.db.pool.query(
      "SELECT issue_id,old_value,new_value FROM issue_history WHERE field='securityLevelId' AND old_value=to_jsonb($1::uuid)",
      [level.id],
    );
    assert.deepEqual(rows.map(({issue_id}) => issue_id).sort(), [parent.id, deleted.id].sort());
    assert.ok(rows.every(({new_value}) => new_value === issueSecurity.levelId));
  } finally {
    await worker.query("SELECT pg_advisory_unlock(hashtext('permission-levels.migrations'))");
    worker.release();
  }
});

test('level filters follow paused replacements and newly authorized readers see the previous level in history', async t => {
  const f = await setup(t);
  const original = async (name: string) => response<{id: string}>(await f.request(f.admin, projectPath(f.main.id), 'POST',
    {name, principals: ['role:admin']}), 201);
  const oldName = 'Старый уровень расследований';
  const removedName = 'Бухгалтерия до слияния';
  const old = await original(oldName);
  const removed = await original(removedName);
  const restricted = await f.newIssue(f.main.id, 'Сверить расхождения палет', {securityLevelId: old.id});
  const alsoRestricted = await f.newIssue(f.main.id, 'Сверить остатки на холодном складе', {securityLevelId: old.id});
  const opened = await f.newIssue(f.main.id, 'Согласовать закрытие смены', {securityLevelId: removed.id});
  const activity = issuePath(opened) + '/activity?kind=history';
  const denied = await response(await f.request(f.viewer, '/issues/SHIP-999999/activity?kind=history'), 404);
  assert.deepEqual(await response(await f.request(f.viewer, activity), 404), denied);
  const target = {id: randomUUID(), name: 'Служба безопасности', principals: ['role:admin', 'role:member']};
  const scheme = await f.createScheme({name: 'Схема безопасности склада', levels: [target], defaultLevelId: null});
  const keys = async (who: typeof f.member, q: string) => {
    const page = await response<{items: {key: string}[]; count: number}>(await f.request(who,
      '/query/search?' + new URLSearchParams({q, limit: '50'})), 200);
    assert.equal(page.count, page.items.length);
    return page.items.map(issue => issue.key);
  };
  const verify = async () => {
    const expected = [alsoRestricted.key, restricted.key];
    for (const value of [`"${target.name.toUpperCase()}"`, `"${target.id}"`])
      assert.deepEqual(await keys(f.member, 'project = SHIP AND level = ' + value + ' ORDER BY level DESC, rank DESC'), expected);
    assert.deepEqual(await keys(f.member, 'level = "' + oldName + '"'), []);
    assert.deepEqual(await keys(f.member, 'level != "' + target.name + '"'), []);
    assert.deepEqual(await keys(f.member, 'level NOT IN (empty, "Другая смена") ORDER BY rank DESC'), expected);
    assert.deepEqual(await keys(f.member, 'level IS NOT EMPTY ORDER BY rank DESC'), expected);
    assert.deepEqual(await keys(f.member, 'NOT (level = "' + target.name + '") ORDER BY level'), [opened.key]);
    assert.deepEqual(await keys(f.member, 'level IS EMPTY'), [opened.key]);
    assert.deepEqual(await keys(f.member, 'project = SHIP ORDER BY level DESC NULLS LAST, rank DESC'), [...expected, opened.key]);
    const q = 'project = SHIP AND level = "' + target.name + '" ORDER BY level, rank DESC';
    const search = async (cursor?: string) => response<{items: {key: string}[]; count: number; nextCursor: string | null}>(
      await f.request(f.member, '/query/search?' + new URLSearchParams({q, limit: '1', ...(cursor && {cursor})})), 200);
    const first = await search();
    assert.deepEqual(first.items.map(issue => issue.key), [expected[0]]);
    assert.equal(first.count, expected.length);
    assert.ok(first.nextCursor);
    const remaining = await search(first.nextCursor);
    assert.deepEqual(remaining.items.map(issue => issue.key), [expected[1]]);
    assert.equal(remaining.count, expected.length);
    assert.equal(remaining.nextCursor, null);
    assert.deepEqual(await keys(f.viewer, 'level != "Другая смена" ORDER BY level'), []);
    assert.deepEqual(await keys(f.viewer, 'level IN (empty, "' + target.name + '")'), [opened.key]);
    assert.deepEqual(await keys(f.outsider, 'project = SHIP ORDER BY level'), []);
    assert.deepEqual(await response(await f.request(f.viewer, issuePath(restricted) + '/activity?kind=history'), 404), denied);
  };
  const lock = await f.db.pool.connect();
  let changed: Association;
  try {
    await lock.query("SELECT pg_advisory_lock(hashtext('permission-levels.migrations'))");
    changed = await response<Association>(await f.request(f.admin, association(f.main.id), 'PUT',
      {schemeId: scheme.id, replacements: {[old.id]: target.id, [removed.id]: null}}), 200);
    assert.ok(changed.migrationId);
    await verify();
    await rejected(await f.request(f.admin, f.list, 'POST', {title: 'Устаревший уровень', securityLevelId: old.id}), 404, 'NOT_FOUND');
    await rejected(await f.request(f.admin, association(f.main.id), 'PUT', {schemeId: null}), 409, 'SECURITY_SCHEME_MIGRATING');
  } finally {
    await lock.query("SELECT pg_advisory_unlock_all()");
    lock.release();
  }
  const deadline = Date.now() + 10_000;
  for (;;) {
    const status = await response<{state: string; processed: number}>(await f.request(f.admin,
      base + '/migrations/' + changed.migrationId), 200);
    if (status.state === 'completed') {
      assert.equal(status.processed, 3);
      break;
    }
    assert.ok(status.state !== 'failed' && Date.now() < deadline, 'The transfer completes');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  await verify();
  const {items} = await response<{items: IssueActivityItem[]}>(await f.request(f.viewer, activity), 200);
  assert.ok(items.some(item => item.kind === 'history' && item.history.field === 'securityLevelId'
    && item.history.before === removedName && item.history.after === null));
});

test('a level sort cursor remains valid when a second level adds another sort rank', async t => {
  const f = await setup(t);
  const grant = async (name: string) => response<{id: string}>(await f.request(f.admin, projectPath(f.main.id), 'POST',
    {name, principals: ['role:admin', 'role:member']}), 201);
  const procurement = await grant('Закупки');
  const first = await f.newIssue(f.main.id, 'Согласовать закупку палет', {securityLevelId: procurement.id});
  const second = await f.newIssue(f.main.id, 'Пересчитать палеты на терминале', {securityLevelId: procurement.id});
  const q = 'project = SHIP AND level != "Архив" ORDER BY level ASC, rank ASC';
  type Page = {items: {key: string}[]; count: number; nextCursor: string | null};
  const search = async (limit: string, cursor?: string) => response<Page>(
    await f.request(f.member, '/query/search?' + new URLSearchParams({q, limit, ...(cursor && {cursor})})), 200);
  const page = await search('1');
  assert.deepEqual(page.items.map(issue => issue.key), [first.key]);
  assert.equal(page.count, 2);
  assert.ok(page.nextCursor);
  const logistics = await grant('Логистика');
  const third = await f.newIssue(f.main.id, 'Оформить маршрут для терминала', {securityLevelId: logistics.id});
  const remaining = await search('2', page.nextCursor);
  assert.deepEqual(remaining.items.map(issue => issue.key), [second.key, third.key]);
  assert.equal(remaining.count, 3);
  assert.equal(remaining.nextCursor, null);
});

test('removing an occupied shared level requires a mapping and applies one change to all associated projects', async t => {
  const f = await setup(t);
  const other = await f.project('TRUCK');
  const previous = {id: randomUUID(), name: 'Режим до проверки', principals: ['role:admin']};
  const target = {id: randomUUID(), name: 'Допуск старших смен', principals: ['role:admin', 'role:member']};
  const config = {name: 'Служебные материалы парка', description: '', levels: [previous, target], defaultLevelId: previous.id};
  const shared = await f.createScheme(config);
  const addresses = [f.main.id, other.id].map(association);
  for (const address of addresses)
    await response(await f.request(f.admin, address, 'PUT', {schemeId: shared.id}), 200);
  const issues = [
    await f.newIssue(f.main.id, 'Проверить повреждения на погрузке'),
    await f.newIssue(other.id, 'Подготовить служебный протокол'),
  ];
  const replaced = {...config, version: shared.version, levels: [target], defaultLevelId: target.id};
  const path = base + '/' + shared.id;
  const missing = await response<{error: {code: string; details: {levelId: string}}}>(
    await f.request(f.admin, path, 'PUT', replaced), 409);
  assert.equal(missing.error.code, 'SECURITY_LEVEL_REPLACEMENT_REQUIRED');
  assert.equal(missing.error.details.levelId, previous.id);
  const current = await response<IssueLevelSelection>(await f.request(f.admin, issuePath(issues[0]!) + '/security'), 200);
  assert.equal(current.level?.name, previous.name);
  const accepted = await response<{migrationId: string}>(await f.request(f.admin, path, 'PUT',
    {...replaced, replacements: {[previous.id]: null}}), 200);
  assert.ok(accepted.migrationId);
  await response<Issue>(await f.request(f.viewer, issuePath(issues[0]!)), 200);
  await rejected(await f.request(f.outsider, issuePath(issues[1]!)), 404, 'NOT_FOUND');
  const statusPath = base + '/migrations/' + accepted.migrationId;
  const deadline = Date.now() + 10_000;
  for (;;) {
    const result = await response<{state: string; processed: number}>(await f.request(f.admin, statusPath), 200);
    if (result.state === 'completed') {
      assert.equal(result.processed, 2);
      break;
    }
    assert.notEqual(result.state, 'failed');
    assert.ok(Date.now() < deadline, 'Shared level deletion completed');
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  for (const issue of issues) {
    const security = await response<IssueLevelSelection>(await f.request(f.admin, issuePath(issue) + '/security'), 200);
    assert.equal(security.levelId, null);
  }
  const {rows} = await f.db.pool.query<{payload: {projectIds: string[]}}>(
    "SELECT payload FROM outbox_events WHERE type='permission-levels.scheme.changed' AND payload->>'schemeId'=$1 AND payload->>'operation'='updated'",
    [shared.id],
  );
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0]!.payload.projectIds.sort(), [f.main.id, other.id].sort());
});
