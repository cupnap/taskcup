import assert from 'node:assert/strict';
import {test, type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import type {PoolClient} from 'pg';
import type {Board, BoardMoveResult, Issue, IssueTransition, WorkflowState} from '@taskcup/shared';
import {issueFixture, rejected, response} from './issues-fixture';

async function fixture(t: TestContext) {
  const f = await issueFixture(t);
  const path = '/projects/' + f.main.id + '/workflow';
  const state = await response<WorkflowState>(await f.request(f.admin, path), 200);
  const [todo, working, done] = state.live.statuses;
  assert.ok(todo && working && done);
  const edge = state.live.workflows[0]!.transitions.find(transition => transition.to === done.id)!;
  async function draft() {
    const fresh = await response<WorkflowState>(await f.request(f.admin, path), 200);
    return f.request(f.admin, path + '/draft', 'PUT', {version: fresh.version, scheme: state.live});
  }
  async function publish() {
    const saved = await response<WorkflowState>(await draft(), 200);
    await response(await f.request(f.admin, path + '/publish', 'POST', {version: saved.version}), 200);
  }
  const create = (title: string) => f.request(f.member, f.list, 'POST', {title}).then(result => response<Issue>(result, 201));
  const edit = (issue: Issue, body: unknown, who = f.member) => f.request(who, '/issues/' + issue.key, 'PATCH', body);
  const read = (issue: Issue) => f.request(f.member, '/issues/' + issue.key);
  return {...f, path, state, edge, todo, working, done, draft, publish, create, edit, read};
}

const importedPattern = String.raw`^(.*)(.*)(.*)\1\2\3$`;

test('draft and publication reject unsafe regex patterns', async t => {
  const f = await fixture(t);
  for (const pattern of [importedPattern, '^(a+)+$', '^.*.*$', '^a+b+$']) {
    f.edge.validators = [{kind: 'regex', field: 'description', pattern}];
    await rejected(await f.draft(), 400, 'WORKFLOW_UNSAFE_REGEX');
  }
  f.edge.validators = [{kind: 'regex', field: 'description', pattern: String.raw`^\[Акт\] [[:digit:]]+$`}];
  const saved = await response<WorkflowState>(await f.draft(), 200);
  await response(await f.request(f.admin, f.path + '/publish', 'POST', {version: saved.version}), 200);
  const issue = await f.create('Сверка поставки');
  await response(await f.edit(issue, {statusId: f.done.id, description: '[Акт] 189', descriptionVersion: issue.descriptionVersion}), 200);
  f.edge.validators = [{kind: 'regex', field: 'description', pattern: importedPattern}];
  await f.db.pool.query('UPDATE workflow_schemes SET draft=$2 WHERE project_id=$1', [f.main.id, f.state.live]);
  const imported = await response<WorkflowState>(await f.request(f.admin, f.path), 200);
  await rejected(await f.request(f.admin, f.path + '/publish', 'POST', {version: imported.version}), 400, 'WORKFLOW_UNSAFE_REGEX');
});

test('imported unsafe regex fails within 300 ms while concurrent reads succeed', async t => {
  const f = await fixture(t);
  const issue = await f.create('Акт сверки');
  // Warm the HTTP connections before the latency measurement.
  await Promise.all([f.read(issue), f.read(issue), f.read(issue)]);
  f.edge.validators = [{kind: 'regex', field: 'description', pattern: importedPattern}];
  await f.db.pool.query('UPDATE workflow_schemes SET live=$2 WHERE project_id=$1', [f.main.id, f.state.live]);
  const start = performance.now();
  const transition = f.edit(issue, {statusId: f.done.id, description: 'a'.repeat(3000) + 'b',
    descriptionVersion: issue.descriptionVersion}).then(async result => ({result, ms: performance.now() - start}));
  await delay(35);
  const concurrent = f.read(issue);
  const [{result, ms}, read] = await Promise.all([transition, concurrent]);
  t.diagnostic('transition ' + result.status + ' in ' + ms.toFixed(1) + ' ms, parallel GET ' + read.status);
  await rejected(result, 422, 'WORKFLOW_UNSAFE_REGEX');
  assert.ok(ms <= 300, 'transition took ' + ms.toFixed(1) + ' ms');
  const stored = await response<Issue>(read, 200);
  assert.equal(stored.statusId, issue.statusId);
  assert.equal(stored.description, issue.description);
});

function interceptRegex(
  f: Awaited<ReturnType<typeof fixture>>, prepare: (sql: string) => string | Promise<string>, observe?: (client: PoolClient, sql: string) => void,
) {
  const queries = new Map<PoolClient, PoolClient['query']>();
  function instrument(client: PoolClient) {
    if (queries.has(client)) return;
    queries.set(client, client.query);
    client.query = new Proxy(client.query, {
      apply(query, receiver, args: unknown[]) {
        const sql = args[0];
        if (typeof sql === 'string') observe?.(client, sql);
        if (typeof sql !== 'string' || !sql.includes('regexp_like(input,patt)'))
          return Reflect.apply(query, receiver, args);
        return Promise.resolve(prepare(sql)).then(statement => Reflect.apply(query, receiver, [statement, ...args.slice(1)]));
      },
    });
  }
  f.db.pool.on('acquire', instrument);
  return () => {
    f.db.pool.off('acquire', instrument);
    for (const [client, query] of queries) client.query = query;
  };
}

test('PostgreSQL cancels a stalled regex without holding issue or workflow locks', async t => {
  const f = await fixture(t);
  const issue = await f.create('Сверка по регулярному выражению');
  f.edge.validators = [{kind: 'regex', field: 'title', pattern: '^Сверка .+$'}];
  await f.publish();
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stop = interceptRegex(f, sql => {
    entered();
    return sql.replace('FROM unnest', 'FROM (SELECT pg_sleep(1)) delay CROSS JOIN unnest');
  });
  const pending = f.edit(issue, {statusId: f.done.id});
  try {
    await Promise.race([started, pending.then(() => assert.fail('Transition returned before attempting the regex'))]);
    const [read] = await Promise.all([
      f.read(issue),
      f.db.pool.query('SELECT version FROM workflow_schemes WHERE project_id=$1 FOR UPDATE NOWAIT', [f.main.id]),
      f.db.pool.query('SELECT id FROM issues WHERE id=$1 FOR UPDATE NOWAIT', [issue.id]),
      f.db.pool.query('SELECT pg_try_advisory_lock(8351961) AS locked').then(async ({rows: [lock]}) => {
        assert.equal(lock?.locked, true, 'The regex check held the issue configuration lock');
        await f.db.pool.query('SELECT pg_advisory_unlock(8351961)');
      }),
    ]);
    await response(read, 200);
    await rejected(await pending, 422, 'WORKFLOW_REGEX_TIMEOUT');
    assert.equal((await response<Issue>(await f.read(issue), 200)).statusId, issue.statusId);
  } finally {
    await pending;
    stop();
  }
});

test('a regex transition evaluates its pattern once inside a single write attempt', async t => {
  const f = await fixture(t);
  const issue = await f.create('Сверка счёта №17');
  f.edge.validators = [{kind: 'regex', field: 'title', pattern: '^Сверка .+$'}];
  await f.publish();
  const statements = new Map<PoolClient, string[]>();
  const stop = interceptRegex(f, sql => sql, (client, sql) => statements.set(client, [...statements.get(client) ?? [], sql]));
  try {
    await response(await f.edit(issue, {statusId: f.done.id}), 200);
  } finally {
    stop();
  }
  const isRegex = (sql: string) => sql.includes('regexp_like(input,patt)');
  const evaluated = [...statements.values()].filter(list => list.some(isRegex));
  assert.equal(evaluated.flat().filter(isRegex).length, 1, 'The pattern was evaluated more than once');
  const session = evaluated[0]!;
  const position = session.findIndex(isRegex);
  const control = (sql: string) => /^\s*(?:BEGIN|COMMIT|ROLLBACK)\b(?!\s+TO\b)/i.test(sql);
  assert.equal(session.slice(0, position).filter(control).at(-1), 'BEGIN', 'The pattern ran outside the write transaction');
  assert.equal(session.slice(position).find(control), 'COMMIT', 'The write transaction was aborted and repeated');
  assert.equal((await response<Issue>(await f.read(issue), 200)).statusId, f.done.id);
});

test('transition rechecks its regex when an edit lands during evaluation', async t => {
  const f = await fixture(t);
  const issue = await f.create('Принята накладная');
  f.edge.validators = [{kind: 'regex', field: 'title', pattern: '^Принята .+$'}];
  await f.publish();
  let entered!: () => void;
  let resume!: () => void;
  let attempts = 0;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const stop = interceptRegex(f, async sql => {
    if (++attempts === 1) {
      entered();
      await gate;
    }
    return sql;
  });
  const pending = f.edit(issue, {statusId: f.done.id});
  try {
    await Promise.race([started, pending.then(() => assert.fail('Transition returned before attempting the regex'))]);
    await response(await f.edit(issue, {title: 'Исправить накладную'}), 200);
    resume();
    await rejected(await pending, 422, 'WORKFLOW_VALIDATION_FAILED');
    assert.equal(attempts, 2);
    assert.equal((await response<Issue>(await f.read(issue), 200)).statusId, issue.statusId);
  } finally {
    resume();
    await pending;
    stop();
  }
});

test('reopening from a non-editable status accepts screen fields and still honors edge permissions', async t => {
  const f = await fixture(t);
  const reopen = f.state.live.workflows[0]!.transitions.find(edge => edge.to === f.todo.id)!;
  f.done.properties = {editable: false};
  reopen.screenFields = ['description', 'resolutionId'];
  reopen.properties = {permissions: [{action: 'issue.edit', allow: [{kind: 'role', id: 'admin'}]}]};
  f.edge.resolution = 'default';
  await f.publish();
  const issue = await f.create('Закрытие акта');
  const closed = await response<Issue>(await f.edit(issue, {statusId: f.done.id}), 200);
  assert.ok(closed.resolution);
  await rejected(await f.edit(closed, {title: 'Обычная правка'}, f.admin), 403, 'FORBIDDEN');
  const patch = {statusId: f.todo.id, description: 'Возвращено на сверку', descriptionVersion: closed.descriptionVersion, resolutionId: null};
  await rejected(await f.edit(closed, patch), 403, 'FORBIDDEN');
  const reopened = await response<Issue>(await f.edit(closed, patch, f.admin), 200);
  assert.equal(reopened.statusId, f.todo.id);
  assert.equal(reopened.description, patch.description);
  assert.equal(reopened.resolution, null);
});

test('hidden transitions cannot be selected or executed through REST or bulk creation', async t => {
  const f = await fixture(t);
  f.edge.conditions = [{kind: 'hidden'}];
  await f.publish();
  const issue = await f.create('Скрытый переход');
  const choices = await response<IssueTransition[]>(await f.request(f.member, '/issues/' + issue.key + '/transitions'), 200);
  assert.ok(!choices.some(({id}) => id === f.done.id));
  await t.test('REST PATCH and create', async () => {
    await rejected(await f.edit(issue, {statusId: f.done.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
    await rejected(await f.request(f.member, f.list, 'POST', {title: 'В обход формы', statusId: f.done.id}), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
    assert.equal((await response<Issue>(await f.read(issue), 200)).statusId, issue.statusId);
  });
  await t.test('bulk creation', async () => {
    const path = '/projects/' + f.main.id + '/issue-ops/bulk-create';
    const titles = ['Сверка первой партии', 'Сверка второй партии'];
    await rejected(await f.request(f.member, path, 'POST', {titles, statusId: f.done.id}), 400, 'INVALID_INPUT');
    const {rows: [count]} = await f.db.pool.query<{total: number}>('SELECT count(*)::integer AS total FROM issues WHERE project_id=$1', [f.main.id]);
    assert.equal(count?.total, 1);
    const created = await response<{items: Issue[]}>(await f.request(f.member, path, 'POST', {titles}), 201);
    assert.deepEqual(created.items.map(item => item.statusId), [issue.statusId, issue.statusId]);
  });
  await t.test('bulk board move', async () => {
    const second = await f.create('Вторая накладная');
    const board = await response<Board>(await f.request(f.admin, '/projects/' + f.main.id + '/boards', 'POST', {
      name: 'Приёмка поставок', kind: 'kanban',
    }), 201);
    const move = (statusId: string) => {
      const columnId = board.columns.find(column => column.statusIds.includes(statusId))!.id;
      return f.request(f.member, '/boards/' + board.id + '/move', 'POST', {
        version: board.version, issueIds: [issue.id, second.id], columnId, statusId,
      });
    };
    await rejected(await move(f.done.id), 409, 'ISSUE_TRANSITION_UNAVAILABLE');
    const moved = await response<BoardMoveResult>(await move(f.working.id), 200);
    assert.equal(moved.kind, 'moved');
    if (moved.kind === 'moved') assert.deepEqual(moved.items.map(item => item.statusId), [f.working.id, f.working.id]);
  });
});

function localDate(now: Date, timeZone: string) {
  return new Intl.DateTimeFormat('en-CA', {timeZone, year: 'numeric', month: '2-digit', day: '2-digit'}).format(now);
}

test('date validators use the user zone for today and the site zone for stored timestamps', async t => {
  const f = await fixture(t);
  const now = new Date();
  const utc = now.toISOString().slice(0, 10);
  const pago = localDate(now, 'Pacific/Pago_Pago');
  const zone = pago !== utc ? 'Pacific/Pago_Pago' : 'Pacific/Kiritimati';
  const today = localDate(now, zone);
  assert.notEqual(today, utc);
  await f.db.pool.query('UPDATE users SET time_zone=$1 WHERE id=$2', [zone, f.member.id]);
  f.edge.validators = [{kind: 'date-compare', field: 'dueDate', operator: 'equal', target: {kind: 'today'}}];
  await f.publish();
  await t.test('user-local today', async () => {
    const issue = await f.create('Срок сегодня');
    await rejected(await f.edit(issue, {dueDate: utc, statusId: f.done.id}), 422, 'WORKFLOW_VALIDATION_FAILED');
    await response(await f.edit(issue, {dueDate: today, statusId: f.done.id}), 200);
  });
  await t.test('site fallback for createdAt and updatedAt near midnight in Pago Pago', async () => {
    const issue = await f.create('Ночная поставка');
    await f.db.pool.query('UPDATE users SET time_zone=NULL WHERE id=$1', [f.member.id]);
    await f.db.pool.query("UPDATE admin_site_settings SET settings=jsonb_set(settings,'{timeZone}',to_jsonb('Pacific/Pago_Pago'::text))");
    await f.db.pool.query("UPDATE issues SET created_at='2026-11-29T00:10:00Z',updated_at='2026-11-29T10:59:00Z' WHERE id=$1", [issue.id]);
    f.edge.validators = ['createdAt', 'updatedAt'].map(field => ({
      kind: 'date-compare', field, operator: 'equal', target: {kind: 'date', value: '2026-11-28'},
    }));
    await f.publish();
    await response(await f.edit(issue, {statusId: f.done.id}), 200);
  });
});

test('security level post-function skips subtasks and updates the inherited level on the parent', async t => {
  const f = await fixture(t);
  const level = (await f.db.pool.query<{id: string}>(
    "INSERT INTO permission_levels(project_id,name,principals) VALUES($1,'Закрытая приёмка',ARRAY['role:member','role:admin']) RETURNING id",
    [f.main.id],
  )).rows[0]!;
  const options = await response<{types: {id: string; subtask: boolean}[]}>(await f.request(f.member, f.options), 200);
  const parent = await f.create('Родитель');
  const subtask = await response<Issue>(await f.request(f.member, f.list, 'POST', {
    title: 'Подзадача', typeId: options.types.find(type => type.subtask)!.id, parentId: parent.id,
  }), 201);
  f.edge.postFunctions = [{kind: 'security-level', levelId: level.id}];
  await f.publish();
  const levelOf = async (id: string) => (await f.db.pool.query<{level: string | null}>(
    'SELECT security_level_id AS level FROM issues WHERE id=$1', [id],
  )).rows[0]?.level;
  const child = await response<Issue>(await f.edit(subtask, {statusId: f.done.id}), 200);
  assert.equal(child.statusId, f.done.id);
  assert.equal(await levelOf(child.id), null);
  await response(await f.edit(parent, {statusId: f.done.id}), 200);
  assert.equal(await levelOf(parent.id), level.id);
  assert.equal(await levelOf(child.id), level.id);
});

test('copy-field rejects incompatible types at save and accepts compatible text fields', async t => {
  const f = await fixture(t);
  f.edge.postFunctions = [{kind: 'copy-field', source: 'labels', field: 'title'}];
  await rejected(await f.draft(), 400, 'WORKFLOW_INCOMPATIBLE_COPY');
  f.edge.postFunctions = [{kind: 'copy-field', source: 'title', field: 'description'}];
  await f.publish();
  const issue = await f.create('Сверить этикетки');
  const transitioned = await response<Issue>(await f.edit(issue, {statusId: f.done.id}), 200);
  assert.equal(transitioned.description, issue.title);
});
