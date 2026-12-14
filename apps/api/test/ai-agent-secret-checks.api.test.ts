import assert from 'node:assert/strict';
import {setTimeout as pause} from 'node:timers/promises';
import test from 'node:test';
import type {AgentSession, AgentSessionSummary, AgentStudio, Page} from '@taskcup/shared';
import {ManagedAccountRetention} from '../src/modules/users/retention';
import {agentSetup, depotKey, interceptChecks, vault} from './ai-agent-secret-fixture';
import {rejected, response, type issueFixture} from './issues-fixture';

// Waits for transactions that end by themselves: one that waits for the intercepted check stays open.
async function transactionStaysOpen(f: Awaited<ReturnType<typeof issueFixture>>) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const {rows} = await f.db.pool.query(`SELECT FROM pg_stat_activity
      WHERE datname=current_database() AND state LIKE 'idle in transaction%'`);
    if (!rows.length) return false;
    await pause(50);
  }
  return true;
}

// The answer is checked after the model call, so a run ends only when its session does.
async function finishedSessions(f: Awaited<ReturnType<typeof agentSetup>>) {
  for (let attempt = 0; ; attempt++) {
    const page = await response<Page<AgentSessionSummary>>(await f.request(f.member, '/ai/agent-sessions'), 200);
    if (attempt === 200 || page.items.length && page.items.every(item => !['queued', 'running'].includes(item.state))) return page;
    await pause(100);
  }
}

// Twenty secrets that are prefixes of one another matched millions of times in a text of zeros.
test('A manager of one project cannot make texts of another project disappear', async t => {
  const f = await agentSetup(t);
  const other = await f.project('DEPOT', f.admin);
  await f.memberOf(other.id, f.viewer.id);
  const a = await f.agent(f.main.id, f.member);
  const b = await f.agent(other.id, f.viewer);
  let studio = await response<AgentStudio>(await f.request(f.admin, a.path), 200);
  for (let round = 0; round < 10; round++) studio = await response<AgentStudio>(await f.request(f.admin, a.path, 'PATCH', {
    name: studio.name, description: '', instructions: 'Помогай складу.', enabled: true, version: studio.version,
    secrets: Array.from({length: 20}, (_, index) => ({name: 's' + index, value: '0'.repeat(8 + index * 11 + round)})),
  }), 200);
  const attack = f.request(f.admin, a.path, 'PATCH', {
    name: studio.name, description: '', instructions: 'Нули ' + '0'.repeat(11_900), enabled: true, version: studio.version,
  });
  const prompt = 'Проверь приёмку накладной 77 на рампе 3.';
  const sessions: AgentSession[] = [];
  for (let index = 0; index < 12; index++) sessions.push(await response<AgentSession>(await f.start(f.viewer, b, prompt), 201));
  const saved = await attack;
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal((await saved.json() as AgentStudio).instructions, 'Нули …');
  for (const session of sessions) {
    assert.deepEqual(await f.stored(session.id), [prompt]);
    assert.deepEqual(session.messages.map(message => message.text), [prompt]);
  }
});

