import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {test} from 'node:test';
import type {Issue, IssueConfigProject, IssueOptions} from '@taskcup/shared';
import {createApp} from '../src/bootstrap';
import {IssueConfigMigrationWorker} from '../src/modules/issue-config/migration-worker';
import {issueConfigRoot as root, waitForIssueConfigMigration} from './fixtures/issue-config-migration';
import {issueFixture, rejected, response} from './issues-fixture';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Entry = {id: string; name: string; version: number; outwardKey: string; level?: string};
async function adminFixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.outsider.id]);
  return f;
}
const entries = async (f: Fixture, kind: string) => (await response<{items: Entry[]}>(
  await f.request(f.outsider, root + '/' + kind), 200)).items;

test('retiring priority queues one durable job and blocks new use while paused', async t => {
  const f = await adminFixture(t);
  const replacementId = (await entries(f, 'priorities'))[0]!.id;
  const source = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST',
    {name: 'До закрытия северного терминала'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Обновить пропуск подрядчика', priorityId: source.id}), 201);
  const connection = await f.db.pool.connect();
  let migrationId: string;
  try {
    await connection.query("SELECT pg_advisory_lock(hashtext('issue-config.migrations'))");
    ({migrationId} = await response<{migrationId: string}>(await f.request(f.outsider,
      root + '/priorities/' + source.id + '?replacementId=' + replacementId, 'DELETE'), 202));
    const path = root + '/migrations/' + migrationId;
    const queued = await response<{processed: number; total: number}>(await f.request(f.outsider, path), 200);
    assert.deepEqual([queued.processed, queued.total], [0, 1]);
    await rejected(await f.request(f.admin, path), 403, 'FORBIDDEN');
    await rejected(await f.request(f.outsider, root + '/migrations/garbage'), 400, 'INVALID_INPUT');
    await rejected(await f.request(f.outsider, root + '/migrations/' + randomUUID()), 404, 'NOT_FOUND');
    await rejected(await f.request(f.member, f.list, 'POST',
      {title: 'Недоступный приоритет', priorityId: source.id}), 409, 'ISSUE_CONFIG_MIGRATING');
    await rejected(await f.request(f.member, '/issues/' + issue.key, 'PATCH',
      {priorityId: source.id}), 409, 'ISSUE_CONFIG_MIGRATING');
    await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {title: 'Пропуск согласован'}), 200);
    await rejected(await f.request(f.outsider, root + '/priorities/' + replacementId + '?replacementId=' + source.id,
      'DELETE'), 409, 'ISSUE_CONFIG_MIGRATING');
  } finally {
    await connection.query("SELECT pg_advisory_unlock(hashtext('issue-config.migrations'))");
    connection.release();
  }
  const done = await waitForIssueConfigMigration(f, migrationId!);
  assert.equal(done.processed, 1);
  const moved = await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200);
  assert.equal(moved.priorityId, replacementId);
  assert.equal(moved.title, 'Пропуск согласован');
  const history = await f.db.pool.query("SELECT 1 FROM issue_history WHERE issue_id=$1 AND field='priorityId'", [issue.id]);
  assert.equal(history.rowCount, 1);
  const events = await f.db.pool.query("SELECT 1 FROM outbox_events WHERE type LIKE 'issue-config.%' AND payload->>'operation'='deleted'");
  assert.equal(events.rowCount, 1);
});

