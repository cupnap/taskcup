import assert from 'node:assert/strict';
import {randomBytes, randomUUID} from 'node:crypto';
import {test} from 'node:test';
import type {AgentProfile, AgentSession, AgentSessionSummary, Issue, IssueOptions, TokenScope} from '@taskcup/shared';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, response} from './issues-fixture';
import {issueToolClient} from './mcp-issues-client';

type Fixture = Awaited<ReturnType<typeof issueFixture>>;
type Frame = {
  error?: {code: number};
  result?: {
    tools?: {name: string; annotations: {readOnlyHint: boolean}}[];
    nextCursor?: string;
    structuredContent?: {data?: unknown; error?: {status: number; code: string; message: string}};
  };
};

function mcp(f: Fixture, secret: string, flat = true) {
  const url = new URL(flat ? '/mcp?tools=all' : '/mcp', f.base);
  const version = '2026-07-28';
  let id = 0;
  async function send(method: string, params: Record<string, unknown>) {
    const res = await fetch(url, {method: 'POST', headers: {
      authorization: 'Bearer ' + secret, 'content-type': 'application/json', accept: 'application/json, text/event-stream',
      'MCP-Protocol-Version': version, 'Mcp-Method': method, ...(typeof params.name === 'string' && {'Mcp-Name': params.name}),
    }, body: JSON.stringify({jsonrpc: '2.0', id: ++id, method, params: {...params,
      _meta: {'io.modelcontextprotocol/protocolVersion': version, 'io.modelcontextprotocol/clientCapabilities': {}}}})});
    return {status: res.status, frame: await res.json() as Frame, challenge: res.headers.get('www-authenticate')};
  }
  const call = (name: string, args: Record<string, unknown>) => send('tools/call', {name, arguments: args});
  async function data<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const {status, frame} = await call(name, args);
    assert.equal(status, 200, JSON.stringify(frame));
    assert.ok(frame.result?.structuredContent?.data, JSON.stringify(frame));
    return frame.result.structuredContent.data as T;
  }
  async function tools() {
    const result: string[] = [];
    let cursor: string | undefined;
    do {
      const {status, frame} = await send('tools/list', cursor ? {cursor} : {});
      assert.equal(status, 200, JSON.stringify(frame));
      result.push(...frame.result!.tools!.map(tool => tool.name));
      cursor = frame.result!.nextCursor;
    } while (cursor);
    return result;
  }
  return {call, data, tools};
}

async function fixture(t: Parameters<typeof issueFixture>[0]) {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const path = '/projects/' + f.main.id + '/agents';
  const agent = async (name: string) => {
    const result = await response<AgentProfile>(await f.request(f.admin, path, 'POST', {
      name, description: 'Проверка документов доставки', instructions: 'Сверь адрес по тексту заявки.', enabled: true,
    }), 201);
    await f.db.pool.query("INSERT INTO project_members VALUES($1,$2,'viewer')", [f.main.id, result.accountId]);
    return result;
  };
  const token = async (account: AgentProfile, scopes: TokenScope[]) => {
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    const info = await f.db.transaction(({client}) => insertApiToken(client, account.accountId, 'Исполнитель', scopes, 1, secret));
    return {secret, id: info.id, mcp: mcp(f, secret)};
  };
  const start = async (account: AgentProfile) => {
    const issue = await response<Issue>(await f.request(f.member, f.list, 'POST', {title: 'Сверить маршрут на Вену'}), 201);
    const session = await response<AgentSession>(await f.request(f.member, path + '/' + account.id + '/sessions', 'POST', {
      issueId: issue.id, prompt: 'Нужен запасной адрес разгрузки на случай ремонта.',
    }), 201);
    return {issue, session};
  };
  return {...f, agent, token, start};
}

