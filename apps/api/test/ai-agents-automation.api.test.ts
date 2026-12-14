import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import test from 'node:test';
import type {AgentProfile, AgentSession, AgentSessionSummary, AutomationRule, AutomationRun, Issue, Page} from '@taskcup/shared';
import {AutomationWorker} from '../src/modules/automation/worker';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, rejected, response} from './issues-fixture';

const prompt = 'Сверьте требования к выкладке в Вене с критериями приёмки.';

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  const worker = f.app.get(AutomationWorker);
  await worker.onModuleDestroy();
  const project = '/projects/' + f.main.id;
  const agents = project + '/agents';
  const rules = project + '/automation/rules';
  const secret = 'trk_' + randomBytes(32).toString('base64url');
  const agent = await response<AgentProfile>(await f.request(f.admin, agents, 'POST', {
    name: 'Агент выпуска',
    description: 'Проверка критериев приёмки',
    instructions: 'Перечисли открытые риски выпуска.',
    enabled: true,
  }), 201);
  await f.db.transaction(async ({client}) => {
    await client.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, agent.accountId]);
    await insertApiToken(client, agent.accountId, 'Исполнитель', ['write'], 1, secret);
  });
  const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Подготовить выкатку в Вене'}), 201);
  const assign = {kind: 'extension', name: 'ai-agents.assign', config: {agentId: agent.id, prompt}};
  const input = {name: 'Проверка релизной задачи', trigger: {kind: 'manual'}, steps: [assign]};
  async function createRule() {
    return response<AutomationRule>(await f.request(f.admin, rules, 'POST', input), 201);
  }
  async function run(rule: AutomationRule) {
    return response<{id: string}>(await f.request(f.member, '/issues/' + issue.key + '/automation/rules/' + rule.id + '/run', 'POST', {}), 202);
  }
  function execute(path: string, body?: unknown) {
    return fetch(f.base + path, {
      method: body === undefined ? 'GET' : 'PATCH',
      headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  return {...f, worker, rules, agent, issue, assign, input, createRule, run, execute};
}

test('Use agent creates one private session for the automation owner and supports an external executor', async t => {
  const f = await fixture(t);
  const rule = await f.createRule();
  const run = await f.run(rule);
  await Promise.all([f.worker.tick(), f.worker.tick()]);
  const journal = await response<Page<AutomationRun>>(await f.request(f.admin, f.rules + '/' + rule.id + '/runs'), 200);
  assert.equal(journal.items.find(item => item.id === run.id)?.status, 'success');
  assert.deepEqual(journal.items.find(item => item.id === run.id)?.trace.map(entry => entry.outcome), ['completed']);

  const sessions = '/ai/agent-sessions';
  const {items} = await response<Page<AgentSessionSummary>>(await f.request(f.admin, sessions), 200);
  assert.equal(items.length, 1);
  const [session] = items;
  assert.equal(session?.issueId, f.issue.id);
  assert.equal(session?.agentId, f.agent.id);
  const other = await response<Page<AgentSessionSummary>>(await f.request(f.member, sessions), 200);
  assert.deepEqual(other.items, []);
  const claim = await response<AgentSession>(await f.execute(sessions + '/' + session!.id, {
    operation: 'claim', version: session!.version,
  }), 200);
  assert.equal(claim.messages[0]?.text, prompt);
  assert.equal(claim.state, 'running');
});

test('Use agent rejects malformed configuration and rolls back the session with a failed rule step', async t => {
  const f = await fixture(t);
  const incomplete = {...f.input, steps: [{...f.assign, config: {agentId: f.agent.id}}]};
  await rejected(await f.request(f.admin, f.rules, 'POST', incomplete), 400, 'INVALID_INPUT');
  const interpolated = {...f.input, steps: [{...f.assign, config: {...f.assign.config, prompt: '{{issue.description}}'}}]};
  await rejected(await f.request(f.admin, f.rules, 'POST', interpolated), 400, 'INVALID_INPUT');
  await rejected(await f.request(f.viewer, f.rules, 'POST', f.input), 403, 'FORBIDDEN');
  const broken = await response<AutomationRule>(await f.request(f.admin, f.rules, 'POST', {
    ...f.input, steps: [f.assign, {kind: 'transition', statusId: randomUUID()}],
  }), 201);
  const run = await f.run(broken);
  await f.worker.tick();
  const journal = await response<Page<AutomationRun>>(await f.request(f.admin, f.rules + '/' + broken.id + '/runs'), 200);
  assert.equal(journal.items.find(item => item.id === run.id)?.status, 'failed');
  assert.deepEqual(journal.items.find(item => item.id === run.id)?.trace.map(entry => entry.outcome), ['rolledBack', 'failed']);
  assert.deepEqual((await response<Page<AgentSessionSummary>>(await f.request(f.admin, '/ai/agent-sessions'), 200)).items, []);
});

test('changing the rule or disabling its owner prevents a queued agent session from being claimed', async t => {
  const f = await fixture(t);
  const rule = await f.createRule();
  const next = await f.createRule();
  for (const current of [rule, next]) {
    await f.run(current);
    await f.worker.tick();
  }
  const path = '/ai/agent-sessions';
  const before = await response<Page<AgentSessionSummary>>(await f.execute(path + '/assigned'), 200);
  assert.equal(before.items.length, 2);
  await f.db.pool.query('UPDATE automation_rules SET version=version+1 WHERE id=$1', [rule.id]);
  const after = await response<Page<AgentSessionSummary>>(await f.execute(path + '/assigned'), 200);
  assert.equal(after.items.length, 1);
  const stale = before.items.find(item => !after.items.some(active => active.id === item.id))!;
  const missing = await response(await f.execute(path + '/' + randomUUID()), 404);
  assert.deepEqual(await response(await f.execute(path + '/' + stale.id, {operation: 'claim', version: stale.version}), 404), missing);
  await f.db.pool.query('UPDATE users SET active=false WHERE id=$1', [f.admin.id]);
  const available = await response<Page<AgentSessionSummary>>(await f.execute(path + '/assigned'), 200);
  assert.deepEqual(available.items, []);
  const [inactive] = after.items;
  assert.deepEqual(await response(await f.execute(path + '/' + inactive!.id, {operation: 'claim', version: inactive!.version}), 404), missing);
});

test('Use agent requires both the owner and the rule service account to be allowed to dispatch work', async t => {
  const f = await fixture(t);
  const rule = await response<AutomationRule>(await f.request(f.admin, f.rules, 'POST', {...f.input, actorMode: 'automation'}), 201);
  const sessions = '/ai/agent-sessions';
  await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, rule.actorId]);
  const denied = await f.run(rule);
  await f.worker.tick();
  const rules = f.rules + '/' + rule.id + '/runs';
  const before = await response<Page<AutomationRun>>(await f.request(f.admin, rules), 200);
  assert.equal(before.items.find(item => item.id === denied.id)?.status, 'failed');
  assert.deepEqual((await response<Page<AgentSessionSummary>>(await f.request(f.admin, sessions), 200)).items, []);

  await f.db.pool.query("UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2", [f.main.id, rule.actorId]);
  const accepted = await f.run(rule);
  await f.worker.tick();
  const after = await response<Page<AutomationRun>>(await f.request(f.admin, rules), 200);
  assert.equal(after.items.find(item => item.id === accepted.id)?.status, 'success');
  const {items} = await response<Page<AgentSessionSummary>>(await f.request(f.admin, sessions), 200);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.issueId, f.issue.id);
});