test('project admin cannot change a scheme that contains a hidden issue', async t => {
  const f = await adminFixture(t);
  const current = await response<IssueConfigProject>(await f.request(f.admin, '/projects/' + f.main.id + '/issue-config'), 200);
  const task = current.types.find(x => x.name === 'Задача')!;
  const bug = current.types.find(x => x.name === 'Баг')!;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Перерасчёт зарплаты курьеров', typeId: bug.id}), 201);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Бухгалтерия',ARRAY[$2]) RETURNING id", [f.main.id, 'user:' + f.member.id]);
  await f.db.pool.query('UPDATE issues SET security_level_id=$1 WHERE id=$2', [level!.id, issue.id]);
  await rejected(await f.request(f.admin, '/issues/' + issue.key), 404, 'NOT_FOUND');
  const scheme = await response<Entry>(await f.request(f.outsider, root + '/type-schemes', 'POST',
    {name: 'Схема обработки доставки', memberIds: [task.id], defaultId: task.id}), 201);
  const path = '/projects/' + f.main.id + '/issue-config';
  const input = {typeSchemeId: scheme.id, prioritySchemeId: current.prioritySchemeId};
  const replacements = {typeReplacements: {[bug.id]: task.id}};
  for (const actor of [f.admin, f.member]) {
    await rejected(await f.request(actor, path, 'PUT', input), 403, 'FORBIDDEN');
    await rejected(await f.request(actor, path, 'PUT', {...input, ...replacements}), 403, 'FORBIDDEN');
    await rejected(await f.request(actor, path, 'PUT', {...input, version: -1}), 403, 'FORBIDDEN');
  }
  await rejected(await f.request(f.outsider, path, 'PUT', {...input, version: -1}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, '/projects/' + randomUUID() + '/issue-config', 'PUT', input), 404,
    'NOT_FOUND');
  const result = await response<IssueConfigProject & {migrationId: string}>(await f.request(f.outsider, path, 'PUT',
    {...input, ...replacements}), 200);
  await waitForIssueConfigMigration(f, result.migrationId);
  assert.equal((await response<Issue>(await f.request(f.member, '/issues/' + issue.key), 200)).type.catalogueId, task.id);
  const history = await f.db.pool.query("SELECT actor_id FROM issue_history WHERE issue_id=$1 AND field='typeId'", [issue.id]);
  assert.deepEqual(history.rows, [{actor_id: f.outsider.id}]);
});

test('reuse case-insensitive names after catalogue deletion without reusing identity', async t => {
  const f = await adminFixture(t);
  for (const [kind, input] of [
    ['priorities', {name: 'Срочно до обеда'}],
    ['types', {name: 'Инцидент склада', level: 'standard'}],
    ['resolutions', {name: 'Отклонено заказчиком'}],
    ['link-types', {name: 'Зависимость от склада', outward: 'Зависит от', inward: 'Требуется для'}],
  ] as const) {
    const previous = await response<Entry>(await f.request(f.outsider, root + '/' + kind, 'POST', input), 201);
    await response(await f.request(f.outsider, root + '/' + kind + '/' + previous.id, 'DELETE'), 204);
    const sameName = kind === 'types' ? input.name : input.name.toLowerCase();
    const current = await response<Entry>(await f.request(f.outsider, root + '/' + kind, 'POST',
      {...input, name: sameName}), 201);
    assert.notEqual(previous.id, current.id);
  }
});

test('TQL resolution names, aliases and lists with empty values return matching issues', async t => {
  const f = await adminFixture(t);
  const open = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Проверить накладную'}), 201);
  const done = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Документы получены'}), 201);
  const declined = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Дубликат заявки снят'}), 201);
  await f.db.pool.query("UPDATE issues SET workflow_resolution='done' WHERE id=$1", [done.id]);
  await f.db.pool.query("UPDATE issues SET workflow_resolution='wont_do' WHERE id=$1", [declined.id]);
  for (const [q, ids] of [
    ['resolution = Unresolved', [open.id]], ['resolution IS EMPTY', [open.id]], ['resolution = "Unresolved"', [open.id]],
    ['resolution in (Unresolved, Готово)', [open.id, done.id]], ['resolution = Done', [done.id]],
    ['resolution = "Won\'t Do"', [declined.id]], ['resolution = "Не будет сделано"', [declined.id]],
  ] as const) {
    const found = await response<{items: {id: string}[]}>(await f.request(f.viewer,
      '/query/search?' + new URLSearchParams({q})), 200);
    assert.deepEqual(found.items.map(issue => issue.id).sort(), [...ids].sort(), q);
  }
  const suggestions = await response<{options: {value: string; label: string}[]}>(await f.request(f.viewer,
    '/query/suggestions?field=resolution&prefix=Unres'), 200);
  assert.deepEqual(suggestions.options, [{value: 'Unresolved', label: 'Unresolved'}]);
});