test('MCP project agent instructions are public within the project and secrets remain write-only', async t => {
  const f = await fixture(t);
  const agent = await f.agent('Проверка адреса склада');
  const path = '/projects/' + f.main.id + '/agents/' + agent.id;
  const secret = 'fixture-depot-credential-9928';
  const instructions = 'Сверь маршрут через {{secret.depot}}. ' + 'Сверяй адрес из заявки с накладной. '.repeat(280) + 'Укажи результат.';
  await response(await f.request(f.admin, path, 'PATCH', {
    version: agent.version, name: agent.name, description: agent.description, instructions, enabled: true,
    secrets: [{name: 'depot', value: secret}],
  }), 200);
  const member = await issueToolClient(f, f.member, ['read']);
  const outsider = await issueToolClient(f, f.outsider, ['read']);
  const args = {projectId: f.main.id, agentId: agent.id};
  const profile = await member<AgentProfile>('getTaskcupProjectAgent', args);
  assert.equal(profile.instructions, instructions);
  assert.ok(!('secrets' in profile));
  assert.ok(!JSON.stringify(profile).includes(secret));
  const result = await member<{items: AgentProfile[]}>('listTaskcupProjectAgents', {projectId: f.main.id});
  assert.deepEqual(result.items.map(item => item.id), [profile.id]);
  assert.match(result.items[0]?.instructions ?? '', /\{\{secret\.depot\}\}/);
  const absent = await outsider('getTaskcupProjectAgent', {...args, agentId: randomUUID()}, false);
  assert.deepEqual(await outsider('getTaskcupProjectAgent', args, false), absent);
  const malformed = await member<{status: number}>('getTaskcupProjectAgent', {...args, agentId: 'not-an-id'}, false);
  assert.equal(malformed.status, 400);
});

test('MCP agent assignments require the bound service account and enforce current tool groups and token scopes', async t => {
  const f = await fixture(t);
  const agent = await f.agent('Агент логистики');
  const writeToken = await f.token(agent, ['read', 'write']);
  const writer = writeToken.mcp;
  const reader = (await f.token(agent, ['read'])).mcp;
  const wrong = (await f.token(await f.agent('Другой агент'), ['read', 'write'])).mcp;
  const user = await issueToolClient(f, f.member);
  const {issue, session} = await f.start(agent);
  const args = {sessionId: session.id, version: session.version};
  const list = await writer.data<{items: AgentSessionSummary[]}>('listTaskcupAgentAssignments', {state: 'queued'});
  assert.deepEqual(list.items.map(item => item.id), [session.id]);
  assert.ok(!JSON.stringify(list).includes(session.messages[0]!.text));
  const menu = await mcp(f, writeToken.secret, false).data<{tools: {name: string; execute: string}[]}>('discover', {
    query: 'listTaskcupAgentAssignments',
  });
  assert.deepEqual(menu.tools.map(tool => [tool.name, tool.execute]), [['listTaskcupAgentAssignments', 'executeRead']]);
  assert.deepEqual((await wrong.data<{items: unknown[]}>('listTaskcupAgentAssignments', {})).items, []);
  const absent = await wrong.call('getTaskcupAgentSession', {sessionId: randomUUID()});
  const hidden = await wrong.call('getTaskcupAgentSession', {sessionId: session.id});
  assert.deepEqual(hidden.frame.result?.structuredContent, absent.frame.result?.structuredContent);
  assert.equal(hidden.frame.result?.structuredContent?.error?.status, 404);
  await user('getTaskcupAgentSession', {sessionId: session.id}, 'unavailable');
  assert.ok(!(await reader.tools()).includes('claimTaskcupAgentSession'));
  const scope = await reader.call('claimTaskcupAgentSession', args);
  assert.equal(scope.status, 403);
  assert.match(scope.challenge ?? '', /scope="write"/);
  const invalid = await writer.call('claimTaskcupAgentSession', {...args, version: -1});
  assert.equal(invalid.frame.result?.structuredContent?.error?.status, 400);
  const extra = await writer.call('claimTaskcupAgentSession', {...args, projectId: randomUUID()});
  assert.equal(extra.frame.result?.structuredContent?.error?.status, 400);
  const settings = await response<{groups: string[]}>(await f.request(f.admin, '/admin/mcp'), 200);
  const narrow = await response<{groups: string[]}>(await f.request(f.admin, '/admin/mcp', 'PUT', {...settings, groups: ['read']}), 200);
  assert.equal((await writer.call('claimTaskcupAgentSession', args)).frame.error?.code, -32602);
  await response(await f.request(f.admin, '/admin/mcp', 'PUT', {...narrow, groups: settings.groups}), 200);
  const claims = await Promise.all([
    writer.call('claimTaskcupAgentSession', args),
    mcp(f, writeToken.secret, false).call('executeWrite', {tool: 'claimTaskcupAgentSession', arguments: args}),
  ]);
  assert.equal(claims.filter(item => item.frame.result?.structuredContent?.data).length, 1);
  assert.equal(claims.filter(item => item.frame.result?.structuredContent?.error?.status === 409).length, 1);
  const claimed = await reader.data<AgentSession>('getTaskcupAgentSession', {sessionId: session.id});
  assert.equal(claimed.state, 'running');
  assert.equal(claimed.issueId, issue.id);
  assert.equal(claimed.instructions, 'Сверь адрес по тексту заявки.');
  const asked = await writer.data<AgentSession>('askTaskcupAgentSession', {
    sessionId: session.id, version: claimed.version, text: 'Кто согласует запасной маршрут?',
  });
  const replied = await response<AgentSession>(await f.request(f.member, '/ai/agent-sessions/' + session.id, 'PATCH', {
    operation: 'reply', version: asked.version, text: 'Согласует старший смены.',
  }), 200);
  const restarted = await writer.data<AgentSession>('claimTaskcupAgentSession', {sessionId: session.id, version: replied.version});
  const completed = await writer.data<AgentSession>('completeTaskcupAgentSession', {
    sessionId: session.id, version: restarted.version, text: 'Маршрут готов к согласованию с дежурным.',
  });
  assert.equal(completed.state, 'succeeded');
  assert.deepEqual(completed.messages.map(item => item.role), ['user', 'agent', 'user', 'agent']);
  const audit = await f.db.pool.query<{actor_id: string; object_id: string; project_id: string}>(
    "SELECT actor_id,object_id,project_id FROM audit_entries WHERE via='mcp' AND route='/mcp/completeTaskcupAgentSession'",
  );
  assert.deepEqual(audit.rows, [{actor_id: agent.accountId, object_id: session.id, project_id: f.main.id}]);
});

