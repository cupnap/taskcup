import {randomBytes, randomUUID} from 'node:crypto';
import {setTimeout as pause} from 'node:timers/promises';
import type {TestContext} from 'node:test';
import {Worker} from 'node:worker_threads';
import type {AgentProfile, AgentSessionSummary, Issue, Page} from '@taskcup/shared';
import type {ScanRequest} from '../src/modules/ai-agents/secret-scan';
import {SecretKeys, SecretStore} from '../src/modules/secrets';
import {insertApiToken} from '../src/modules/tokens';
import {issueFixture, response} from './issues-fixture';

export const vault = new SecretStore(new SecretKeys());
export const depotKey = 'ghp_9Qk2/T7mZx4+rB8sWn1YcD6fHj3GpEa0KuRt';

export async function agentSetup(t: TestContext, execution: 'external' | 'builtIn' = 'external') {
  const f = await issueFixture(t);
  await f.db.pool.query('UPDATE users SET sysadmin=true WHERE id=$1', [f.admin.id]);
  const fixture = 'instruction-common-' + randomUUID();
  await response(await f.request(f.admin, '/admin/ai', 'PUT', {
    version: 1, enabled: true, features: ['agent'], monthlyUserCredits: 400, monthlySiteCredits: 800,
    provider: 'openai', endpoint: 'http://ai-fixture:8058/' + fixture + '/v1', model: 'taskcup-demo', embeddingModel: null,
  }), 200);
  const member = async (project: string, user: string) => f.db.pool.query(
    "INSERT INTO project_members VALUES($1,$2,'member') ON CONFLICT DO NOTHING", [project, user]);
  async function agent(project: string, person: typeof f.member, secrets?: unknown, mode = execution) {
    const issue = await response<Issue>(await f.request(person, '/projects/' + project + '/issues', 'POST', {title: 'Сверка поставки'}), 201);
    const path = '/projects/' + project + '/agents';
    const profile = await response<AgentProfile>(await f.request(f.admin, path, 'POST', {
      name: 'Диспетчер склада', description: '', instructions: 'Помогай складу.', secrets, enabled: true, execution: mode,
    }), 201);
    await member(project, profile.accountId);
    return {issue, profile, path: path + '/' + profile.id};
  }
  async function executor(profile: AgentProfile) {
    const secret = 'trk_' + randomBytes(32).toString('base64url');
    await f.db.transaction(({client}) => insertApiToken(client, profile.accountId, 'Исполнитель', ['write'], 1, secret));
    return (path: string, method = 'GET', body?: unknown) => fetch(f.base + path, {
      method, headers: {authorization: 'Bearer ' + secret, 'content-type': 'application/json'},
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }
  const start = (person: typeof f.member, target: {issue: Issue; path: string}, prompt: string) =>
    f.request(person, target.path + '/sessions', 'POST', {issueId: target.issue.id, prompt});
  const stored = async (id: string) => (JSON.parse((await vault.read(f.db.pool, {namespace: 'ai-agents.session', reference: id}))!) as
    {messages: {role: string; text: string}[]}).messages.map(message => message.text);
  const mention = async (person: typeof f.member, {issue, profile}: Pick<Awaited<ReturnType<typeof agent>>, 'issue' | 'profile'>, text: string) =>
    response(await f.request(person, '/issues/' + issue.key + '/comments', 'POST', {body: {type: 'doc', version: 1, content: [{
      type: 'paragraph', content: [{type: 'mention', attrs: {id: profile.accountId}}, {type: 'text', text: ' ' + text}],
    }]}}), 201);
  const runs = async (person: typeof f.member) =>
    (await response<Page<AgentSessionSummary>>(await f.request(person, '/ai/agent-sessions?limit=50'), 200)).items;
  // The states of the person's runs once all of them have ended, or the last ones seen.
  async function settled(person: typeof f.member, seconds = 20) {
    let items = await runs(person);
    for (let attempt = 0; attempt < seconds * 10; attempt++) {
      if (items.length && items.every(item => !['queued', 'running'].includes(item.state))) break;
      await pause(100);
      items = await runs(person);
    }
    return items.map(item => [item.state, item.error ?? null]);
  }
  const jobs = async () => (await f.db.pool.query<{status: string; attempts: number; error: string | null}>(
    'SELECT status,attempts,error FROM ai_jobs ORDER BY id')).rows;
  const usage = async (person: typeof f.member) => (await f.db.pool.query<{credits: number; input: string; output: string}>(
    'SELECT credits,input_tokens AS input,output_tokens AS output FROM ai_monthly_user_usage WHERE user_id=$1', [person.id]))
    .rows.map(row => [row.credits, Number(row.input), Number(row.output)]);
  return {...f, agent, executor, start, stored, memberOf: member, mention, runs, settled, jobs, usage,
    calls: () => fetch('http://ai-fixture:8058/' + fixture + '/calls').then(r => response<{body: {messages: {content: string}[]}}[]>(r, 200))};
}

// Replaces delivery of checks to the worker thread; the module loader's own worker keeps working.
export function interceptChecks(t: TestContext, handle: (worker: Worker, send: () => void, request: ScanRequest) => void) {
  const send = Worker.prototype.postMessage;
  Worker.prototype.postMessage = function (this: Worker, ...args: Parameters<typeof send>) {
    const message = args[0] as {request?: ScanRequest} | null;
    if (this.constructor !== Worker || !message?.request) return send.apply(this, args);
    handle(this, () => { send.apply(this, args); }, message.request);
  };
  const restore = () => { Worker.prototype.postMessage = send; };
  t.after(restore);
  return restore;
}