test('project list and TQL use the same global priority order', async t => {
  const f = await adminFixture(t);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'admin')", [f.main.id, f.outsider.id]);
  const priorities = await entries(f, 'priorities');
  const high = priorities.find(priority => priority.name === 'Наивысший')!;
  const low = priorities.find(priority => priority.name === 'Низкий')!;
  const scheme = await response<Entry>(await f.request(f.outsider, root + '/priority-schemes', 'POST',
    {name: 'Схема разгрузки', memberIds: [low.id, high.id], defaultId: low.id}), 201);
  const path = '/projects/' + f.main.id + '/issue-config';
  const current = await response<IssueConfigProject>(await f.request(f.outsider, path), 200);
  await response(await f.request(f.outsider, path, 'PUT', {typeSchemeId: current.typeSchemeId, prioritySchemeId: scheme.id}), 200);
  for (const [title, priority] of [['Проверка после смены', low], ['Разблокировать ворота', high]] as const)
    await response(await f.request(f.member, f.list, 'POST', {title, priorityId: priority.id}), 201);
  const list = await response<{items: Issue[]}>(await f.request(f.viewer, f.list + '?sort=priority&direction=asc'), 200);
  const tql = await response<{items: Issue[]}>(await f.request(f.viewer, '/query/search?' + new URLSearchParams({
    q: 'ORDER BY priority ASC',
  })), 200);
  assert.deepEqual(list.items.map(i => i.id), tql.items.map(i => i.id));
  assert.equal(list.items[0]!.priorityId, high.id);
});

test('usage preview counts only actor-visible issues and rejects malformed ids', async t => {
  const f = await adminFixture(t);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, f.outsider.id]);
  const priority = (await entries(f, 'priorities'))[0]!;
  for (const title of ['Выдача накладной', 'Персональные начисления'])
    await response(await f.request(f.member, f.list, 'POST', {title, priorityId: priority.id}), 201);
  const {rows: [level]} = await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Бухгалтерия',ARRAY[$2]) RETURNING id", [f.main.id, 'user:' + f.member.id]);
  await f.db.pool.query("UPDATE issues SET security_level_id=$1 WHERE title='Персональные начисления'", [level!.id]);
  const usage = root + '/priorities/' + priority.id + '/usage';
  const visible = await response<{issueCount: number; needsReplacement: boolean}>(await f.request(f.outsider, usage), 200);
  assert.equal(visible.issueCount, 1);
  assert.equal(visible.needsReplacement, true);
  await rejected(await f.request(f.admin, usage), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, root + '/priorities/broken/usage'), 400, 'INVALID_INPUT');
});

