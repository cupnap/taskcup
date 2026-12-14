import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/bootstrap';
import { registerQueryField, registerQueryFieldProvider } from '../src/modules/query/fields';
import { issueFixture, response } from './issues-fixture';

test('registration rejects incomplete user fields before any request', () => {
  assert.throws(() => registerQueryField('recipient', { kind: 'user', expression: 'i.title' }), /id/i);
});

test('quoted English and Cyrillic fields compile in predicates, sorting and suggestions', async (t) => {
  const f = await issueFixture(t);
  t.after(registerQueryField('Story Points', { kind: 'number', expression: 'i.number' }));
  t.after(registerQueryField('Название рейса', { kind: 'string', expression: 'i.title' }));
  for (const title of ['Разгрузка на складе', 'Забор актов'])
    await response(await f.request(f.member, f.list, 'POST', { title }), 201);
  const q = '"Story Points" >= 1 ORDER BY "Название рейса"';
  const page = await response<{ items: { key: string }[] }>(
    await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q })),
    200,
  );
  assert.deepEqual(
    page.items.map((i) => i.key),
    ['SHIP-2', 'SHIP-1'],
  );
  const options = await response<{ values: string[] }>(
    await f.request(
      f.viewer,
      '/query/suggestions?' + new URLSearchParams({ field: 'Название рейса', prefix: 'Заб' }),
    ),
    200,
  );
  assert.deepEqual(options.values, ['Забор актов']);
});

test('database field catalogs cache per replica and both refresh after the committed outbox event', async (t) => {
  let other: Awaited<ReturnType<typeof createApp>> | undefined;
  t.after(async () => {
    await other?.close();
  });
  const f = await issueFixture(t);
  other = await createApp();
  await other.listen(0, '127.0.0.1');
  const bases = [f.base, (await other.getUrl()) + '/api'];
  await f.db.pool.query('CREATE TABLE fixture_query_fields(name text PRIMARY KEY)');
  await f.db.pool.query('INSERT INTO fixture_query_fields VALUES ($1)', ['Вес тары']);
  let reads = 0;
  t.after(
    registerQueryFieldProvider(async (client) => {
      reads++;
      const { rows } = await client.query<{ name: string }>('SELECT name FROM fixture_query_fields');
      return rows.map((r) => ({ ...r, kind: 'number', expression: 'i.number' }));
    }),
  );
  const catalog = async (base: string) => {
    const response = await fetch(base + '/query/suggestions', { headers: { cookie: f.viewer.cookie } });
    assert.equal(response.status, 200);
    const { fields } = (await response.json()) as { fields: { name: string }[] };
    return fields.map((field) => field.name);
  };
  for (const base of bases) {
    assert.ok((await catalog(base)).includes('Вес тары'));
    const q = '"Вес тары" > 3';
    await response(
      await fetch(base + '/query/search?' + new URLSearchParams({ q }), {
        headers: { cookie: f.viewer.cookie },
      }),
      200,
    );
  }
  assert.equal(reads, 2);
  await f.db.transaction(async ({ client, publish }) => {
    await client.query('UPDATE fixture_query_fields SET name=$1', ['Вес груза']);
    publish({ type: 'query.fields.changed', payload: {} });
  });
  for (const base of bases) {
    const deadline = Date.now() + 3000;
    let fields = await catalog(base);
    while (!fields.includes('Вес груза') && Date.now() < deadline) {
      await delay(30);
      fields = await catalog(base);
    }
    assert.ok(fields.includes('Вес груза'));
    assert.ok(!fields.includes('Вес тары'));
  }
  assert.equal(reads, 4);
});