// The worker stops during a check. Nothing is lost, nothing is published.
test('A stopped secret check loses no text and publishes nothing, whatever it was checking', async t => {
  const f = await agentSetup(t);
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  const run = await f.executor(a.profile);
  const first = await response<AgentSession>(await f.start(f.member, a, 'Сверь накладную 12.'), 201);
  const path = '/ai/agent-sessions/' + first.id;
  const claimed = await response<AgentSession>(await run(path, 'PATCH', {operation: 'claim', version: first.version}), 200);
  const restore = interceptChecks(t, worker => { void worker.terminate(); });

  // Start: the session is accepted, its text is kept and only hidden from this response.
  const started = await response<AgentSession>(await f.start(f.member, a, 'Ключ ' + depotKey + ': проверь рампу 3.'), 201);
  assert.deepEqual(started.messages.map(message => message.text), ['…']);
  assert.deepEqual(await f.stored(started.id), ['Ключ ' + depotKey + ': проверь рампу 3.']);
  // Executor texts and profile changes are refused and change nothing.
  for (const operation of ['ask', 'complete', 'fail'])
    await rejected(await run(path, 'PATCH', {operation, version: claimed.version, text: 'Уточните ' + depotKey}), 429, 'AGENT_CHECK_BUSY');
  const studio = {name: 'Диспетчер склада', description: '', instructions: 'Новые инструкции.', enabled: true, version: 1};
  await rejected(await f.request(f.admin, a.path, 'PATCH', studio), 429, 'AGENT_CHECK_BUSY');
  await rejected(await f.request(f.member, path), 429, 'AGENT_CHECK_BUSY');
  restore();

  const current = await response<AgentStudio>(await f.request(f.admin, a.path), 200);
  assert.deepEqual([current.version, current.instructions], [1, 'Помогай складу.']);
  const read = await response<AgentSession>(await f.request(f.member, path), 200);
  assert.deepEqual([read.state, read.version, read.messages.length], ['running', claimed.version, 1]);
  const hidden = await response<AgentSession>(await f.request(f.member, '/ai/agent-sessions/' + started.id), 200);
  assert.deepEqual(hidden.messages.map(message => message.text), ['Ключ …: проверь рампу 3.']);

  // Reply: accepted and kept as well.
  const asked = await response<AgentSession>(await run(path, 'PATCH', {operation: 'ask', version: claimed.version, text: 'Какая рампа?'}), 200);
  const again = interceptChecks(t, worker => { void worker.terminate(); });
  const replied = await response<AgentSession>(await f.request(f.member, path, 'PATCH', {
    operation: 'reply', version: asked.version, text: 'Рампа 3, ключ ' + depotKey}), 200);
  assert.deepEqual([replied.state, replied.messages.map(message => message.text)], ['queued', ['…', '…', '…']]);
  again();
  assert.deepEqual(await f.stored(first.id), ['Сверь накладную 12.', 'Какая рампа?', 'Рампа 3, ключ ' + depotKey]);
  const resumed = await response<AgentSession>(await run(path, 'PATCH', {operation: 'claim', version: replied.version}), 200);
  assert.deepEqual(resumed.messages.map(message => message.text), ['Сверь накладную 12.', 'Какая рампа?', 'Рампа 3, ключ …']);
});

test('A stopped secret check delays a built-in agent run and the run then completes without the secret', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  let failures = 0;
  interceptChecks(t, (worker, send) => { if (failures++ < 1) void worker.terminate(); else send(); });
  await response(await f.request(f.member, '/issues/' + a.issue.key + '/comments', 'POST', {body: {type: 'doc', version: 1, content: [{
    type: 'paragraph', content: [{type: 'mention', attrs: {id: a.profile.accountId}}, {type: 'text', text: ' Сверь по ключу ' + depotKey}],
  }]}}), 201);
  const page = await finishedSessions(f);
  assert.deepEqual(page.items.map(item => [item.state, item.error ?? null]), [['succeeded', null]]);
  assert.ok(failures > 1, 'the run was not checked again');
  const calls = await f.calls();
  assert.equal(calls.length, 1);
  const {source} = JSON.parse(calls[0]!.body.messages[1]!.content) as {source: {messages: {text: string}[]}};
  assert.equal(source.messages[0]!.text, '@… Сверь по ключу …');
});

// A check inside a database transaction held a connection and its locks.
test('No secret check runs while a database transaction is open', async t => {
  const f = await agentSetup(t);
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  const run = await f.executor(a.profile);
  let checks = 0;
  const held: string[] = [];
  let label = '';
  interceptChecks(t, (_worker, send) => {
    checks++;
    const during = label;
    void transactionStaysOpen(f).then(open => {
      if (open) held.push(during);
      send();
    });
  });
  const checked = async <T>(name: string, operation: () => Promise<Response>, status: number) => {
    label = name;
    const before = checks;
    const body = await response<T>(await operation(), status);
    assert.ok(checks > before, name + ' was not checked');
    return body;
  };
  await checked('create', () => f.request(f.admin, '/projects/' + f.main.id + '/agents', 'POST', {
    name: 'Второй', description: '', instructions: 'Помогай.', enabled: true, secrets: [{name: 'depot', value: depotKey}]}), 201);
  const session = await checked<AgentSession>('start', () => f.start(f.member, a, 'Сверь ' + depotKey), 201);
  const path = '/ai/agent-sessions/' + session.id;
  const claimed = await checked<AgentSession>('claim', () => run(path, 'PATCH', {operation: 'claim', version: session.version}), 200);
  const asked = await checked<AgentSession>('ask', () => run(path, 'PATCH', {operation: 'ask', version: claimed.version, text: 'Какая рампа?'}), 200);
  await checked('reply', () => f.request(f.member, path, 'PATCH', {operation: 'reply', version: asked.version, text: 'Третья.'}), 200);
  await checked('read', () => f.request(f.member, path), 200);
  await checked('list', () => run('/ai/agent-sessions/assigned'), 200);
  await checked('update', () => f.request(f.admin, a.path, 'PATCH', {
    name: 'Диспетчер склада', description: '', instructions: 'Ещё помогай.', enabled: true, version: 1}), 200);
  assert.deepEqual(held, []);
});