test('field context prevents removal and unavailable types are rejected', async t => {
  const f = await adminFixture(t);
  const opts = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const source = opts.types.find(type => type.name === 'Подзадача')!;
  const spare = await response<Entry>(await f.request(f.outsider, root + '/types', 'POST',
    {name: 'Проверка листа погрузки', level: 'subtask'}), 201);
  const path = '/projects/' + f.main.id + '/custom-fields';
  await response(await f.request(f.admin, path, 'POST', {name: 'Время сверки', kind: 'text', typeIds: [source.id]}), 201);
  const sourcePath = root + '/types/' + source.catalogueId;
  await rejected(await f.request(f.outsider, sourcePath, 'DELETE'), 409, 'ISSUE_CONFIG_CONTEXT_IN_USE');
  await rejected(await f.request(f.outsider, sourcePath + '?replacementId=' + spare.id,
    'DELETE'), 409, 'ISSUE_CONFIG_CONTEXT_IN_USE');
  const settings = '/projects/' + f.main.id + '/issue-config';
  const config = await response<IssueConfigProject>(await f.request(f.admin, settings), 200);
  const ordinary = config.types.find(type => type.name === 'Задача')!;
  const withoutSubtasks = await response<Entry>(await f.request(f.outsider, root + '/type-schemes', 'POST',
    {name: 'Приёмка без подзадач', memberIds: [ordinary.id], defaultId: ordinary.id}), 201);
  await rejected(await f.request(f.outsider, settings, 'PUT',
    {typeSchemeId: withoutSubtasks.id, prioritySchemeId: config.prioritySchemeId}), 409, 'ISSUE_CONFIG_CONTEXT_IN_USE');
  const {rows: [local]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issue_types WHERE catalogue_id=$1 AND project_id=$2', [spare.id, f.main.id]);
  await response(await f.request(f.outsider, root + '/types/' + spare.id, 'DELETE'), 204);
  await rejected(await f.request(f.admin, path, 'POST', {name: 'Зона склада', kind: 'text', typeIds: [local!.id]}),
    404, 'NOT_FOUND');
});

test('an interrupted batch resumes across two API replicas without duplicate history or events', async t => {
  const f = await adminFixture(t);
  await f.app.get(IssueConfigMigrationWorker).onModuleDestroy();
  const replacementId = (await entries(f, 'priorities'))[0]!.id;
  const source = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST',
    {name: 'До закрытия погрузочного терминала'}), 201);
  const sample = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Проверить пропуска у водителя', priorityId: source.id}), 201);
  await f.db.pool.query(
    `INSERT INTO issues(project_id,number,type_id,status_id,priority_id,title,author_id)
     SELECT s.project_id,n,s.type_id,s.status_id,s.priority_id,'Осмотр грузового отсека № ' || n,s.author_id
     FROM issues s CROSS JOIN generate_series(2,1100) n WHERE s.id=$1`, [sample.id],
  );
  const {rows: [later]} = await f.db.pool.query<{id: string}>(
    'SELECT id FROM issues WHERE project_id=$1 ORDER BY id OFFSET 750 LIMIT 1', [f.main.id],
  );
  const lock = 8351890;
  await f.db.pool.query(`CREATE FUNCTION test_pause_issue_migration() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF old.id='${later!.id}' AND old.priority_id IS DISTINCT FROM new.priority_id THEN
        PERFORM pg_advisory_xact_lock(${lock});
      END IF;
      RETURN new;
    END $$;
    CREATE TRIGGER test_pause_issue_migration BEFORE UPDATE ON issues
      FOR EACH ROW EXECUTE FUNCTION test_pause_issue_migration()`);
  const blocker = await f.db.pool.connect();
  const replicas: Awaited<ReturnType<typeof createApp>>[] = [];
  try {
    await blocker.query('SELECT pg_advisory_lock($1)', [lock]);
    const {migrationId} = await response<{migrationId: string}>(await f.request(f.outsider,
      root + '/priorities/' + source.id + '?replacementId=' + replacementId, 'DELETE'), 202);
    const child = fork('test/fixtures/issue-config-replica.ts', {execArgv: ['--import', 'tsx']});
    const exited = once(child, 'exit');
    let committed = 0;
    try {
      const [ready] = await once(child, 'message', {signal: AbortSignal.timeout(10_000)});
      assert.equal(ready, 'ready');
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        const {rows: [waiting]} = await f.db.pool.query<{blocked: boolean; processed: number}>(
          `SELECT processed, EXISTS(SELECT 1 FROM pg_locks
            WHERE locktype='advisory' AND classid=0 AND objid=$2 AND NOT granted
              AND database=(SELECT oid FROM pg_database WHERE datname=current_database())) AS blocked
            FROM issue_config_migrations WHERE id=$1`, [migrationId, lock],
        );
        if (waiting!.blocked) {
          committed = waiting!.processed;
          break;
        }
        await delay(15);
      }
      assert.ok(committed > 0 && committed < 1100, 'a replica must be interrupted after a committed batch');
    } finally {
      child.kill('SIGKILL');
      await exited;
    }
    const {rows: [checkpoint]} = await f.db.pool.query<{count: number}>(
      'SELECT count(*)::int FROM issues WHERE project_id=$1 AND priority_id=$2', [f.main.id, replacementId],
    );
    assert.equal(checkpoint!.count, committed);
    await blocker.query('SELECT pg_advisory_unlock($1)', [lock]);
    for (let index = 0; index < 2; index++) {
      const replica = await createApp();
      replicas.push(replica);
      await replica.listen(0, '127.0.0.1');
    }

    const finished = await waitForIssueConfigMigration(f, migrationId);
    assert.deepEqual([finished.total, finished.processed], [1100, 1100]);
    const histories = await f.db.pool.query(`SELECT count(*)::int AS rows,count(DISTINCT issue_id)::int AS issues
      FROM issue_history WHERE field='priorityId' AND actor_id=$1`, [f.outsider.id]);
    assert.deepEqual(histories.rows, [{rows: 1100, issues: 1100}]);
    const {rowCount} = await f.db.pool.query(`SELECT 1 FROM outbox_events WHERE type='issue-config.catalogue.changed'
      AND payload->>'configurationId'=$1 AND payload->>'operation'='deleted'`, [source.id]);
    assert.equal(rowCount, 1);
  } finally {
    await blocker.query('SELECT pg_advisory_unlock($1)', [lock]);
    blocker.release();
    for (const replica of replicas) await replica.close();
  }
});