test('MCP agent sessions handle revocation, restored access and disabled profiles during external execution', async t => {
  const f = await fixture(t);
  const agent = await f.agent('Планировщик рейсов');
  const credential = await f.token(agent, ['read', 'write']);
  const {session} = await f.start(agent);
  const sessionId = session.id;
  const initial = await credential.mcp.data<AgentSession>('claimTaskcupAgentSession', {sessionId, version: session.version});
  const policy = await response<{version: number}>(await f.request(f.admin, '/admin/policies'), 200);
  const blocked = await response<{version: number}>(await f.request(f.admin, '/admin/policies', 'PUT', {...policy, dataRules: [{
    name: 'Закрытая диспетчерская', blocks: ['mcp'], projectIds: [f.main.id], exceptProjectIds: [], classifications: [],
  }]}), 200);
  const finish = {sessionId, version: initial.version, text: 'Не удалось загрузить черновик.'};
  const denied = await credential.mcp.call('failTaskcupAgentSession', finish);
  assert.equal(denied.frame.result?.structuredContent?.error?.status, 404);
  assert.deepEqual((await credential.mcp.data<{items: AgentSessionSummary[]}>('listTaskcupAgentAssignments', {})).items, []);
  await response(await f.request(f.admin, '/admin/policies', 'PUT', {...blocked, dataRules: []}), 200);
  await f.db.pool.query('UPDATE api_tokens SET revoked_at=clock_timestamp() WHERE id=$1', [credential.id]);
  assert.equal((await credential.mcp.call('failTaskcupAgentSession', finish)).status, 401);
  const rotated = await f.token(agent, ['read', 'write']);
  const enabled = await rotated.mcp.data<AgentSession>('failTaskcupAgentSession', finish);
  assert.equal(enabled.state, 'failed');
  const another = (await f.start(agent)).session;
  const profilePath = '/projects/' + f.main.id + '/agents/' + agent.id;
  const {name, description, instructions, version} = await response<AgentProfile & {instructions: string}>(
    await f.request(f.admin, profilePath), 200,
  );
  await response(await f.request(f.admin, profilePath, 'PATCH', {name, description, instructions, version, enabled: false}), 200);
  const hidden = await rotated.mcp.call('getTaskcupAgentSession', {sessionId: another.id});
  assert.equal(hidden.frame.result?.structuredContent?.error?.status, 404);
});