test('TQL budgets point to the first excess condition, history predicate, nesting level and IN entry', async (t) => {
  const f = await issueFixture(t);
  const tests = [
    ['rank = 1 OR '.repeat(32), 'rank = 2', 'conditions'],
    ['(assignee CHANGED OR status WAS "Готово") AND '.repeat(2), 'labels CHANGED', 'historyLimit'],
    ['('.repeat(32), '(rank = 1)' + ')'.repeat(32), 'depth'],
    [
      'labels IN (' + Array.from({ length: 64 }, (_, i) => 'склад' + i).join(',') + ',',
      'лишняя)',
      'listLimit',
    ],
  ];
  for (const [prefix, excess, reason] of tests) {
    const q = prefix! + excess!;
    const result = await response<{ error: { code: string; details: { reason: string; offset: number } } }>(
      await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q })),
      400,
    );
    assert.equal(result.error.code, 'TQL_INVALID');
    assert.equal(result.error.details.reason, reason);
    assert.equal(result.error.details.offset, prefix!.length);
  }
});

test('relative date units are case sensitive and reject unknown units at the operand', async (t) => {
  const f = await issueFixture(t);
  for (const unit of ['w', 'd', 'h', 'm', 'W', 'D', 'H', 'M', 'x']) {
    const q = 'created >= -2' + unit;
    const res = await f.request(f.viewer, '/query/search?' + new URLSearchParams({ q }));
    if ('wdhm'.includes(unit)) await response(res, 200);
    else {
      const { error } = await response<{ error: { details: { offset: number } } }>(res, 400);
      assert.equal(error.details.offset, q.indexOf('-'));
    }
  }
});

test('TQL returns a stable reason and a message in the actor language for unknown fields and sprints', async (t) => {
  const f = await issueFixture(t);
  for (const [language, unknown, sprint] of [
    ['ru', 'Неизвестное поле', 'Неизвестное значение'],
    ['en', 'Unknown field', 'Unknown value'],
  ] as const) {
    await f.db.pool.query('UPDATE users SET language=$1 WHERE id=$2', [language, f.viewer.id]);
    for (const [path, reason, message] of [
      [
        'search?' + new URLSearchParams({ q: 'project = SHIP AND\n  неизвестное = x' }),
        'unknownField',
        unknown,
      ],
      ['search?' + new URLSearchParams({q: 'sprint = "Несуществующая смена"'}), 'unknownValue', sprint],
    ]) {
      const { error } = await response<{ error: { details: { reason: string }; message: string } }>(
        await f.request(f.viewer, '/query/' + path),
        400,
      );
      assert.equal(error.details.reason, reason);
      assert.ok(error.message.includes(message!));
    }
  }
});

test('field catalog TTL recovers a database change with no broadcast', async (t) => {
  const previous = process.env.QUERY_FIELD_CACHE_TTL_MS;
  process.env.QUERY_FIELD_CACHE_TTL_MS = '150';
  t.after(() => {
    if (previous === undefined) delete process.env.QUERY_FIELD_CACHE_TTL_MS;
    else process.env.QUERY_FIELD_CACHE_TTL_MS = previous;
  });
  const f = await issueFixture(t);
  await f.db.pool.query('CREATE TABLE fixture_fields(name text PRIMARY KEY)');
  await f.db.pool.query('INSERT INTO fixture_fields VALUES ($1)', ['Вес груза']);
  let reads = 0;
  t.after(
    registerQueryFieldProvider(async (client) => {
      reads++;
      const { rows } = await client.query<{ name: string }>('SELECT name FROM fixture_fields');
      return rows.map((row) => ({ ...row, kind: 'number', expression: 'i.number' }));
    }),
  );
  async function read() {
    const { fields } = await response<{ fields: { name: string }[] }>(
      await f.request(f.member, '/query/suggestions'),
      200,
    );
    return fields.map((field) => field.name);
  }
  assert.ok((await read()).includes('Вес груза'));
  await f.db.pool.query('UPDATE fixture_fields SET name=$1', ['Масса тары']);
  assert.ok((await read()).includes('Вес груза'));
  assert.equal(reads, 1);
  await delay(170);
  assert.ok((await read()).includes('Масса тары'));
  assert.equal(reads, 2);
});