test('a failed transfer blocks writes to its source and can be retried after recovery', async t => {
  const f = await adminFixture(t);
  const replacementId = (await entries(f, 'priorities'))[0]!.id;
  const source = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST',
    {name: 'До выдачи накладных на терминале'}), 201);
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Сверить итог рейса с бухгалтерией', priorityId: source.id}), 201);
  await f.db.pool.query(`CREATE FUNCTION test_break_issue_migration() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF OLD.id='${issue.id}' AND OLD.priority_id IS DISTINCT FROM NEW.priority_id THEN
        RAISE EXCEPTION 'injected migration failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER test_break_issue_migration BEFORE UPDATE ON issues
      FOR EACH ROW EXECUTE FUNCTION test_break_issue_migration()`);
  const {migrationId} = await response<{migrationId: string}>(await f.request(f.outsider,
    root + '/priorities/' + source.id + '?replacementId=' + replacementId, 'DELETE'), 202);
  // Start from the last retry because the production backoff need not elapse in a test.
  await f.db.pool.query('UPDATE issue_config_migrations SET attempts=7,ready_at=now() WHERE id=$1', [migrationId]);
  const path = root + '/migrations/' + migrationId;
  const deadline = Date.now() + 5000;
  while (true) {
    const job = await response<{state: string; processed: number; errorCode: string}>(await f.request(f.outsider, path), 200);
    if (job.state === 'failed') {
      assert.deepEqual([job.processed, job.errorCode], [0, 'ISSUE_CONFIG_BATCH_FAILED']);
      break;
    }
    assert.ok(Date.now() < deadline, 'failed job reached its retry budget');
    await delay(30);
  }
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200)).priorityId, source.id);
  await rejected(await f.request(f.member, f.list, 'POST', {title: 'Не использовать выбывающий приоритет', priorityId: source.id}),
    409, 'ISSUE_CONFIG_MIGRATING');
  await rejected(await f.request(f.admin, path + '/retry', 'POST', {}), 403, 'FORBIDDEN');
  await rejected(await f.request(f.outsider, path + '/retry', 'POST', {unexpected: true}), 400, 'INVALID_INPUT');
  await f.db.pool.query('DROP TRIGGER test_break_issue_migration ON issues');
  await response(await f.request(f.outsider, path + '/retry', 'POST', {}), 204);
  await waitForIssueConfigMigration(f, migrationId);
  assert.equal((await response<Issue>(await f.request(f.viewer, '/issues/' + issue.key), 200)).priorityId, replacementId);
  await rejected(await f.request(f.outsider, path + '/retry', 'POST', {}), 409, 'ISSUE_CONFIG_MIGRATING');
});