test('getWorkGraphContext follows visible Taskcup relations and hides classified links and activity', async t => {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const vault = await f.project('VAULT');
  const call = await issueToolClient(f, f.admin);
  const issue = await call<Issue>('createIssue', {projectId: f.main.id, title: 'Планирование отгрузки для филиала'});
  const special = await call<Issue>('createIssue', {projectId: vault.id, title: 'Цена новых складов'});
  await call('createIssueLink', {issueKey: issue.key, targetKey: special.key, type: 'blocks'});
  await call('addCommentToIssue', {issueKey: issue.key, body: 'Проверить часы приёмки.'});
  const linked = await call<{issue: {id: string; author: {id: string}}; relations: {items: {issue: {id: string}}[]}}>(
    'getWorkGraphContext', {issueKey: issue.key, relation: 'links'},
  );
  assert.equal(linked.issue.id, issue.id);
  assert.equal(linked.issue.author.id, f.admin.id);
  assert.equal(linked.relations.items[0]?.issue.id, special.id);
  const options = await response<IssueOptions>(await f.request(f.admin, f.options), 200);
  const child = await call<Issue>('createIssue', {projectId: f.main.id, title: 'Согласовать график',
    parentId: issue.id, typeId: options.types.find(type => type.subtask)!.id});
  const children = await call<{relations: {items: {id: string}[]}}>('getWorkGraphContext', {
    issueKey: issue.key, relation: 'children',
  });
  assert.deepEqual(children.relations.items.map(item => item.id), [child.id]);
  const matches = (text: string) => call<{items: {id: string; highlight: string | null}[]}>('searchTaskcupWork', {text});
  const textMatches = await matches('новых складов');
  assert.deepEqual(textMatches.items.map(item => item.id), [special.id]);
  assert.match(textMatches.items[0]!.highlight ?? '', /⟦новых⟧ ⟦складов⟧/);
  assert.deepEqual((await matches(special.key.toLowerCase())).items.map(item => item.id), [special.id]);
  assert.deepEqual((await matches('"новых" \\складов')).items.map(item => item.id), [special.id]);
  assert.deepEqual(await matches('нет" OR project = "VAULT'), {items: []});
  const policy = await response<{version: number}>(await f.request(f.admin, '/admin/policies'), 200);
  await response(await f.request(f.admin, '/admin/policies', 'PUT', {...policy, dataRules: [{
    name: 'Цены аренды', blocks: ['mcp'], projectIds: [vault.id], exceptProjectIds: [], classifications: [],
  }]}), 200);
  for (const relation of ['links', 'activity']) {
    const graph = await call<{issue: {id: string}}>('getWorkGraphContext', {issueKey: issue.key, relation});
    assert.equal(graph.issue.id, issue.id);
    const serialized = JSON.stringify(graph);
    assert.ok(!serialized.includes(special.id) && !serialized.includes(special.key));
    if (relation === 'activity') assert.match(serialized, /Проверить часы приёмки/);
  }
  const hidden = await call('getWorkGraphContext', {issueKey: special.key}, false);
  assert.deepEqual(hidden, await call('getWorkGraphContext', {issueKey: 'VAULT-9999'}, false));
  assert.deepEqual(await matches('новых складов'), {items: []});
  assert.equal((await call<{status: number}>('searchTaskcupWork', {text: '   '}, false)).status, 400);
  const bad = await call<{status: number}>('getWorkGraphContext', {issueKey: issue.key, relation: 'мусор'}, false);
  assert.equal(bad.status, 400);
});
