import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import test from 'node:test';
import {MailNotices} from '../src/modules/mail';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, rejected, response} from './issues-fixture';

type Agent = {id: string; accountId: string; name: string; version: number; enabled: boolean; instructions: string};
type Session = {id: string; state: string; version: number; messages: {role: string; text: string}[]};

const profile = {
  name: 'Ревью готовности релиза',
  description: 'Проверяет критерии приёмки и находит пропущенные риски.',
  instructions: 'Сверь план выпуска с критериями приёмки и перечисли оставшиеся риски.',
  enabled: true,
};

async function setup(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const base = '/projects/' + f.main.id + '/agents';
  const sessions = '/ai/agent-sessions';
  const issue = await response<{id: string}>(await f.request(f.member, f.list, 'POST', {
    title: 'Проверить развёртывание расписания на следующую неделю',
  }), 201);
  async function createAgent(body = profile) {
    return response<Agent>(await f.request(f.admin, base, 'POST', body), 201);
  }
  async function executor(agent: Agent) {
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    await f.db.transaction(async ({client}) => {
      await client.query("INSERT INTO project_members VALUES($1,$2,'viewer') ON CONFLICT DO NOTHING", [f.main.id, agent.accountId]);
      await insertApiToken(client, agent.accountId, 'Исполнитель проверки', ['write'], 1, secret);
    });
    return (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
      method,
      headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  async function start(agent: Agent) {
    return response<Session>(await f.request(f.member, base + '/' + agent.id + '/sessions', 'POST', {
      issueId: issue.id, prompt: 'Уточни риски по переходу на новое расписание.',
    }), 201);
  }
  return {...f, origin: f.base, base, sessions, issue, createAgent, executor, start};
}

test('Studio creates a project agent with a dedicated service account and optimistic updates', async t => {
  const f = await setup(t);
  const agent = await f.createAgent();
  assert.equal(agent.name, profile.name);
  const {rows: [account]} = await f.db.pool.query('SELECT service_account FROM users WHERE id=$1', [agent.accountId]);
  assert.equal(account?.service_account, true);
  const list = await response<{items: Agent[]}>(await f.request(f.viewer, f.base), 200);
  assert.equal(list.items[0]?.id, agent.id);
  assert.equal(list.items[0]?.instructions, profile.instructions);
  await rejected(await f.request(f.viewer, f.base, 'POST', profile), 403, 'FORBIDDEN');
  await rejected(await f.request(f.admin, f.base, 'POST', {...profile, name: '  '}), 400, 'INVALID_INPUT');
  const path = f.base + '/' + agent.id;
  assert.equal((await response<Agent>(await f.request(f.viewer, path), 200)).instructions, profile.instructions);
  assert.deepEqual(await response(await f.request(f.outsider, path), 404),
    await response(await f.request(f.outsider, f.base + '/' + randomUUID()), 404));
  const update = {...profile, name: 'Проверка выпуска', version: agent.version};
  const updated = await response<Agent>(await f.request(f.admin, path, 'PATCH', update), 200);
  assert.equal(updated.version, agent.version + 1);
  await rejected(await f.request(f.admin, path, 'PATCH', update), 409, 'CONFLICT');
  const {rows: audit} = await f.db.pool.query(`SELECT method FROM audit_entries
    WHERE project_id=$1 AND object_id=$2 AND action='ai-agents.manage' ORDER BY method`, [f.main.id, agent.id]);
  assert.deepEqual(audit, [{method: 'PATCH'}, {method: 'POST'}]);
  const hidden = await response(await f.request(f.outsider, f.base), 404);
  const missing = await response(await f.request(f.outsider, '/projects/' + randomUUID() + '/agents'), 404);
  assert.deepEqual(hidden, missing);
});

test('assigned work is private, the bound executor asks for input and finishes the same session', async t => {
  const f = await setup(t);
  const agent = await f.createAgent();
  const run = await f.executor(agent);
  const other = await f.executor(await f.createAgent({...profile, name: 'Дежурный агент'}));
  const session = await f.start(agent);
  const path = f.sessions + '/' + session.id;
  assert.equal(session.state, 'queued');
  const ownList = await response<{items: Session[]}>(await f.request(f.member, f.sessions), 200);
  assert.deepEqual(ownList.items.map(item => item.id), [session.id]);
  const assigned = await response<{items: Session[]}>(await run(f.sessions + '/assigned'), 200);
  assert.deepEqual(assigned.items.map(item => item.id), [session.id]);
  const hidden = await response(await f.request(f.admin, path), 404);
  assert.deepEqual(hidden, await response(await f.request(f.admin, f.sessions + '/' + randomUUID()), 404));
  assert.deepEqual(hidden, await response(await other(path), 404));
  const started = await response<Session>(await run(path, 'PATCH', {operation: 'claim', version: session.version}), 200);
  assert.equal(started.state, 'running');
  assert.equal(started.messages[0]?.text, 'Уточни риски по переходу на новое расписание.');
  const question = await response<Session>(await run(path, 'PATCH', {
    operation: 'ask', version: started.version, text: 'Какой регион запускаем первым?',
  }), 200);
  assert.equal(question.state, 'waiting');
  const answer = await response<Session>(await f.request(f.member, path, 'PATCH', {
    operation: 'reply', version: question.version, text: 'Сначала Вена.',
  }), 200);
  assert.equal(answer.state, 'queued');
  const resumed = await response<Session>(await run(path, 'PATCH', {operation: 'claim', version: answer.version}), 200);
  assert.deepEqual(resumed.messages.map(message => message.role), ['user', 'agent', 'user']);
  const result = await response<Session>(await run(path, 'PATCH', {
    operation: 'complete', version: resumed.version, text: 'Для Вены требуется отдельная проверка часового пояса.',
  }), 200);
  assert.equal(result.state, 'succeeded');
  const personal = await response<Session>(await f.request(f.member, path), 200);
  assert.deepEqual(personal.messages, result.messages);
  await rejected(await f.request(f.member, f.sessions + '/invalid-id'), 400, 'INVALID_INPUT');
});

test('cancellation, access loss and agent changes prevent stale execution', async t => {
  const f = await setup(t);
  const agent = await f.createAgent();
  const run = await f.executor(agent);
  const session = await f.start(agent);
  const path = f.sessions + '/' + session.id;
  const attempts = await Promise.all([
    run(path, 'PATCH', {operation: 'claim', version: session.version}),
    run(path, 'PATCH', {operation: 'claim', version: session.version}),
  ]);
  assert.deepEqual(attempts.map(res => res.status).sort(), [200, 409]);
  const claimed = await response<Session>(attempts.find(res => res.ok)!, 200);
  const cancelled = await response<Session>(await f.request(f.member, path, 'PATCH', {
    operation: 'cancel', version: claimed.version,
  }), 200);
  assert.equal(cancelled.state, 'cancelled');
  await rejected(await run(path, 'PATCH', {operation: 'complete', version: claimed.version, text: 'Готово.'}), 409, 'CONFLICT');
  const next = await f.start(agent);
  const nextPath = f.sessions + '/' + next.id;
  await f.db.pool.query('DELETE FROM project_members WHERE project_id=$1 AND user_id=$2', [f.main.id, f.member.id]);
  const missing = await response(await run(f.sessions + '/' + randomUUID()), 404);
  const assignments = await response<{items: Session[]}>(await run(f.sessions + '/assigned'), 200);
  assert.deepEqual(assignments.items, []);
  assert.deepEqual(await response(await run(nextPath), 404), missing);
  assert.deepEqual(await response(await run(nextPath, 'PATCH', {operation: 'claim', version: next.version}), 404), missing);
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'member')", [f.main.id, f.member.id]);
  await response(await f.request(f.admin, f.base + '/' + agent.id, 'PATCH', {
    ...profile, enabled: false, version: agent.version,
  }), 200);
  assert.deepEqual(await response(await run(nextPath), 404), missing);
  await rejected(await f.request(f.member, f.base + '/' + agent.id + '/sessions', 'POST', {
    issueId: f.issue.id, prompt: 'Повторная проверка.',
  }), 404, 'NOT_FOUND');
});

test('an executor can reconnect after a service token rotation, then loses access when the requester token is revoked', async t => {
  const f = await setup(t);
  const agent = await f.createAgent();
  const initial = await f.executor(agent);
  const secret = 'trk_' + randomBytes(32).toString('base64url');
  const ownerToken = await f.db.transaction(({client}) => insertApiToken(client, f.member.id, 'Задания на ревью', ['write'], 1, secret));
  const session = await response<Session>(await fetch(f.origin + f.base + '/' + agent.id + '/sessions', {
    method: 'POST', headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
    body: JSON.stringify({issueId: f.issue.id, prompt: 'Проверь порядок выкладки изменений.'}),
  }), 201);
  const path = f.sessions + '/' + session.id;
  const running = await response<Session>(await initial(path, 'PATCH', {operation: 'claim', version: session.version}), 200);
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=now() WHERE owner_id=$1', [agent.accountId]);
  await rejected(await initial(path), 401, 'UNAUTHENTICATED');
  const reconnected = await f.executor(agent);
  const resumed = await response<Session>(await reconnected(path), 200);
  assert.deepEqual(resumed, running);

  await f.db.pool.query('UPDATE api_tokens SET revoked_at=now() WHERE id=$1', [ownerToken.id]);
  assert.deepEqual((await response<{items: Session[]}>(await reconnected(f.sessions + '/assigned'), 200)).items, []);
  const absent = await response(await reconnected(f.sessions + '/' + randomUUID()), 404);
  assert.deepEqual(await response(await reconnected(path), 404), absent);
  assert.deepEqual(await response(await reconnected(path, 'PATCH', {operation: 'complete', version: running.version, text: 'Готово.'}), 404), absent);
  const personal = await response<Session>(await f.request(f.member, path), 200);
  assert.equal(personal.state, 'running');
});

test('a pending question queues one private mail notice that expires on reply', async t => {
  const f = await setup(t);
  const agent = await f.createAgent();
  const run = await f.executor(agent);
  await f.db.pool.query('INSERT INTO mail_verified_addresses(user_id,email) SELECT id,email FROM users WHERE id=$1', [f.member.id]);
  const session = await f.start(agent);
  const path = f.sessions + '/' + session.id;
  const started = await response<Session>(await run(path, 'PATCH', {operation: 'claim', version: session.version}), 200);
  const question = await response<Session>(await run(path, 'PATCH', {
    operation: 'ask', version: started.version, text: 'Конфиденциальное имя подрядчика?',
  }), 200);
  const reference = session.id + '/' + question.version;
  const template = 'ai-agents.question';
  const {rows} = await f.db.pool.query('SELECT user_id FROM mail_delivery WHERE notice_template=$1 AND notice_reference=$2', [template, reference]);
  assert.deepEqual(rows, [{user_id: f.member.id}]);
  const notices = f.app.get(MailNotices);
  const owner = {id: f.member.id, sysadmin: false, sessionId: '', language: 'ru' as const};
  const mail = await notices.render(template, reference, owner, f.db.pool);
  assert.ok(mail?.text.includes('агент'));
  assert.doesNotMatch(JSON.stringify(mail), /подрядчик|Вена|SHIP-1/);
  assert.equal(await notices.render(template, reference, {...owner, id: f.admin.id}, f.db.pool), undefined);
  await response(await f.request(f.member, path, 'PATCH', {operation: 'reply', version: question.version, text: 'Уточню завтра.'}), 200);
  assert.equal(await notices.render(template, reference, owner, f.db.pool), undefined);
});