test('concurrent issue writes and priority retirement cannot leave a retired reference', async t => {
  const f = await adminFixture(t);
  const replacementId = (await entries(f, 'priorities'))[0]!.id;
  const source = await response<Entry>(await f.request(f.outsider, root + '/priorities', 'POST', {name: 'Срочная отгрузка'}), 201);
  const seeds = [];
  for (let i = 0; i < 10; i++) seeds.push(await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Сверить груз партии ' + i, priorityId: i % 2 ? replacementId : source.id}), 201));
  const creating = (i: number) => f.request(f.member, f.list, 'POST', {title: 'Партия после досмотра ' + i, priorityId: source.id});
  const patching = (issue: Issue) => f.request(f.member, '/issues/' + issue.key, 'PATCH', {priorityId: source.id});
  const retire = f.request(f.outsider, root + '/priorities/' + source.id + '?replacementId=' + replacementId, 'DELETE');
  const results = await Promise.all([
    ...seeds.map((_, i) => creating(i)),
    ...seeds.map(patching),
  ]);
  const {migrationId} = await response<{migrationId: string}>(await retire, 202);
  for (const [index, result] of results.entries()) {
    if (result.ok) await response(result, index < seeds.length ? 201 : 200);
    else if (result.status === 409) await rejected(result, 409, 'ISSUE_CONFIG_MIGRATING');
    else await rejected(result, 404, 'NOT_FOUND');
  }
  const done = await waitForIssueConfigMigration(f, migrationId);
  const {rows: [state]} = await f.db.pool.query(`SELECT retired_at IS NOT NULL AS retired,
    (SELECT count(*)::int FROM issues WHERE priority_id=$1) AS remaining FROM issue_priorities WHERE id=$1`, [source.id]);
  assert.deepEqual(state, {retired: true, remaining: 0});
  const history = await f.db.pool.query(
    "SELECT count(*)::int FROM issue_history WHERE field='priorityId' AND actor_id=$1", [f.outsider.id]);
  assert.equal(history.rows[0]?.count, done.processed);
});

test('link creations racing plain retirement either persist or receive not found', async t => {
  const f = await adminFixture(t);
  const linkTypes = root + '/link-types';
  const linkType = await response<Entry>(await f.request(f.outsider, linkTypes, 'POST',
    {name: 'Поставка', outward: 'Поставляет для', inward: 'Получает от'}), 201);
  const issues: Issue[] = [];
  for (let i = 0; i < 12; i++) issues.push(await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Проверить сборку грузовой рампы ' + i}), 201));
  const create = issues.slice(0, -1).map((issue, index) => f.request(f.member, '/issues/' + issue.key + '/links', 'POST',
    {targetKey: issues[index + 1]!.key, type: linkType.outwardKey}));
  const [retired, ...links] = await Promise.all([f.request(f.outsider, linkTypes + '/' + linkType.id, 'DELETE'), ...create]);
  const {rows: [record]} = await f.db.pool.query(`SELECT retired_at IS NOT NULL AS retired,
    (SELECT count(*)::int FROM issue_links WHERE kind=$2) AS links FROM issue_link_types WHERE id=$1`,
    [linkType.id, linkType.outwardKey]);
  if (retired.status === 204) {
    for (const link of links) await rejected(link, 404, 'NOT_FOUND');
    assert.deepEqual(record, {retired: true, links: 0});
  } else {
    await rejected(retired, 409, 'ISSUE_CONFIG_IN_USE');
    for (const link of links) await response(link, 201);
    assert.deepEqual(record, {retired: false, links: links.length});
  }
});

test('deleting the last unused subtask type is allowed and malformed edits return 4xx', async t => {
  const f = await adminFixture(t);
  const types = await entries(f, 'types');
  const subtask = types.find(type => type.level === 'subtask')!;
  await response(await f.request(f.outsider, root + '/types/' + subtask.id, 'DELETE'), 204);
  const opts = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  assert.ok(opts.types.every(type => !type.subtask));
  const source = root + '/types/' + types[0]!.id;
  await rejected(await f.request(f.outsider, source + '?replacementId=сломано', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, source + '?version=мусор', 'DELETE'), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, root + '/priorities/' + types[0]!.id + '?replacementId=' + types[1]!.id,
    'DELETE'), 404, 'NOT_FOUND');
  await rejected(await f.request(f.outsider, root + '/type-schemes', 'POST', {}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, source, 'PATCH', {version: 'z'}), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.outsider, root + '/nonsense'), 400, 'INVALID_INPUT');
});