test('A built-in agent run checks its texts outside the admission transaction', async t => {
  const f = await agentSetup(t, 'builtIn');
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  let checks = 0;
  let held = 0;
  interceptChecks(t, (_worker, send) => {
    checks++;
    void transactionStaysOpen(f).then(open => {
      if (open) held++;
      send();
    });
  });
  await response(await f.request(f.member, '/issues/' + a.issue.key + '/comments', 'POST', {body: {type: 'doc', version: 1, content: [{
    type: 'paragraph', content: [{type: 'mention', attrs: {id: a.profile.accountId}}, {type: 'text', text: ' Сверь поставку.'}],
  }]}}), 201);
  assert.deepEqual((await finishedSessions(f)).items.map(item => [item.state, item.error ?? null]), [['succeeded', null]]);
  assert.equal((await f.calls()).length, 1);
  assert.ok(checks > 0);
  assert.equal(held, 0);
});

test('An agent without secrets never waits for a secret check', async t => {
  const f = await agentSetup(t);
  const a = await f.agent(f.main.id, f.member);
  let checks = 0;
  interceptChecks(t, (_worker, send) => { checks++; send(); });
  const session = await response<AgentSession>(await f.start(f.member, a, 'Сверь поставку.'), 201);
  await response(await f.request(f.member, '/ai/agent-sessions/' + session.id), 200);
  await response(await f.request(f.admin, a.path, 'PATCH', {
    name: 'Диспетчер', description: '', instructions: 'Помогай.', enabled: true, version: 1}), 200);
  assert.equal(checks, 0);
});

// The response of an accepted change waited for its check for up to 20 seconds.
test('An accepted start answers without waiting for a busy check', async t => {
  const f = await agentSetup(t);
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  const held: (() => void)[] = [];
  interceptChecks(t, (_worker, send) => { held.push(send); });
  const started = await Promise.race([f.start(f.member, a, 'Сверь ' + depotKey), pause(6000).then(() => null)]);
  assert.ok(started, 'the start waited for the check');
  const session = await response<AgentSession>(started, 201);
  assert.deepEqual(session.messages.map(message => message.text), ['…']);
  assert.deepEqual(await f.stored(session.id), ['Сверь ' + depotKey]);
  for (const send of held) send();
});

// Reads that the client had dropped were still checked to the end.
test('A request dropped by its client leaves the queue of checks', async t => {
  const f = await agentSetup(t);
  await f.memberOf(f.main.id, f.outsider.id);
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  const mine = await response<AgentSession>(await f.start(f.member, a, 'Сверь накладную 12.'), 201);
  const other = await response<AgentSession>(await f.start(f.outsider, a, 'Проверь рампу 3.'), 201);
  const sent: string[][] = [];
  let held: (() => void)[] | null = [];
  interceptChecks(t, (_worker, send, {items}) => {
    sent.push(items.map(item => item.text));
    if (held) held.push(send);
    else send();
  });
  const client = new AbortController();
  const dropped = Array.from({length: 12}, () => fetch(f.base + '/ai/agent-sessions/' + mine.id, {signal: client.signal,
    headers: {cookie: f.member.cookie, origin: 'http://taskcup.test', 'x-taskcup-request': '1'}}).then(() => 'answered', () => 'dropped'));
  for (let attempt = 0; attempt < 100 && !sent.length; attempt++) await pause(50);
  await pause(800);
  client.abort();
  assert.deepEqual(new Set(await Promise.all(dropped)), new Set(['dropped']));
  const read = f.request(f.outsider, '/ai/agent-sessions/' + other.id);
  await pause(800);
  const before = held;
  held = null;
  for (const send of before) send();
  assert.deepEqual((await response<AgentSession>(await read, 200)).messages.map(message => message.text), ['Проверь рампу 3.']);
  // Only the check that had already started is finished.
  assert.equal(sent.filter(texts => texts.includes('Сверь накладную 12.')).length, 1);
});

test('Erasing an account removes its agent sessions with their sealed texts and nobody else\'s', async t => {
  const f = await agentSetup(t);
  await f.memberOf(f.main.id, f.outsider.id);
  const a = await f.agent(f.main.id, f.member, [{name: 'depot', value: depotKey}]);
  const erased = await response<AgentSession>(await f.start(f.member, a, 'Ключ ' + depotKey + ' для склада.'), 201);
  const kept = await response<AgentSession>(await f.start(f.outsider, a, 'Проверь рампу 3.'), 201);
  const {rows: [run]} = await f.db.pool.query<{id: string}>(`WITH rule AS (
      INSERT INTO automation_rules(name,enabled,owner_id,actor_id,notify_on_error,trigger,steps)
      VALUES('Сверка',true,$1,$1,false,'{"kind":"manual"}','[]') RETURNING id)
    INSERT INTO automation_runs(rule_id,rule_version,source,project_id,ready_at,context)
    SELECT id,1,'manual',$2,'infinity',jsonb_build_object('agentContinuation',jsonb_build_object('sessionId',$3::text)) FROM rule RETURNING id`,
  [f.member.id, f.main.id, erased.id]);
  await f.db.pool.query('UPDATE ai_agent_sessions SET automation_run_id=$2 WHERE id=$1', [erased.id, run!.id]);
  await f.db.pool.query("UPDATE users SET active=false,deletion_restore_active=true,deletion_at=now()-interval '1 hour' WHERE id=$1", [f.member.id]);
  await f.app.get(ManagedAccountRetention, {strict: false}).purge();
  const sessions = async () => (await f.db.pool.query<{id: string}>('SELECT id FROM ai_agent_sessions')).rows.map(row => row.id);
  for (let attempt = 0; attempt < 100 && (await sessions()).length > 1; attempt++) await pause(100);
  assert.deepEqual(await sessions(), [kept.id]);
  assert.equal(await vault.read(f.db.pool, {namespace: 'ai-agents.session', reference: erased.id}), null);
  assert.deepEqual(await f.stored(kept.id), ['Проверь рампу 3.']);
  const {rows: [waiting]} = await f.db.pool.query("SELECT FROM automation_runs WHERE id=$1 AND status='queued' AND ready_at='infinity'", [run!.id]);
  assert.equal(waiting, undefined, 'the automation run waits for a session that no longer exists');
});

test('A profile text that is too complex to check or too long with references is refused with its own reason', async t => {
  const f = await agentSetup(t);
  const a = await f.agent(f.main.id, f.member);
  let studio = await response<AgentStudio>(await f.request(f.admin, a.path), 200);
  const save = async (change: object) => {
    const answered = await f.request(f.admin, a.path, 'PATCH', {name: 'Диспетчер', description: '', instructions: 'Помогай складу.',
      enabled: true, version: studio.version, ...change});
    const body = await answered.json() as AgentStudio & {error?: {code: string; message: string}};
    if (answered.status === 200) studio = body;
    else {
      assert.equal(answered.status, 400);
      assert.equal(body.error?.code, 'INVALID_INPUT');
    }
    return body.error?.message ?? answered.status;
  };
  for (let round = 0; round < 10; round++) assert.equal(await save({secrets: Array.from({length: 20},
    (_, index) => ({name: 's' + index, value: 'aaaaaaaaz' + round + '-' + index}))}), 200);
  const complex = 'a'.repeat(900) + '&amp;%61%2561\\u0061​+';
  assert.equal(await save({description: complex}),
    'Имя или описание агента слишком сложны для проверки значений секретов. Сократите или упростите текст');
  assert.equal(await save({description: 'Ключ aaaaaaaaz9-3'}), 'Имя и описание агента не могут содержать значения секретов');
  assert.equal(await save({secrets: [{name: 'year', value: '777'}], instructions: 'Код 777. '.repeat(1200)}),
    'Инструкции слишком длинные: каждое значение секрета в них заменяется ссылкой. Сократите инструкции');
  assert.equal(await save({secrets: [{name: 'year', value: '777'}], instructions: 'Код 777.'}), 200);
  assert.equal(studio.instructions, 'Код {{secret.year}}.');
  assert.equal(await save({instructions: studio.instructions}), 200);
});