test('legacy issue type IDs, priority history and link directions still filter and sort', async t => {
  const f = await issueFixture(t);
  const options = await response<IssueOptions>(await f.request(f.member, f.options), 200);
  const bug = options.types.find(type => type.name === 'Баг')!;
  const high = options.priorities.find(priority => priority.name === 'Высокий')!;
  const highest = options.priorities.find(priority => priority.name === 'Наивысший')!;
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST',
    {title: 'Баг выгрузки остатков склада', typeId: bug.id, priorityId: high.id}), 201);
  await response(await f.request(f.member, '/issues/' + issue.key, 'PATCH', {priorityId: highest.id}), 200);
  const query = (q: string) => f.request(f.viewer, '/query/search?' + new URLSearchParams({q}));
  for (const q of ['type = Баг', 'type = ' + bug.id, 'priority = Наивысший', 'priority WAS Высокий', 'priority CHANGED',
    'priority in (Высокий, Наивысший) ORDER BY priority DESC']) {
    const result = await response<{items: Issue[]}>(await query(q), 200);
    assert.deepEqual(result.items.map(item => item.id), [issue.id], q);
  }
  for (const q of ['issueLinkType = blocks', 'issueLinkType = "is blocked by"', 'issueLinkType = Blocks',
    'issueLinkType = "relates to"', 'resolution = Done', 'resolution = "Won\'t Do"']) {
    const result = await response<{count: number}>(await query(q), 200);
    assert.equal(result.count, 0, q);
  }
  const list = await response<{items: Issue[]}>(await f.request(f.viewer, f.list + '?typeId=' + bug.id), 200);
  assert.deepEqual(list.items.map(item => item.id), [issue.id]);
});

test('editing an assigned scheme queues one transfer across both projects', async t => {
  const f = await adminFixture(t);
  const second = await f.project('DEPOT', f.admin);
  const resources = [f.main, second].map(project => '/projects/' + project.id);
  const kinds = await entries(f, 'priorities');
  const [{id: first}, {id: last}] = [kinds[0]!, kinds.at(-1)!];
  const base = root + '/priority-schemes';
  const draft = {name: 'Очередь сверки сопроводительных документов', memberIds: [first, last], defaultId: first};
  const scheme = await response<Entry>(await f.request(f.outsider, base, 'POST', draft), 201);
  const issues = [];
  for (const [index, project] of resources.entries()) {
    const current = await response<IssueConfigProject>(await f.request(f.admin, project + '/issue-config'), 200);
    await response(await f.request(f.outsider, project + '/issue-config', 'PUT',
      {typeSchemeId: current.typeSchemeId, prioritySchemeId: scheme.id}), 200);
    issues.push(await response<Issue>(await f.request(f.admin, project + '/issues', 'POST',
      {title: 'Выдать пропуск перевозчику на площадку ' + index, priorityId: first}), 201));
  }
  const update = {...draft, version: scheme.version, memberIds: [last], defaultId: last, replacements: {[first]: last}};
  await rejected(await f.request(f.admin, base + '/' + scheme.id, 'PATCH', update), 403, 'FORBIDDEN');
  const changed = await response<Entry & {migrationId: string}>(await f.request(f.outsider, base + '/' + scheme.id,
    'PATCH', update), 200);
  const done = await waitForIssueConfigMigration(f, changed.migrationId);
  assert.deepEqual([done.processed, done.total], [2, 2]);
  for (const issue of issues)
    assert.equal((await response<Issue>(await f.request(f.admin, '/issues/' + issue.key), 200)).priorityId, last);
  const events = await f.db.pool.query(
    "SELECT payload FROM outbox_events WHERE type='issue-config.catalogue.changed' AND payload->>'configurationId'=$1 AND payload->>'operation'='updated'",
    [scheme.id],
  );
  assert.equal(events.rowCount, 1);
});

test('a field context and scheme assignment cannot both claim the same departing type', async t => {
  const f = await adminFixture(t);
  const path = '/projects/' + f.main.id;
  const config = await response<IssueConfigProject>(await f.request(f.admin, path + '/issue-config'), 200);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const bug = options.types.find(type => type.name === 'Баг')!;
  const task = options.types.find(type => type.name === 'Задача')!;
  const scheme = await response<Entry>(await f.request(f.outsider, root + '/type-schemes', 'POST',
    {name: 'Только сверка отгрузок', memberIds: [task.catalogueId], defaultId: task.catalogueId}), 201);
  const [field, assignment] = await Promise.all([
    f.request(f.admin, path + '/custom-fields', 'POST', {name: 'Участок склада', kind: 'text', typeIds: [bug.id]}),
    f.request(f.outsider, path + '/issue-config', 'PUT', {typeSchemeId: scheme.id, prioritySchemeId: config.prioritySchemeId}),
  ]);
  if (field.status === 201) {
    await response(field, 201);
    await rejected(assignment, 409, 'ISSUE_CONFIG_CONTEXT_IN_USE');
  } else {
    await response(assignment, 200);
    await rejected(field, 404, 'NOT_FOUND');
  }
});
